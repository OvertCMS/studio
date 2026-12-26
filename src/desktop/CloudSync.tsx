/**
 * Going live, and syncing, from this computer: one dialog for a site whose code and Core are here.
 *
 * 1. Signed in to OvertCMS Cloud? (Google, GitHub, or email: the app's saved Cloud session.)
 * 2. Which Cloud site? A new site in one of the person's projects, or one already there.
 * 3. What will move: files to send, files to bring here, files changed on both sides (the person
 *    chooses), and what does not sync and why; the content, too, if they want.
 * 4. Sync, or Sync and go live (Cloud builds the site and puts it live).
 * Opened from the Canvas's Go live pill (src/ai/ui/PreviewBrowser.tsx) and Settings → Site.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../lib/store";
import { currentSite } from "../lib/api";
import { CloudApiError, type CloudProject, type CloudStudioSite, type CloudUser } from "../lib/cloud";
import { cloudLink, cloudLinkAppUrl, isOfflineError } from "../lib/sync/cloudLink";
import { canDeleteLive, draftEntries, isTakenDown, resolveContent } from "../lib/sync/contentPlan";
import {
  accountMismatchText,
  checkSync,
  ensureCloudProject,
  ensureStoreFlushedForSync,
  envDiff,
  isAccessDeniedError,
  isAccountMismatch,
  isSyncRunning,
  linkSite,
  linkStore,
  markSyncOffline,
  refreshSyncStatus,
  runSync,
  unlinkSite,
  type CloudLinkRecord,
  type SyncCheck,
  type SyncProgress,
  type SyncResult,
} from "../lib/sync/engine";
import { resolve, type Side } from "../lib/sync/plan";
import { getLocalSyncEnvVars } from "../lib/siteEnv";
import { OAuthButtons, useCloudOAuth } from "../shell/Auth";
import { Confirm } from "../pages/settings/kit";
import { Button, ExternalLink, FieldShell, MenuButton, Modal, Segmented, Skeleton, Switch, cx, type MenuItem } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";

type Step = "loading" | "account" | "wrong-account" | "where" | "review" | "running" | "done";

const message = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);
const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 48) || "site";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function CloudSyncDialog() {
  const s = useStore();
  const open = s.ui.cloudSyncOpen;
  if (!open) return null;
  return <SyncFlow onClose={() => s.setUi({ cloudSyncOpen: false })} />;
}

/** Standalone sign-in modal opened from the sidebar footer or Settings › Account in local Studio. */
export function AccountSignInDialog() {
  const s = useStore();
  if (!s.ui.signInOpen) return null;
  const close = () => s.setUi({ signInOpen: false });
  return (
    <AccountStep
      title="Sign in to OvertCMS"
      lead="Sign in to publish sites online and manage your published domains."
      onClose={close}
      onSignedIn={() => {
        close();
        void refreshSyncStatus();
        s.toast("Signed in.", "success");
      }}
    />
  );
}

/** Runs a sync/publish and translates offline or validation failures into Review-step errors. */
export async function executeCloudSyncRun(
  check: SyncCheck,
  run: () => Promise<SyncResult>,
): Promise<{ ok: true; link: CloudLinkRecord; result: SyncResult } | { ok: false; error: string }> {
  try {
    await ensureStoreFlushedForSync(check.site);
    const res = await run();
    const saved = (await linkStore.get().catch(() => null)) ?? check.link;
    return { ok: true, link: saved, result: res };
  } catch (err) {
    if (isOfflineError(err)) {
      markSyncOffline();
      return { ok: false, error: "You're offline. Check your connection and try again." };
    }
    return { ok: false, error: message(err, "Could not publish this site.") };
  }
}

