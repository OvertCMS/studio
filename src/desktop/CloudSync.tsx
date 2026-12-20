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
import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "../lib/store";
import { currentSite } from "../lib/api";
import { CloudApiError, type CloudProject, type CloudStudioSite, type CloudUser } from "../lib/cloud";
import { cloudLink, cloudLinkAppUrl } from "../lib/sync/cloudLink";
import { checkSync, linkSite, linkStore, runSync, unlinkSite, type CloudLinkRecord, type SyncCheck, type SyncProgress, type SyncResult } from "../lib/sync/engine";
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

function SyncFlow({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [step, setStep] = useState<Step>("loading");
  const [user, setUser] = useState<CloudUser | null>(null);
  const [link, setLink] = useState<CloudLinkRecord | null>(null);
  const [check, setCheck] = useState<SyncCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);

  const compare = useCallback(async (l: CloudLinkRecord, prefer?: Side) => {
    setStep("loading");
    setError(null);
    try {
      setCheck(await checkSync(l, prefer));
      setStep("review");
    } catch (err) {
      setError(
        err instanceof CloudApiError && err.status === 404
          ? `${l.siteName} is no longer in ${l.projectName} on Cloud. Unlink it to put this site on Cloud again; nothing here changes.`
          : message(err, "Could not compare this site with Cloud."),
      );
      setStep("review");
    }
  }, []);

  const start = useCallback(async () => {
    setStep("loading");
    setError(null);
    const [me, saved] = await Promise.all([cloudLink.session(), linkStore.get().catch(() => null)]);
    setUser(me);
    setLink(saved);
    if (!me) return setStep("account");
    if (!saved) return setStep("where");
    await compare(saved);
  }, [compare]);

  useEffect(() => {
    void start();
  }, [start]);

  const title = link ? `Sync with ${link.siteName}` : "Put this site on OvertCMS Cloud";

  if (step === "loading")
    return (
      <Modal title={title} onClose={onClose} width={560}>
        <div className="sync-loading" role="status" data-cloud-sync="loading">
          <span className="spinner" />
          <span className="muted">{link ? "Comparing this computer with Cloud…" : "Checking your OvertCMS Cloud account…"}</span>
        </div>
      </Modal>
    );

  if (step === "account") return <AccountStep onClose={onClose} onSignedIn={() => void start()} />;

  if (step === "where")
    return (
      <WhereStep
        user={user}
        onClose={onClose}
        onLinked={(l) => {
          setLink(l);
          // A new link: this computer's version is the one going live.
          void compare(l, "here");
        }}
      />
    );

  if (step === "running")
    return (
      <Modal title={title} onClose={() => undefined} width={560}>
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
            {link && (
              <Button kind="outline" icon="refresh" onClick={() => void compare(link)}>
                Try again
              </Button>
            )}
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
      onRun={async (choices, content, publish) => {
        setStep("running");
        setProgress(null);
        const res = await runSync(check, { choices, content, publish, onProgress: setProgress });
        setLink((await linkStore.get().catch(() => null)) ?? link);
        setResult(res);
        setStep("done");
      }}
    />
  );
}

// 1. The account -------------------------------------------------------------------------------------

