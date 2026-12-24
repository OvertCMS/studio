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
import { draftEntries, resolveContent } from "../lib/sync/contentPlan";
import { checkSync, ensureCloudProject, linkSite, linkStore, markSyncOffline, runSync, unlinkSite, type CloudLinkRecord, type SyncCheck, type SyncProgress, type SyncResult } from "../lib/sync/engine";
import { resolve, type Side } from "../lib/sync/plan";
import { OAuthButtons, useCloudOAuth } from "../shell/Auth";
import { Button, FieldShell, Modal, Segmented, Switch, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { desktop } from "./desktop";

type Step = "loading" | "account" | "where" | "review" | "running" | "done";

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
        s.toast("Signed in.", "success");
      }}
    />
  );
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

  const cancelSync = () => {
    syncAbort.current?.abort();
    syncAbort.current = null;
    onClose();
  };

  const compare = useCallback(async (l: CloudLinkRecord, prefer?: Side) => {
    setStep("loading");
    setError(null);
    try {
      setCheck(await checkSync(l, prefer));
      setStep("review");
    } catch (err) {
      if (isOfflineError(err)) {
        markSyncOffline();
        setError("You're offline. Check your connection and try again.");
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
    const saved = await linkStore.get().catch(() => null);
    setLink(saved);
    try {
      const me = await cloudLink.session();
      setUser(me);
      if (!me) return setStep("account");
      if (!saved) return setStep("where");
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
    setStep("running");
    setError(null);
    setProgress({ step: "code", done: 0, total: 1, label: "Preparing your site…" });
    try {
      const checked = await checkSync(l, "here");
      if (ctrl.signal.aborted) return;
      setCheck(checked);
      const res = await runSync(checked, { choices: {}, content: true, publish: true, publishDrafts: true, signal: ctrl.signal, onProgress: setProgress });
      if (ctrl.signal.aborted) return;
      setLink((await linkStore.get().catch(() => null)) ?? l);
      setResult(res);
      setStep("done");
    } catch (err) {
      if (ctrl.signal.aborted) return;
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
        <div className="sync-loading" role="status" data-cloud-sync="loading">
          <span className="spinner" />
          <span className="muted">{link ? "Checking your live site…" : "Checking your account…"}</span>
        </div>
      </Modal>
    );

  if (step === "account") return <AccountStep onClose={onClose} onSignedIn={() => void start()} />;

  if (step === "where")
    return (
      <WhereStep
        user={user}
        onClose={onClose}
        onLinked={(l, immediate) => {
          setLink(l);
          if (immediate) void publishImmediately(l);
          else void compare(l, "here");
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
          <Button kind="ghost" onClick={cancelSync}>
            Cancel
          </Button>
        }
      >
        <div className="sync-running" role="status" data-cloud-sync="running">
          <div className="sync-bar" aria-hidden="true">
            <span style={{ width: `${progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 8}%` }} />
          </div>
          <p className="muted small ellipsis">{progress?.label ?? "Starting…"}</p>
        </div>
      </Modal>
    );

  if (step === "done" && result && link) return <DoneStep link={link} result={result} onClose={onClose} />;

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
              <span className="modal-foot-note">
                <button
                  type="button"
                  className="link-btn small"
                  onClick={async () => {
                    await unlinkSite();
                    setLink(null);
                    setError(null);
                    setStep("where");
                  }}
                  data-cloud-unlink=""
                >
                  Unlink
                </button>
              </span>
            )}
            <Button kind="ghost" onClick={onClose}>
              Close
            </Button>
            <Button kind="outline" icon="refresh" onClick={() => void (link ? compare(link) : start())}>
              Try again
            </Button>
          </>
        }
      >
        <p className="field-error" role="alert" data-cloud-sync="error">
          {error ?? "Could not compare this site with Cloud."}
        </p>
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
      onRun={async (choices, contentChoices, content, publish, publishDraftIds) => {
        const ctrl = new AbortController();
        syncAbort.current = ctrl;
        setStep("running");
        setProgress(null);
        try {
          const res = await runSync(check, { choices, contentChoices, content, publish, publishDrafts: publishDraftIds, signal: ctrl.signal, onProgress: setProgress });
          if (ctrl.signal.aborted) return;
          setLink((await linkStore.get().catch(() => null)) ?? link);
          setResult(res);
          setStep("done");
        } catch (err) {
          if (ctrl.signal.aborted) return;
          setCheck(null);
          setError(message(err, "Could not publish this site."));
          setStep("review");
        } finally {
          if (syncAbort.current === ctrl) syncAbort.current = null;
        }
      }}
    />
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
            <button type="button" className="link-btn" onClick={oauth.cancel}>
              Cancel
            </button>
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
            <button type="button" className="link-btn" onClick={() => void desktop.openExternal(`${appUrl}/signup`)}>
              Create account
            </button>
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
      if (!project) return;
      if (mode === "new") {
        const res = await cloudLink.createSite(project.id, { name: cleanName, slug: cleanSlug });
        const made = res.site as { slug?: string; name?: string };
        onLinked(
          await linkSite(site.current, {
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
        if (!target) return;
        onLinked(
          await linkSite(site.current, {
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
          <Button kind="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          {limitHit && (
            <Button kind="outline" icon="external" onClick={() => void desktop.openExternal(`${appUrl}/billing`)}>
              Upgrade plan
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
          <div className="sync-loading" role="status">
            <span className="spinner" />
            <span className="muted">Preparing your account…</span>
          </div>
        ) : (
          <>
            {(projects?.length ?? 0) > 1 && (
              <FieldShell label="Workspace" htmlFor="sync-project">
                <Select id="sync-project" value={projectId} options={(projects ?? []).map((p) => ({ value: p.id, label: p.name, meta: p.orgName }))} onChange={(v) => setProjectId(v)} />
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
                  <p className="muted small sync-hint">
                    {needsNewProject
                      ? "We'll spin up your OvertCMS Cloud workspace and publish your content, media, and site automatically."
                      : "Content, media, and your built site publish together automatically."}
                  </p>
                </FieldShell>
              </div>
            ) : (
              <FieldShell label="Existing live site" htmlFor="sync-site">
                <Select id="sync-site" value={siteKey} placeholder={inProject.length ? "Choose a site" : "No published sites yet"} disabled={!inProject.length || busy} options={inProject.map((x) => ({ value: x.key, label: x.name, meta: x.siteSlug }))} onChange={setSiteKey} />
                <p className="muted small sync-hint">We compare your local files and content before publishing updates.</p>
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

function PathList({
  title,
  items,
  tone,
  icon,
  defaultOpen = false,
}: {
  title: string;
  items: { path: string; note?: string }[];
  tone?: "muted";
  icon: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (!items.length) return null;
  return (
    <section className={cx("sync-group", tone === "muted" && "muted")}>
      <button type="button" className="sync-group-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={icon} size={14} />
        <span>{title}</span>
        <span className="sync-count">{items.length}</span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
      </button>
      {open && (
        <ul className="sync-paths">
          {items.map((i) => (
            <li key={i.path}>
              <span className="mono ellipsis" data-tip={i.path} data-tip-overflow="">
                {i.path}
              </span>
              {i.note && <span className="sync-note small ellipsis">{i.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const CHANGE: Record<string, string> = { added: "new", changed: "changed", removed: "removed" };

function ReviewStep({
  check,
  onClose,
  onUnlink,
  onRun,
}: {
  check: SyncCheck;
  onClose: () => void;
  onUnlink: () => Promise<void>;
  onRun: (choices: Record<string, Side>, contentChoices: Record<string, Side>, content: boolean, publish: boolean, publishDraftIds: string[]) => Promise<void>;
}) {
  const { link } = check;
  const [choices, setChoices] = useState<Record<string, Side>>({});
  const [contentChoices, setContentChoices] = useState<Record<string, Side>>({});
  const drafts = useMemo(() => draftEntries(check.localContent), [check.localContent]);
  // All drafts are ON by default so publishing puts everything live unless toggled off to stay a draft.
  const [keepAsDraft, setKeepAsDraft] = useState<Record<string, boolean>>({});
  const selectedDraftIds = useMemo(() => drafts.filter((d) => !keepAsDraft[d.id]).map((d) => d.id), [drafts, keepAsDraft]);
  const allDraftsOn = drafts.length > 0 && selectedDraftIds.length === drafts.length;
  const plan = useMemo(() => resolve(check.plan, choices, check.here, check.cloud, { binaryUpload: check.caps.workspaceRawUpload }), [check, choices]);
  const contentPlan = useMemo(() => resolveContent(check.contentPlan, contentChoices, check.localContent, check.cloudContent), [check, contentChoices]);
  const held = plan.blocked.filter((b) => !b.config);
  const open = plan.conflicts.length + contentPlan.conflicts.length;
  const hasPull = plan.pull.length > 0 || contentPlan.pull.length > 0;
  const pushKeys = useMemo(() => new Set(contentPlan.push.map((i) => i.key)), [contentPlan.push]);
  const extraDraftPublishes = selectedDraftIds.filter((id) => !pushKeys.has(`entry:${id}`)).length;
  const totalContentPublish = contentPlan.push.length + extraDraftPublishes;
  const nothing = !plan.push.length && !plan.pull.length && !totalContentPublish && !contentPlan.pull.length && !open;
  const blockedHint = open > 0 ? "Choose Local or Live for each conflict above to continue" : undefined;

  return (
    <Modal
      title={`Publish ${link.siteName}`}
      onClose={onClose}
      width={500}
      footer={
        <>
          <span className="modal-foot-note">
            <button type="button" className="link-btn small" onClick={() => void onUnlink()} data-cloud-unlink="">
              Disconnect live site
            </button>
          </span>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          {hasPull && (
            <Button kind="outline" onClick={() => void onRun(choices, contentChoices, true, false, selectedDraftIds)} disabled={open > 0} data-tip={blockedHint} data-cloud-sync-run="">
              Sync only
            </Button>
          )}
          <Button kind="primary" icon="upload" onClick={() => void onRun(choices, contentChoices, true, true, selectedDraftIds)} disabled={open > 0} data-tip={blockedHint} data-cloud-sync-live="">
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
            <button type="button" className="link-btn small" onClick={() => void desktop.openExternal(link.liveUrl!)}>
              {link.liveUrl.replace(/^https?:\/\//, "")}
            </button>
          )}
        </p>

        <p className="sync-summary" data-cloud-sync-summary="">
          {nothing
            ? "Everything matches your live site. Publish anytime to rebuild."
            : [
                plan.push.length && `${plural(plan.push.length, "file")} to publish`,
                plan.pull.length && `${plural(plan.pull.length, "file")} to pull`,
                totalContentPublish && `${plural(totalContentPublish, "content update")} to publish`,
                contentPlan.pull.length && `${plural(contentPlan.pull.length, "live update")} to bring here`,
                open && `${plural(open, "conflict")} to choose`,
              ]
                .filter(Boolean)
                .join(" · ")}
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
                      {!on && <span className="muted small"> · Draft</span>}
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

        {check.contentPlan.conflicts.length > 0 && (
          <section className="sync-group" data-cloud-sync-content-conflicts="">
            <div className="sync-group-head static">
              <Icon name="warning" size={14} />
              <span>Edited in both places</span>
              {contentPlan.conflicts.length > 0 && <span className="muted small">Pick Local or Live</span>}
              <span className="sync-count">{check.contentPlan.conflicts.length}</span>
            </div>
            <ul className="sync-paths sync-choices">
              {check.contentPlan.conflicts.map((c) => (
                <li key={c.key}>
                  <span className="ellipsis" data-tip={c.detail ? `${c.label} (${c.detail})` : c.label} data-tip-overflow="">
                    {c.label}
                    {c.detail && <span className="muted small"> · {c.detail}</span>}
                  </span>
                  <Segmented
                    size="sm"
                    label={`Keep which version of ${c.label}`}
                    value={contentChoices[c.key]}
                    onChange={(v) => setContentChoices({ ...contentChoices, [c.key]: v })}
                    options={[
                      { value: "here", label: "Local", title: `Local: ${CHANGE[c.here]}` },
                      { value: "cloud", label: "Live", title: `Live: ${CHANGE[c.cloud]}` },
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
              {plan.conflicts.length > 0 && <span className="muted small">Pick Local or Live</span>}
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
                      { value: "here", label: "Local", title: `Local: ${CHANGE[c.here]}` },
                      { value: "cloud", label: "Live", title: `Live: ${CHANGE[c.cloud]}` },
                    ]}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        <PathList title="Content to publish" icon="upload" items={contentPlan.push.map((i) => ({ path: i.label, note: i.detail ? `${i.detail} · ${CHANGE[i.change]}` : CHANGE[i.change] }))} />
        <PathList title="Live content to bring here" icon="download" items={contentPlan.pull.map((i) => ({ path: i.label, note: i.detail ? `${i.detail} · ${CHANGE[i.change]}` : CHANGE[i.change] }))} />
        <PathList title="Files to publish" icon="upload" items={plan.push.map((i) => ({ path: i.path, note: CHANGE[i.change] }))} />
        <PathList title="Files to bring here" icon="download" items={plan.pull.map((i) => ({ path: i.path, note: CHANGE[i.change] }))} />
        <PathList title="Skipped files" icon="clock" tone="muted" items={held.map((b) => ({ path: b.path, note: b.reason }))} />

        {plan.warnings.map((w) => (
          <p key={w} className="form-error">
            {w}
          </p>
        ))}

        {hasPull && <p className="muted small">Before pulling live content, Studio saves an automatic local backup.</p>}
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
    if (captcha) out.add(`The ${captcha[1]} form uses a CAPTCHA. Its secret key never leaves a Core, so if ${where === "live site" ? "the live site" : where} has none yet, add it there: the form refuses submissions until then.`);
    else if (/ignored unknown record type "form"/.test(w)) out.add(`Forms were not published: ${where === "live site" ? "the live site's" : "this computer's"} OvertCMS Core is older than 0.4. They go with the next publish once it is updated.`);
  }
  return [...out];
}

function DoneStep({ link, result, onClose }: { link: CloudLinkRecord; result: SyncResult; onClose: () => void }) {
  const c = result.content;
  const contentFailed = Boolean(c?.errors?.length);
  const live = Boolean(result.liveUrl) && !result.publishError;
  const troubled = Boolean(result.publishError || contentFailed || result.contentPullError || result.failed.length);
  const formNotes = [...formWarnings(c?.warnings, "live site"), ...formWarnings(result.contentPullWarnings, "this computer")];
  return (
    <Modal
      title={live ? "Site is live" : result.publishError ? "Not published" : troubled ? "Partly synced" : "Synced"}
      onClose={onClose}
      width={500}
      footer={
        <>
          {result.liveUrl && (
            <Button kind="outline" icon="external" onClick={() => void desktop.openExternal(result.liveUrl!)}>
              Open live site
            </Button>
          )}
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="sync-done" data-cloud-sync="done">
        {result.liveUrl && (
          <p className="sync-live" data-cloud-live-url={result.liveUrl}>
            <span className="live-dot" aria-hidden="true" /> {result.liveUrl.replace(/^https?:\/\//, "")}
          </p>
        )}
        <ul className="sync-facts">
          {(result.pushed.length > 0 || result.pulled.length > 0 || !result.failed.length) && <li>
            <Icon name="check" size={14} /> {result.pushed.length || result.pulled.length ? [result.pushed.length && `${plural(result.pushed.length, "file")} updated`, result.pulled.length && `${plural(result.pulled.length, "file")} pulled`].filter(Boolean).join(", ") : "Code is up to date"}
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
          {!result.contentPushed && !result.contentPulled && !contentFailed && !result.contentPullError && !formNotes.length && (
            <li>
              <Icon name="check" size={14} /> Content is up to date
            </li>
          )}
          {result.builtLocally && result.liveUrl && (
            <li>
              <Icon name="check" size={14} /> Built locally and verified before going live
            </li>
          )}
        </ul>
        {result.publishError && (
          <p className="form-error" role="alert">
            {result.publishError}
          </p>
        )}
        {contentFailed && (
          <div className="form-error" role="alert">
            Content push reported an issue: {c!.errors!.slice(0, 3).join(" ")}
          </div>
        )}
        {result.contentPullError && (
          <div className="form-error" role="alert">
            Could not bring live content here: {result.contentPullError}
          </div>
        )}
        {(result.mediaPullFailed ?? 0) > 0 && (
          <div className="form-error" role="alert">
            {plural(result.mediaPullFailed ?? 0, "media file")} of the live content could not be brought here. Upload {result.mediaPullFailed === 1 ? "it" : "them"} again in Media.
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