function SyncFlow({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [step, setStep] = useState<Step>("loading");
  const [user, setUser] = useState<CloudUser | null>(null);
  const [link, setLink] = useState<CloudLinkRecord | null>(null);
  const [check, setCheck] = useState<SyncCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);
  const syncAbort = useRef<AbortController | null>(null);

  const [stopping, setStopping] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  /** Asks the run to stop, and waits for it to say how far it came. Asked again, the dialog just closes. */
  const cancelSync = () => {
    if (stopping || !syncAbort.current) return onClose();
    syncAbort.current.abort();
    setStopping(true);
  };

  const compare = useCallback(async (l: CloudLinkRecord) => {
    setStep("loading");
    setError(null);
    try {
      await ensureStoreFlushedForSync(currentSite());
      setCheck(await checkSync(l));
      setStep("review");
    } catch (err) {
      if (isOfflineError(err)) {
        markSyncOffline();
        setError("You're offline. Check your connection and try again.");
      } else if (isAccessDeniedError(err)) {
        setStep("wrong-account");
        return;
      } else {
        setError(
          err instanceof CloudApiError && err.status === 404
            ? `${l.siteName} is no longer in ${l.projectName} on Cloud. Unlink it to put this site on Cloud again; nothing here changes.`
            : message(err, "Could not compare this site with Cloud."),
        );
      }
      setStep("review");
    }
  }, []);

  const start = useCallback(async () => {
    setStep("loading");
    setError(null);
    if (isSyncRunning()) {
      setError("A publish that was stopped is still finishing. Try again in a moment.");
      return setStep("review");
    }
    const saved = await linkStore.get().catch(() => null);
    setLink(saved);
    try {
      const me = await cloudLink.session();
      setUser(me);
      if (!me) return setStep("account");
      if (!saved) return setStep("where");
      if (isAccountMismatch(saved, me)) return setStep("wrong-account");
      await compare(saved);
    } catch (err) {
      if (isOfflineError(err)) {
        markSyncOffline();
        setError("You're offline. Check your connection and try again.");
      } else {
        setError(message(err, "Could not connect right now."));
      }
      setStep("review");
    }
  }, [compare]);

  useEffect(() => {
    void start();
  }, [start]);

  const localSiteName = s.site?.name || currentSite() || "My site";
  const title = link ? `Publish ${link.siteName}` : `Publish ${localSiteName}`;

  const publishImmediately = useCallback(async (l: CloudLinkRecord) => {
    const ctrl = new AbortController();
    syncAbort.current = ctrl;
    setStopping(false);
    setStep("running");
    setError(null);
    setProgress({ step: "code", done: 0, total: 1, label: "Preparing your site…" });
    try {
      await ensureStoreFlushedForSync(currentSite());
      const checked = await checkSync(l);
      setCheck(checked);
      // Stopped before anything was sent: what would go is there to review.
      if (ctrl.signal.aborted) return setStep("review");
      const res = await runSync(checked, { choices: {}, content: true, publish: true, publishDrafts: true, signal: ctrl.signal, onProgress: setProgress });
      setLink((await linkStore.get().catch(() => null)) ?? l);
      setResult(res);
      setStep("done");
    } catch (err) {
      if (isOfflineError(err)) {
        markSyncOffline();
        setError("You're offline. Check your connection and try again.");
      } else {
        setError(message(err, "Could not publish this site."));
      }
      setStep("review");
    } finally {
      if (syncAbort.current === ctrl) syncAbort.current = null;
    }
  }, []);

  if (step === "loading")
    return (
      <Modal title={title} onClose={onClose} width={540}>
        <div data-cloud-sync="loading">
          <Skeleton rows={3} />
        </div>
      </Modal>
    );

  if (step === "account") return <AccountStep onClose={onClose} onSignedIn={() => void start()} />;

  if (step === "wrong-account" && link)
    return (
      <Modal
        title="Published under another account"
        onClose={onClose}
        width={520}
        footer={
          <>
            <Button kind="ghost" onClick={() => setUnlinking(true)} data-cloud-unlink="">
              Unlink from Cloud
            </Button>
            <Button
              kind="primary"
              onClick={async () => {
                await cloudLink.logout().catch(() => undefined);
                setUser(null);
                setStep("account");
              }}
              data-cloud-switch-account=""
            >
              Switch account
            </Button>
          </>
        }
      >
        <p className="muted" data-cloud-sync="wrong-account">
          {accountMismatchText(link, user?.email)}
        </p>
        {unlinking && (
          <UnlinkConfirm
            link={link}
            onClose={() => setUnlinking(false)}
            onUnlink={async () => {
              await unlinkSite();
              setUnlinking(false);
              setLink(null);
              setError(null);
              setStep("where");
            }}
          />
        )}
      </Modal>
    );

  if (step === "where")
    return (
      <WhereStep
        user={user}
        onClose={onClose}
        onLinked={(l, immediate) => {
          setLink(l);
          if (immediate) void publishImmediately(l);
          else void compare(l);
        }}
      />
    );

  if (step === "running")
    return (
      <Modal
        title={title}
        onClose={cancelSync}
        width={560}
        footer={
          <Button kind="ghost" onClick={cancelSync} data-cloud-sync-cancel="">
            {stopping ? "Close" : "Cancel"}
          </Button>
        }
      >
        <div className="sync-running" role="status" data-cloud-sync="running">
          <div className="sync-bar" aria-hidden="true">
            <span style={{ width: `${progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 8}%` }} />
          </div>
          <p className="muted small ellipsis">{stopping ? "Stopping after the current step…" : (progress?.label ?? "Starting…")}</p>
        </div>
      </Modal>
    );

  if (step === "done" && result && link) return <DoneStep link={link} result={result} onClose={onClose} onCompare={() => void compare(link)} />;

  // Review.
  if (!check || !link)
    return (
      <Modal
        title={title}
        onClose={onClose}
        width={560}
        footer={
          <>
            {link && (
              <Button kind="ghost" onClick={() => setUnlinking(true)} data-cloud-unlink="">
                Unlink from Cloud
              </Button>
            )}
            <Button kind="outline" icon="refresh" onClick={() => void (link ? compare(link) : start())}>
              Try again
            </Button>
          </>
        }
      >
        <p className="field-error" role="alert" data-cloud-sync="error">
          {error ?? "Could not compare this site with Cloud."}
        </p>
        {unlinking && link && (
          <UnlinkConfirm
            link={link}
            onClose={() => setUnlinking(false)}
            onUnlink={async () => {
              await unlinkSite();
              setUnlinking(false);
              setLink(null);
              setError(null);
              setStep("where");
            }}
          />
        )}
      </Modal>
    );

  return (
    <ReviewStep
      check={check}
      onClose={onClose}
      onUnlink={async () => {
        await unlinkSite();
        s.toast("This site is no longer linked to Cloud. Nothing on Cloud was changed.", "success");
        onClose();
      }}
      onRun={async (choices, contentChoices, content, publish, publishDrafts, deleteLive) => {
        const ctrl = new AbortController();
        syncAbort.current = ctrl;
        setStopping(false);
        setStep("running");
        setProgress(null);
        try {
          const outcome = await executeCloudSyncRun(check, () =>
            runSync(check, { choices, contentChoices, content, publish, publishDrafts, deleteLive, signal: ctrl.signal, onProgress: setProgress }),
          );
          if (outcome.ok) {
            setLink(outcome.link);
            setResult(outcome.result);
            setStep("done");
          } else {
            setCheck(null);
            setError(outcome.error);
            setStep("review");
          }
        } finally {
          if (syncAbort.current === ctrl) syncAbort.current = null;
        }
      }}
    />
  );
}