function AccountStep({ onClose, onSignedIn }: { onClose: () => void; onSignedIn: () => void }) {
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
      setError(err instanceof CloudApiError && (err.status === 401 || err.status === 400) ? "That email and password do not match." : message(err, "Could not sign in to OvertCMS Cloud."));
    } finally {
      setBusy(false);
    }
  };
  const disabled = busy || oauth.busy !== null;

  return (
    <Modal title="Put this site on OvertCMS Cloud" onClose={onClose} width={440}>
      <div className="sync-account" data-cloud-sync="account">
        <p className="muted sync-lead">Sign in to OvertCMS Cloud. This site stays on this computer; Cloud gets a copy to put live.</p>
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

function WhereStep({ user, onClose, onLinked }: { user: CloudUser | null; onClose: () => void; onLinked: (l: CloudLinkRecord) => void }) {
  const s = useStore();
  const [projects, setProjects] = useState<CloudProject[] | null>(null);
  const [sites, setSites] = useState<CloudStudioSite[]>([]);
  const [projectId, setProjectId] = useState("");
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [siteKey, setSiteKey] = useState("");
  const siteName = s.site?.name || currentSite() || "My site";
  const [name, setName] = useState(siteName);
  const [slug, setSlug] = useState(slugify(currentSite() && currentSite() !== "default" ? currentSite() : siteName));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void Promise.all([cloudLink.projects(), cloudLink.sites().catch(() => [] as CloudStudioSite[])]).then(
      ([p, st]) => {
        const running = p.filter((x) => x.status === "running");
        setProjects(running);
        setSites(st);
        setProjectId(running[0]?.id ?? "");
      },
      (err: unknown) => setError(message(err, "Could not load your Cloud projects.")),
    );
  }, []);

  const inProject = useMemo(() => sites.filter((x) => x.projectId === projectId), [sites, projectId]);
  const project = projects?.find((p) => p.id === projectId);

  const go = async () => {
    if (!project) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "new") {
        const res = await cloudLink.createSite(project.id, { name: name.trim() || siteName, slug: slugify(slug) });
        const made = res.site as { slug?: string; name?: string };
        onLinked(await linkSite({ orgId: project.orgId, projectId: project.id, projectName: project.name, siteSlug: String(made.slug ?? slugify(slug)), siteName: String(made.name ?? name), deliveryUrl: project.deliveryUrl }));
      } else {
        const site = inProject.find((x) => x.key === siteKey);
        if (!site) return;
        onLinked(await linkSite({ orgId: project.orgId, projectId: project.id, projectName: project.name, siteSlug: site.siteSlug, siteName: site.name, liveUrl: site.liveSiteUrl, deliveryUrl: site.deliveryUrl || project.deliveryUrl }));
      }
    } catch (err) {
      setError(message(err, "Could not set that up on Cloud."));
      setBusy(false);
    }
  };

  const appUrl = cloudLinkAppUrl();
  return (
    <Modal
      title="Put this site on OvertCMS Cloud"
      onClose={onClose}
      width={520}
      footer={
        <>
          <span className="modal-foot-note muted small ellipsis">{user ? `Signed in as ${user.email}` : ""}</span>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" onClick={() => void go()} disabled={busy || !project || (mode === "existing" && !siteKey) || (mode === "new" && !name.trim())} data-cloud-sync-link="">
            {busy ? "Setting up…" : "Continue"}
          </Button>
        </>
      }
    >
      <div className="sync-where" data-cloud-sync="where">
        {projects === null && !error ? (
          <div className="sync-loading" role="status">
            <span className="spinner" />
            <span className="muted">Loading your projects…</span>
          </div>
        ) : projects?.length === 0 ? (
          <div className="sync-empty">
            <p>You have no running project on Cloud yet.</p>
            <Button kind="outline" icon="external" onClick={() => void desktop.openExternal(appUrl)}>
              Open OvertCMS Cloud
            </Button>
          </div>
        ) : (
          <>
            <FieldShell label="Project" htmlFor="sync-project">
              <Select id="sync-project" value={projectId} options={(projects ?? []).map((p) => ({ value: p.id, label: p.name, meta: p.orgName }))} onChange={(v) => setProjectId(v)} />
            </FieldShell>
            <FieldShell label="Site on Cloud">
              <Segmented
                label="Site on Cloud"
                value={mode}
                onChange={setMode}
                options={[
                  { value: "new", label: "A new site" },
                  { value: "existing", label: "A site already there" },
                ]}
              />
            </FieldShell>
            {mode === "new" ? (
              <div className="sync-fields">
                <FieldShell label="Name" htmlFor="sync-name">
                  <input id="sync-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
                </FieldShell>
                <FieldShell label="Address name" htmlFor="sync-slug">
                  <input id="sync-slug" className="input mono" value={slug} onChange={(e) => setSlug(e.target.value)} onBlur={() => setSlug(slugify(slug))} />
                  <p className="muted small sync-hint">Letters, numbers and dashes: part of the site's address on Cloud.</p>
                </FieldShell>
              </div>
            ) : (
              <FieldShell label="Site" htmlFor="sync-site">
                <Select id="sync-site" value={siteKey} placeholder={inProject.length ? "Choose a site" : "No sites in this project"} disabled={!inProject.length} options={inProject.map((x) => ({ value: x.key, label: x.name, meta: x.siteSlug }))} onChange={setSiteKey} />
                <p className="muted small sync-hint">Its code is compared with this computer's before anything moves.</p>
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

function PathList({ title, items, tone, icon }: { title: string; items: { path: string; note?: string }[]; tone?: "muted"; icon: string }) {
  const [open, setOpen] = useState(items.length <= 6);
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

function ReviewStep({ check, onClose, onUnlink, onRun }: { check: SyncCheck; onClose: () => void; onUnlink: () => Promise<void>; onRun: (choices: Record<string, Side>, content: boolean, publish: boolean) => Promise<void> }) {
  const { link } = check;
  const [choices, setChoices] = useState<Record<string, Side>>({});
  const [content, setContent] = useState(!link.contentSyncedAt);
  const plan = useMemo(() => resolve(check.plan, choices, check.here, check.cloud, { binaryUpload: check.caps.workspaceRawUpload }), [check, choices]);
  const config = plan.blocked.filter((b) => b.config);
  const held = plan.blocked.filter((b) => !b.config);
  const open = plan.conflicts.length;
  const nothing = !plan.push.length && !plan.pull.length && !open;
  const where = `${link.siteName} · ${link.projectName}`;

  return (
    <Modal
      title={`Sync with ${link.siteName}`}
      onClose={onClose}
      width={600}
      footer={
        <>
          <span className="modal-foot-note">
            <button type="button" className="link-btn small" onClick={() => void onUnlink()} data-cloud-unlink="">
              Unlink
            </button>
          </span>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="outline" onClick={() => void onRun(choices, content, false)} disabled={open > 0 || (nothing && !content)} data-cloud-sync-run="">
            Sync
          </Button>
          <Button kind="primary" icon="upload" onClick={() => void onRun(choices, content, true)} disabled={open > 0} data-cloud-sync-live="">
            {link.lastPublishAt ? "Sync and publish" : "Sync and go live"}
          </Button>
        </>
      }
    >
      <div className="sync-review" data-cloud-sync="review">
        <p className="sync-where-line">
          <Icon name="cloud" size={14} />
          <span className="ellipsis">{where}</span>
          {link.liveUrl && (
            <button type="button" className="link-btn small" onClick={() => void desktop.openExternal(link.liveUrl!)}>
              {link.liveUrl.replace(/^https?:\/\//, "")}
            </button>
          )}
        </p>

        <p className="sync-summary" data-cloud-sync-summary="">
          {nothing ? "This computer and Cloud have the same code." : [plan.push.length && `${plural(plan.push.length, "file")} to send`, plan.pull.length && `${plural(plan.pull.length, "file")} to bring here`, open && `${open} to choose`].filter(Boolean).join(" · ")}
        </p>

        {check.plan.conflicts.length > 0 && (
          <section className="sync-group" data-cloud-sync-conflicts="">
            <div className="sync-group-head static">
              <Icon name="warning" size={14} />
              <span>Changed on both sides</span>
              {open > 0 && <span className="muted small">Choose the version to keep</span>}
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
                      { value: "here", label: "This computer's", title: `Here: ${CHANGE[c.here]}` },
                      { value: "cloud", label: "Cloud's", title: `On Cloud: ${CHANGE[c.cloud]}` },
                    ]}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        <PathList title="To send to Cloud" icon="upload" items={plan.push.map((i) => ({ path: i.path, note: CHANGE[i.change] }))} />
        <PathList title="To bring to this computer" icon="download" items={plan.pull.map((i) => ({ path: i.path, note: CHANGE[i.change] }))} />
        <PathList title="Not sent" icon="clock" items={held.map((b) => ({ path: b.path, note: b.reason }))} />
        <PathList title="Outside src/ and public/: stays as it is on each side" icon="settings" tone="muted" items={config.map((b) => ({ path: b.path }))} />

        {plan.warnings.map((w) => (
          <p key={w} className="form-error">
            {w}
          </p>
        ))}

        <div className="sync-option">
          <div>
            <div className="sync-option-title">Send the content too</div>
            <p className="muted small">
              Collections, entries, settings and redirects from this computer’s Core, checked on Cloud before anything changes.{" "}
              {check.caps.mediaSync ? "Media files go with them." : "Media files go once Cloud takes them from the app."}
              {link.contentSyncedAt ? " This replaces Cloud's copy of the same entries." : ""}
            </p>
          </div>
          <Switch checked={content} onChange={setContent} label="Send the content too" />
        </div>
      </div>
    </Modal>
  );
}

// 4. Done ---------------------------------------------------------------------------------------------

function DoneStep({ link, result, onClose }: { link: CloudLinkRecord; result: SyncResult; onClose: () => void }) {
  const c = result.content;
  const contentFailed = Boolean(c?.errors?.length);
  return (
    <Modal
      title={result.liveUrl ? "Live on OvertCMS Cloud" : "Synced with Cloud"}
      onClose={onClose}
      width={520}
      footer={
        <>
          {result.liveUrl && (
            <Button kind="outline" icon="external" onClick={() => void desktop.openExternal(result.liveUrl!)}>
              Open the site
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
          <li>
            <Icon name="check" size={14} /> {result.pushed.length || result.pulled.length ? [result.pushed.length && `${plural(result.pushed.length, "file")} sent`, result.pulled.length && `${plural(result.pulled.length, "file")} brought here`].filter(Boolean).join(", ") : "The code was already the same"}
          </li>
          {c && !contentFailed && (
            <li>
              <Icon name="check" size={14} /> Content: {plural(c.postTypes, "collection")}, {plural(c.entries, "entry", "entries")}, {plural(c.redirects, "redirect")}
              {result.mediaUploaded ? `, ${plural(result.mediaUploaded, "media file")}` : ""}
            </li>
          )}
          {result.builtLocally && result.liveUrl && (
            <li>
              <Icon name="check" size={14} /> Built locally and uploaded as a verified static site
            </li>
          )}
        </ul>
        {result.publishError && (
          <p className="form-error" role="alert">
            Cloud could not put it live: {result.publishError}
          </p>
        )}
        {contentFailed && (
          <div className="form-error" role="alert">
            The content was not sent: {c!.errors!.slice(0, 3).join(" ")}
          </div>
        )}
        {result.failed.length > 0 && <PathList title="Did not go through" icon="warning" items={result.failed.map((f) => ({ path: f.path, note: f.reason }))} />}
        <p className="muted small">
          Linked to {link.siteName} in {link.projectName}. Next time, only what changed moves.
        </p>
      </div>
    </Modal>
  );
}