/** Forgetting which live site this one updates. Nothing is deleted on either side. */
function UnlinkConfirm({ link, onUnlink, onClose }: { link: CloudLinkRecord; onUnlink: () => Promise<void>; onClose: () => void }) {
  return (
    <Confirm title={`Unlink ${link.siteName} from Cloud?`} action="Unlink from Cloud" onConfirm={onUnlink} onClose={onClose}>
      The live site stays online, but you can no longer update it from here until you link it again. Nothing on this computer is deleted.
    </Confirm>
  );
}

// 1. The account -------------------------------------------------------------------------------------

function AccountStep({
  onClose,
  onSignedIn,
  title = "Sign in to publish",
  lead = "Sign in to publish your site online. Local editing stays unlimited on this computer.",
}: {
  onClose: () => void;
  onSignedIn: () => void;
  title?: string;
  lead?: string;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const oauth = useCloudOAuth(onSignedIn, setError, { providers: () => cloudLink.providers(), complete: (c, v, r) => cloudLink.completeOAuth(c, v, r) });
  const appUrl = cloudLinkAppUrl();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await cloudLink.login(email, password);
      onSignedIn();
    } catch (err) {
      setError(err instanceof CloudApiError && (err.status === 401 || err.status === 400) ? "That email and password do not match." : message(err, "Could not sign in."));
    } finally {
      setBusy(false);
    }
  };
  const disabled = busy || oauth.busy !== null;

  return (
    <Modal title={title} onClose={onClose} width={440}>
      <div className="sync-account" data-cloud-sync="account">
        <p className="muted sync-lead">{lead}</p>
        <OAuthButtons busy={oauth.busy} pending={oauth.pending} disabled={disabled} onPick={(p) => void oauth.begin(p)} />
        {oauth.pending && (
          <p className="auth-pending" role="status">
            Finish signing in in your browser, then come back here.{" "}
            <Button size="sm" kind="outline" onClick={oauth.cancel}>
              Cancel
            </Button>
          </p>
        )}
        <div className="auth-divider" aria-hidden="true">
          <span>or</span>
        </div>
        <form className={cx("form", disabled && "busy")} onSubmit={submit}>
          <FieldShell label="Email" htmlFor="sync-email">
            <input id="sync-email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </FieldShell>
          <FieldShell label="Password" htmlFor="sync-password">
            <input id="sync-password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </FieldShell>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <Button kind="primary" type="submit" disabled={disabled} className="auth-submit">
            {busy ? "Signing in…" : "Sign in"}
          </Button>
          <div className="auth-links">
            <ExternalLink href={`${appUrl}/signup`}>Create account</ExternalLink>
          </div>
        </form>
      </div>
    </Modal>
  );
}

// 2. Where on Cloud -----------------------------------------------------------------------------------

function WhereStep({ user, onClose, onLinked }: { user: CloudUser | null; onClose: () => void; onLinked: (l: CloudLinkRecord, immediate: boolean) => void }) {
  const s = useStore();
  const [projects, setProjects] = useState<CloudProject[] | null>(null);
  const [sites, setSites] = useState<CloudStudioSite[]>([]);
  const [projectId, setProjectId] = useState("");
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [siteKey, setSiteKey] = useState("");
  // The site this dialog was opened for, whatever is open by the time Cloud answers.
  const site = useRef(currentSite());
  const siteName = s.site?.name || currentSite() || "My site";
  const [name, setName] = useState(siteName);
  const [slug, setSlug] = useState(slugify(currentSite() && currentSite() !== "default" ? currentSite() : siteName));
  const [busy, setBusy] = useState(false);
  const [statusLabel, setStatusLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limitHit, setLimitHit] = useState(false);

  useEffect(() => {
    void Promise.all([cloudLink.projects(), cloudLink.sites().catch(() => [] as CloudStudioSite[])]).then(
      ([p, st]) => {
        const usable = p.filter((x) => !["failed", "error", "deleted"].includes(x.status));
        setProjects(usable);
        setSites(st);
        setProjectId(usable[0]?.id ?? "");
      },
      (err: unknown) => setError(message(err, "Could not load your account.")),
    );
  }, []);

  const inProject = useMemo(() => sites.filter((x) => x.projectId === projectId), [sites, projectId]);
  const project = projects?.find((p) => p.id === projectId);
  const needsNewProject = projects !== null && projects.length === 0;

  const go = async () => {
    setBusy(true);
    setStatusLabel(null);
    setError(null);
    setLimitHit(false);
    try {
      const cleanName = name.trim() || siteName;
      const cleanSlug = slugify(slug);
      if (needsNewProject) {
        const created = await ensureCloudProject({
          name: cleanName,
          slug: cleanSlug,
          onStatus: (label) => setStatusLabel(label),
        });
        onLinked(
          await linkSite(site.current, {
            origin: "new",
            orgId: created.orgId,
            projectId: created.id,
            projectName: created.name,
            siteSlug: "default",
            siteName: cleanName,
            liveUrl: created.liveSiteUrl,
            deliveryUrl: created.deliveryUrl,
          }),
          true,
        );
        return;
      }
      if (!project) return setBusy(false);
      if (mode === "new") {
        const res = await cloudLink.createSite(project.id, { name: cleanName, slug: cleanSlug });
        const made = res.site as { slug?: string; name?: string };
        onLinked(
          await linkSite(site.current, {
            origin: "new",
            orgId: project.orgId,
            projectId: project.id,
            projectName: project.name,
            siteSlug: String(made.slug ?? cleanSlug),
            siteName: String(made.name ?? cleanName),
            deliveryUrl: project.deliveryUrl,
          }),
          true,
        );
      } else {
        const target = inProject.find((x) => x.key === siteKey);
        if (!target) return setBusy(false);
        onLinked(
          await linkSite(site.current, {
            origin: "existing",
            orgId: project.orgId,
            projectId: project.id,
            projectName: project.name,
            siteSlug: target.siteSlug,
            siteName: target.name,
            liveUrl: target.liveSiteUrl,
            deliveryUrl: target.deliveryUrl || project.deliveryUrl,
          }),
          false,
        );
      }
    } catch (err) {
      const isLimit = err instanceof CloudApiError && (err.status === 402 || err.status === 403 || /limit|quota|upgrade|plan/i.test(`${err.code ?? ""} ${err.message}`));
      setLimitHit(isLimit);
      setError(message(err, "Could not set up your live site."));
      setBusy(false);
      setStatusLabel(null);
    }
  };

  const appUrl = cloudLinkAppUrl();
  const canSubmit = needsNewProject ? Boolean(name.trim()) : Boolean(project && (mode === "existing" ? siteKey : name.trim()));
  return (
    <Modal
      title={`Publish ${siteName}`}
      onClose={busy ? () => undefined : onClose}
      width={500}
      footer={
        <>
          <span className="modal-foot-note muted small ellipsis">{statusLabel ?? (user ? `Signed in as ${user.email}` : "")}</span>
          {limitHit ? (
            <ExternalLink kind="outline" href={`${appUrl}/billing`}>
              Upgrade plan
            </ExternalLink>
          ) : (
            <Button kind="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
          )}
          <Button kind="primary" icon="upload" onClick={() => void go()} disabled={busy || !canSubmit} data-cloud-sync-link="">
            {busy ? (needsNewProject ? "Setting up…" : "Publishing…") : needsNewProject || mode === "new" ? "Publish now" : "Continue"}
          </Button>
        </>
      }
    >
      <div className="sync-where" data-cloud-sync="where">
        {projects === null && !error ? (
          <Skeleton rows={2} />
        ) : (
          <>
            {(projects?.length ?? 0) > 1 && (
              <FieldShell label="Workspace" htmlFor="sync-project">
                <Select id="sync-project" value={projectId} options={(projects ?? []).map((p) => ({ value: p.id, label: p.name, meta: p.orgName }))} onChange={(v) => {
                    setProjectId(v);
                    // The site chosen was the other workspace's.
                    setSiteKey("");
                    setMode("new");
                  }} />
              </FieldShell>
            )}
            {!needsNewProject && inProject.length > 0 && (
              <FieldShell label="Destination">
                <Segmented
                  label="Destination"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: "new", label: "Publish as new site" },
                    { value: "existing", label: "Update existing site" },
                  ]}
                />
              </FieldShell>
            )}
            {needsNewProject || mode === "new" ? (
              <div className="sync-fields">
                <FieldShell label="Site name" htmlFor="sync-name">
                  <input id="sync-name" className="input" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
                </FieldShell>
                <FieldShell label="Address" htmlFor="sync-slug">
                  <input id="sync-slug" className="input mono" value={slug} disabled={busy} onChange={(e) => setSlug(e.target.value)} onBlur={() => setSlug(slugify(slug))} />
                  {needsNewProject && <p className="muted small sync-hint">This creates your OvertCMS Cloud workspace and publishes the site to it.</p>}
                </FieldShell>
              </div>
            ) : (
              <FieldShell label="Existing live site" htmlFor="sync-site">
                <Select id="sync-site" value={siteKey} placeholder={inProject.length ? "Choose a site" : "No published sites yet"} disabled={!inProject.length || busy} options={inProject.map((x) => ({ value: x.key, label: x.name, meta: x.siteSlug }))} onChange={setSiteKey} />
                <p className="muted small sync-hint">You see the differences before anything is published.</p>
              </FieldShell>
            )}
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

// 3. What will move ---------------------------------------------------------------------------------

/** One line for a list: what it is and how many. It opens the whole list. */
function PathList({ title, items, icon }: { title: string; items: { path: string; note?: string }[]; icon: string }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <section className="sync-group">
      <button type="button" className="sync-group-head" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <Icon name={icon} size={14} />
        <span>{title}</span>
        <span className="sync-count">{items.length}</span>
        <Icon name="chevron-right" size={12} />
      </button>
      {open && (
        <Modal title={title} onClose={() => setOpen(false)} width={560}>
          <ul className="sync-paths sync-paths-all">
            {items.map((i) => (
              <li key={i.path}>
                <span className="mono ellipsis" data-tip={i.path} data-tip-overflow="">
                  {i.path}
                </span>
                {i.note && <span className="sync-note small">{i.note}</span>}
              </li>
            ))}
          </ul>
        </Modal>
      )}
    </section>
  );
}

/** One choice for a whole list of conflicts. */
function AllSides({ n, what, onPick }: { n: number; what: string; onPick: (side: Side) => void }) {
  if (n < 2) return null;
  return (
    <span className="sync-draft-all">
      <Button size="sm" kind="outline" onClick={() => onPick("here")} aria-label={`Keep the local version of all ${what}`}>
        All local
      </Button>
      <Button size="sm" kind="outline" onClick={() => onPick("cloud")} aria-label={`Keep the live version of all ${what}`}>
        All live
      </Button>
    </span>
  );
}

const CHANGE: Record<string, string> = { added: "New", changed: "Changed", removed: "Removed" };
/** "Blog post, changed": what an item is, then what happened to it. */
const noteOf = (i: { detail?: string; change: string }) => (i.detail ? `${i.detail}, ${CHANGE[i.change]!.toLowerCase()}` : CHANGE[i.change]);

export function ReviewStep({
  check,
  onClose,
  onUnlink,
  onRun,
}: {
  check: SyncCheck;
  onClose: () => void;
  onUnlink: () => Promise<void>;
  onRun: (choices: Record<string, Side>, contentChoices: Record<string, Side>, content: boolean, publish: boolean, publishDraftIds: string[], deleteLive: string[]) => Promise<void>;
}) {
  const s = useStore();
  const { link } = check;
  const deferredRemoved = [...s.entries.values()].filter((e) => e.removed);
  const storeBlockReason =
    s.unsaved.length > 0
      ? s.unsavedReason
      : deferredRemoved.length > 0
        ? `${deferredRemoved.slice(0, 3).map((e) => s.label(e)).join(", ")}${deferredRemoved.length > 3 ? ` and ${deferredRemoved.length - 3} more` : ""} ${deferredRemoved.length === 1 ? "was" : "were"} deleted in the editor and ${deferredRemoved.length === 1 ? "is" : "are"} waiting to be trashed. Publish or restore ${deferredRemoved.length === 1 ? "it" : "them"} in Changes before syncing with Cloud.`
        : undefined;
  const [choices, setChoices] = useState<Record<string, Side>>({});
  const [contentChoices, setContentChoices] = useState<Record<string, Side>>({});
  const contentPlan = useMemo(() => resolveContent(check.contentPlan, contentChoices, check.localContent, check.cloudContent), [check, contentChoices]);
  // A draft whose live version replaces it is not one to publish.
  const [drafts, takenDown] = useMemo(() => {
    const replaced = new Set(contentPlan.pull.map((i) => i.key));
    const all = draftEntries(check.localContent, check.cloudContent).filter((d) => !replaced.has(d.key));
    return [all.filter((d) => !isTakenDown(d)), all.filter(isTakenDown)];
  }, [check.localContent, check.cloudContent, contentPlan.pull]);
  // All drafts are ON by default so publishing puts everything live unless toggled off to stay a draft.
  const [keepAsDraft, setKeepAsDraft] = useState<Record<string, boolean>>({});
  const selectedDraftIds = useMemo(() => drafts.filter((d) => !keepAsDraft[d.id]).map((d) => d.id), [drafts, keepAsDraft]);
  // Taken down, here or on the live site: publishing leaves them offline, or takes them there, unless the person says so.
  const [putLive, setPutLive] = useState<Record<string, boolean>>({});
  const publishIds = [...selectedDraftIds, ...takenDown.filter((d) => putLive[d.id]).map((d) => d.id)];
  const allDraftsOn = drafts.length > 0 && selectedDraftIds.length === drafts.length;
  const plan = useMemo(() => resolve(check.plan, choices, check.here, check.cloud, { binaryUpload: check.caps.workspaceRawUpload }), [check, choices]);
  // Deleted here, still on the live site: nothing is deleted there unless the person says so.
  const deletable = contentPlan.deletedHere.filter(canDeleteLive);
  const staysLive = contentPlan.deletedHere.filter((i) => !canDeleteLive(i));
  const [deleteLive, setDeleteLive] = useState<Record<string, boolean>>({});
  const deletions = deletable.filter((i) => deleteLive[i.key]).map((i) => i.key);
  const [envChanges, setEnvChanges] = useState(0);
  // Set for the live site only (an imported one): the site is built here, so it would go live without them.
  const [envOnlyLive, setEnvOnlyLive] = useState<string[]>([]);
  useEffect(() => {
    if (!check.caps.siteEnvVars) return;
    void getLocalSyncEnvVars(check.site).then(async (vars) => {
      const diff = envDiff(vars, check.link);
      setEnvChanges(diff.changed);
      const known = new Set([...vars.map((v) => v.key), ...diff.removed]);
      const there = await cloudLink.listSiteEnvVars(check.link.projectId, check.link.siteSlug);
      setEnvOnlyLive(there.map((v) => v.key).filter((k) => !known.has(k)));
    }).catch(() => undefined);
  }, [check]);
  const held = plan.blocked.filter((b) => !b.config);
  const open = plan.conflicts.length + contentPlan.conflicts.length;
  const mediaMissing = check.mediaMissing ?? [];
  const mediaLost = check.mediaLost ?? [];
  const hasPull = plan.pull.length > 0 || contentPlan.pull.length > 0 || mediaMissing.length > 0;
  const pushKeys = useMemo(() => new Set(contentPlan.push.map((i) => i.key)), [contentPlan.push]);
  const extraDraftPublishes = publishIds.filter((id) => !pushKeys.has(`entry:${id}`)).length;
  const totalContentPublish = contentPlan.push.length + extraDraftPublishes;
  const nothing = !plan.push.length && !plan.pull.length && !totalContentPublish && !contentPlan.pull.length && !contentPlan.deletedHere.length && !mediaMissing.length && !mediaLost.length && !envChanges && !open;
  const blockedHint = storeBlockReason ?? (open > 0 ? "Choose Local or Live for each conflict above to continue" : undefined);
  const toPublish = plan.push.length + totalContentPublish + mediaLost.length + envChanges;
  const toHere = plan.pull.length + contentPlan.pull.length + mediaMissing.length;
  const [unlinking, setUnlinking] = useState(false);
  const more: MenuItem[] = [
    ...(hasPull ? [{ label: "Bring live changes here only", icon: "download", disabled: Boolean(blockedHint), onSelect: () => void onRun(choices, contentChoices, true, false, [], deletions), data: { "data-cloud-sync-run": "" } }] : []),
    { label: "Unlink from Cloud", icon: "cloud-off", danger: true, onSelect: () => setUnlinking(true), data: { "data-cloud-unlink": "" } },
  ];
  const publishHint = blockedHint ?? (plan.unpublishable.length ? "Make the files over 10 MB smaller first" : undefined);

  return (
    <Modal
      title={`Publish ${link.siteName}`}
      onClose={onClose}
      width={500}
      footer={
        <>
          <span className="modal-foot-note">
            <MenuButton items={more} title="More" kind="quiet" size="md" placement="bottom-start" />
          </span>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" icon="upload" onClick={() => void onRun(choices, contentChoices, true, true, publishIds, deletions)} disabled={Boolean(publishHint)} data-tip={publishHint} data-cloud-sync-live="">
            {link.lastPublishAt ? "Publish updates" : "Publish now"}
          </Button>
        </>
      }
    >
      <div className="sync-review" data-cloud-sync="review">
        <p className="sync-where-line">
          <Icon name="link" size={14} />
          <span className="ellipsis">{link.siteName}</span>
          {link.liveUrl && (
            <ExternalLink href={link.liveUrl} className="small">
              {link.liveUrl.replace(/^https?:\/\//, "")}
            </ExternalLink>
          )}
        </p>

        {storeBlockReason && (
          <p className="form-error" role="alert" data-cloud-sync-blocked="">
            {storeBlockReason}
          </p>
        )}

        <p className="sync-summary" data-cloud-sync-summary="">
          {nothing
            ? "Everything matches your live site. Publish anytime to rebuild."
            : [
                toPublish && `${plural(toPublish, "change")} to publish`,
                toHere && `${plural(toHere, "change")} to bring here`,
                contentPlan.deletedHere.length && `${contentPlan.deletedHere.length} deleted here`,
                open && `${plural(open, "conflict")} to settle`,
              ]
                .filter(Boolean)
                .join(", ")}
        </p>

        {drafts.length > 0 && (
          <section className="sync-group" data-cloud-sync-drafts="">
            <div className="sync-group-head static">
              <Icon name="pages" size={14} />
              <span>Entries</span>
              <span className="sync-count">
                {selectedDraftIds.length}/{drafts.length}
              </span>
              <span className="sync-draft-all">
                <span className="muted small">All</span>
                <Switch
                  checked={allDraftsOn}
                  onChange={(on) => setKeepAsDraft(on ? {} : Object.fromEntries(drafts.map((d) => [d.id, true])))}
                  label="Publish all entries"
                />
              </span>
            </div>
            <ul className="sync-paths sync-draft-list">
              {drafts.map((d) => {
                const on = !keepAsDraft[d.id];
                return (
                  <li key={d.id}>
                    <span className="sync-draft-label ellipsis" data-tip={d.detail ? `${d.label} (${d.detail})` : d.label} data-tip-overflow="">
                      {d.label}
                      {!on && <small className="muted">Stays a draft</small>}
                    </span>
                    <Switch
                      checked={on}
                      onChange={(checked) => setKeepAsDraft((prev) => ({ ...prev, [d.id]: !checked }))}
                      label={`Publish ${d.label}`}
                    />
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {takenDown.length > 0 && (
          <section className="sync-group" data-cloud-sync-unpublished="">
            <div className="sync-group-head static">
              <Icon name="cloud-off" size={14} />
              <span>Taken down</span>
              <span className="sync-count">{takenDown.length}</span>
            </div>
            <ul className="sync-paths sync-draft-list">
              {takenDown.map((d) => (
                <li key={d.id}>
                  <span className="sync-draft-label ellipsis" data-tip={d.detail ? `${d.label} (${d.detail})` : d.label} data-tip-overflow="">
                    {d.label}
                    <small className="muted">{putLive[d.id] ? "Will be published again" : d.kind === "offline" ? "Will be taken offline when you publish" : "Stays offline"}</small>
                  </span>
                  <Switch checked={Boolean(putLive[d.id])} onChange={(on) => setPutLive((prev) => ({ ...prev, [d.id]: on }))} label={d.kind === "offline" ? `Keep ${d.label} live` : `Publish ${d.label} again`} />
                </li>
              ))}
            </ul>
          </section>
        )}

        {check.contentPlan.conflicts.length > 0 && (
          <section className="sync-group" data-cloud-sync-content-conflicts="">
            <div className="sync-group-head static">
              <Icon name="warning" size={14} />
              <span>Edited in both places</span>
              <AllSides n={check.contentPlan.conflicts.length} what="entries" onPick={(side) => setContentChoices(Object.fromEntries(check.contentPlan.conflicts.map((c) => [c.key, side])))} />
              <span className="sync-count">{check.contentPlan.conflicts.length}</span>
            </div>
            <ul className="sync-paths sync-choices">
              {check.contentPlan.conflicts.map((c) => (
                <li key={c.key}>
                  <span className="ellipsis" data-tip={c.detail ? `${c.label} (${c.detail})` : c.label} data-tip-overflow="">
                    {c.label}
                    {c.detail && <small className="muted">{c.detail}</small>}
                  </span>
                  <Segmented
                    size="sm"
                    label={`Keep which version of ${c.label}`}
                    value={contentChoices[c.key]}
                    onChange={(v) => setContentChoices({ ...contentChoices, [c.key]: v })}
                    options={[
                      { value: "here", label: "Local", title: `Local: ${CHANGE[c.here]!.toLowerCase()}` },
                      { value: "cloud", label: "Live", title: `Live: ${CHANGE[c.cloud]!.toLowerCase()}` },
                    ]}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        {check.plan.conflicts.length > 0 && (
          <section className="sync-group" data-cloud-sync-conflicts="">
            <div className="sync-group-head static">
              <Icon name="warning" size={14} />
              <span>Files changed in both places</span>
              <AllSides n={check.plan.conflicts.length} what="files" onPick={(side) => setChoices(Object.fromEntries(check.plan.conflicts.map((c) => [c.path, side])))} />
              <span className="sync-count">{check.plan.conflicts.length}</span>
            </div>
            <ul className="sync-paths sync-choices">
              {check.plan.conflicts.map((c) => (
                <li key={c.path}>
                  <span className="mono ellipsis" data-tip={c.path} data-tip-overflow="">
                    {c.path}
                  </span>
                  <Segmented
                    size="sm"
                    label={`Keep which version of ${c.path}`}
                    value={choices[c.path]}
                    onChange={(v) => setChoices({ ...choices, [c.path]: v })}
                    options={[
                      { value: "here", label: "Local", title: `Local: ${CHANGE[c.here]!.toLowerCase()}` },
                      { value: "cloud", label: "Live", title: `Live: ${CHANGE[c.cloud]!.toLowerCase()}` },
                    ]}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        {contentPlan.deletedHere.length > 0 && (
          <section className="sync-group" data-cloud-sync-deleted="">
            <div className="sync-group-head static">
              <Icon name="trash" size={14} />
              <span>Deleted here, still live</span>
              <span className="sync-count">{contentPlan.deletedHere.length}</span>
            </div>
            <ul className="sync-paths sync-draft-list">
              {deletable.map((i) => (
                <li key={i.key}>
                  <span className="sync-draft-label ellipsis" data-tip={i.label} data-tip-overflow="">
                    {i.label}
                    <small className="muted">{deleteLive[i.key] ? "Will be removed from the live site" : "Stays live"}</small>
                  </span>
                  <Switch checked={Boolean(deleteLive[i.key])} onChange={(on) => setDeleteLive((prev) => ({ ...prev, [i.key]: on }))} label={`Remove ${i.label} from the live site`} />
                </li>
              ))}
              {staysLive.map((i) => (
                <li key={i.key}>
                  <span className="ellipsis" data-tip={i.label} data-tip-overflow="">
                    {i.label}
                    {i.detail && <small className="muted">{i.detail}</small>}
                  </span>
                  <span className="sync-note small ellipsis">{i.kind === "form" ? "Stays live with its submissions" : "Stays live"}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {staysLive.length > 0 && <p className="muted small">Publishing does not delete these from your live site. Remove them in its admin if you no longer need them.</p>}

        <PathList title="Content to publish" icon="upload" items={contentPlan.push.map((i) => ({ path: i.label, note: noteOf(i) }))} />
        <PathList title="Live content to bring here" icon="download" items={contentPlan.pull.map((i) => ({ path: i.label, note: noteOf(i) }))} />
        <PathList title="Media files to bring here" icon="download" items={mediaMissing.map((path) => ({ path }))} />
        <PathList title="Media files to send again" icon="upload" items={mediaLost.map((path) => ({ path }))} />
        <PathList title="Files to publish" icon="upload" items={plan.push.map((i) => ({ path: i.path, note: CHANGE[i.change] }))} />
        <PathList title="Files to bring here" icon="download" items={plan.pull.map((i) => ({ path: i.path, note: CHANGE[i.change] }))} />
        <PathList title="Skipped files" icon="clock" items={held.map((b) => ({ path: b.path, note: b.reason }))} />

        {envOnlyLive.length > 0 && (
          <p className="form-error" data-cloud-sync-env-missing="">
            {envOnlyLive.join(", ")} {envOnlyLive.length === 1 ? "is" : "are"} set for the live site but not on this computer. The site is built here, so add {envOnlyLive.length === 1 ? "it" : "them"} in Settings › Environment before you publish if your pages need {envOnlyLive.length === 1 ? "it" : "them"}.
          </p>
        )}
        {plan.warnings.map((w) => (
          <p key={w} className="form-error">
            {w}
          </p>
        ))}

        {hasPull && <p className="muted small">Studio saves a backup here before it brings live changes in.</p>}
        {unlinking && <UnlinkConfirm link={link} onUnlink={onUnlink} onClose={() => setUnlinking(false)} />}
      </div>
    </Modal>
  );
}

// 4. Done ---------------------------------------------------------------------------------------------

/** What Core said about the forms it took, in words for the person: the rest of its notes are for logs. */
export function formWarnings(warnings: string[] | undefined, where: "live site" | "this computer"): string[] {
  const out = new Set<string>();
  for (const w of warnings ?? []) {
    const captcha = /^form "([^"]+)" uses .* CAPTCHA/.exec(w);
    if (captcha) out.add(`The ${captcha[1]} form uses a CAPTCHA. If ${where === "live site" ? "the live site" : where} has no secret key for it yet, add one there. Until then the form refuses submissions.`);
    else if (/ignored unknown record type "form"/.test(w)) out.add(`Forms were not published: ${where === "live site" ? "the live site" : where} runs an older OvertCMS. They go with the next publish once it is updated.`);
  }
  return [...out];
}

/** What a sync came to, as the dialog's title. */
export function syncTitle(r: SyncResult): string {
  if (r.liveUrl && !r.publishError) return "Site is live";
  if (r.maybeLive) return "It may be live";
  if (r.cancelled) return "Stopped";
  if (r.publishError) return "Not published";
  return r.content?.errors?.length || r.contentPullError || r.failed.length || r.conflicts?.length ? "Partly synced" : "Synced";
}

function DoneStep({ link, result, onClose, onCompare }: { link: CloudLinkRecord; result: SyncResult; onClose: () => void; onCompare: () => void }) {
  const c = result.content;
  const contentFailed = Boolean(c?.errors?.length);
  const formNotes = [...formWarnings(c?.warnings, "live site"), ...formWarnings(result.contentPullWarnings, "this computer")];
  return (
    <Modal
      title={syncTitle(result)}
      onClose={onClose}
      width={500}
      footer={
        <>
          {result.conflicts?.length ? (
            <Button kind="primary" icon="refresh" onClick={onCompare} data-cloud-sync-compare="">
              Compare again
            </Button>
          ) : result.liveUrl ? (
            <ExternalLink kind="outline" href={result.liveUrl}>
              Open live site
            </ExternalLink>
          ) : result.maybeLive && link.liveUrl ? (
            <ExternalLink kind="outline" href={link.liveUrl}>
              Check live site
            </ExternalLink>
          ) : null}
          <Button kind={result.conflicts?.length ? "ghost" : "primary"} onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="sync-done" data-cloud-sync="done">
        {result.liveUrl && (
          <p className="sync-live" data-cloud-live-url={result.liveUrl}>
            <span className="live-dot" aria-hidden="true" />
            <ExternalLink href={result.liveUrl}>{result.liveUrl.replace(/^https?:\/\//, "")}</ExternalLink>
          </p>
        )}
        <ul className="sync-facts">
          {(result.pushed.length > 0 || result.pulled.length > 0 || !result.failed.length) && <li>
            <Icon name="check" size={14} /> {result.pushed.length || result.pulled.length ? [result.pushed.length && `${plural(result.pushed.length, "file")} updated`, result.pulled.length && `${plural(result.pulled.length, "file")} brought here`].filter(Boolean).join(", ") : "Site design is up to date"}
          </li>}
          {c && !contentFailed && (result.contentPushed ?? 0) > 0 && (
            <li>
              <Icon name="check" size={14} /> Published content: {[c.postTypes && plural(c.postTypes, "collection"), c.entries && plural(c.entries, "entry", "entries"), c.redirects && plural(c.redirects, "redirect"), c.forms && plural(c.forms, "form"), result.mediaUploaded && plural(result.mediaUploaded, "media file")].filter(Boolean).join(", ") || plural(result.contentPushed ?? 0, "item")}
            </li>
          )}
          {(result.contentPulled ?? 0) > 0 && (
            <li>
              <Icon name="check" size={14} /> Brought {plural(result.contentPulled ?? 0, "live content update")} here
              {result.mediaPulled ? ` (${plural(result.mediaPulled, "media file")})` : ""}
            </li>
          )}
          {(result.redirectsDeleted ?? 0) > 0 && (
            <li>
              <Icon name="check" size={14} /> Removed {plural(result.redirectsDeleted ?? 0, "redirect")} from your live site
            </li>
          )}
          {!result.cancelled && !result.conflicts && !result.contentPushed && !result.contentPulled && !contentFailed && !result.contentPullError && !formNotes.length && (
            <li>
              <Icon name="check" size={14} /> Content is up to date
            </li>
          )}
        </ul>
        {result.cancelled && (
          <p className="muted" role="status" data-cloud-sync="cancelled">
            {result.maybeLive
              ? "You stopped after your site was sent, so it may already be live. Check the live site, then publish again."
              : "You stopped before your site was sent, so your live pages were not rebuilt. Anything listed above had already gone through. Publish again to finish."}
          </p>
        )}
        {result.envWarning && (
          <p className="form-error" role="alert" data-cloud-sync-env-warning="">
            {result.envWarning}
          </p>
        )}
        {result.conflicts && result.conflicts.length > 0 && (
          <ul className="sync-paths" data-cloud-sync-new-conflicts="">
            {result.conflicts.map((c) => (
              <li key={c}>
                <span className="ellipsis">{c}</span>
              </li>
            ))}
          </ul>
        )}
        {result.conflicts && result.conflicts.length > 0 && !result.publishError && <p className="muted small">Changed after you compared, so nothing was written over. Compare again and choose which version to keep.</p>}
        {result.publishError && !result.cancelled && (
          <p className="form-error" role="alert">
            {result.publishError}
          </p>
        )}
        {contentFailed && (
          <div className="form-error" role="alert">
            Some content was not published: {c!.errors!.slice(0, 3).join(" ")}
          </div>
        )}
        {result.contentPullError && (
          <div className="form-error" role="alert">
            Could not bring live content here: {result.contentPullError}
          </div>
        )}
        {(result.mediaPullFailed ?? 0) > 0 && (
          <div className="form-error" role="alert">
            {plural(result.mediaPullFailed ?? 0, "media file")} of the live content could not be brought here. The next sync tries again.
          </div>
        )}
        {formNotes.length > 0 && (
          <div className="sync-notes" role="status" data-cloud-sync-form-notes="">
            {formNotes.map((n) => (
              <p key={n}>
                <Icon name="warning" size={14} /> <span>{n}</span>
              </p>
            ))}
          </div>
        )}
        {result.failed.length > 0 && <PathList title="Did not go through" icon="warning" items={result.failed.map((f) => ({ path: f.path, note: f.reason }))} />}
        <p className="muted small">Connected to {link.siteName}. Next time you publish, only changes move.</p>
      </div>
    </Modal>
  );
}
