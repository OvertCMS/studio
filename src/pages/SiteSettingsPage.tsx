/**
 * The active site's settings, as tabs of Settings (pages/SettingsPage.tsx): General; Search & AI;
 * Redirects & webhooks (with Export & import); and Connect external AI (the MCP endpoint, API keys
 * and the agent kill switch). Each section shows only to accounts that can act on it
 * (lib/surfaces.ts). The site's own content (brand, navigation...) changes in the chat.
 */
import { useEffect, useRef, useState } from "react";
import { sites as sitesApi } from "../lib/api";
import { isCloudMode, trashCloudSite, useCloud } from "../lib/cloud";
import { store, useStore } from "../lib/store";
import { navigate } from "../router";
import { AI_SETTINGS, SITE_SETTINGS, aiSettingsFor, siteSettingsFor } from "../lib/surfaces";
import type { Redirect, SiteInfo } from "../lib/types";
import { dropUnsaved, rebaseDraft, useUnsaved } from "../lib/unsaved";
import { isWorkspaceAvailable, refreshPreview, workspaceApi } from "../lib/workspace";
import { cloudLinkAvailable } from "../lib/sync/cloudLink";
import { useSyncStatus } from "../lib/sync/engine";
import { desktop, isLocalCore } from "../desktop/desktop";
import { Badge, Button, Empty, FieldShell, HelpTip, Modal, TextInput, cx } from "../ui/controls";
import { TimeZoneSelect } from "../ui/TimeZoneSelect";
import { Icon } from "../ui/Icon";
import { LanguagesField } from "../ui/LanguageSelect";
import { Select } from "../ui/Select";
import { ImportDialog, ImportDrop, exportSite } from "./ImportPreview";
import { ApiKeySettings } from "./settings/ApiKeys";
import { DomainsSettings } from "./settings/Domains";
import { EnvVarsSettings } from "./settings/EnvVars";
import { McpConnect } from "./settings/McpConnect";
import { Confirm, Facts, Loading, Section, Time, cancelled, errorText, useLoad } from "./settings/kit";
import { VisibilitySettings } from "./settings/Visibility";
import { WebhookSettings } from "./settings/Webhooks";
import "../styles/pages.css";

const generalOf = (site: SiteInfo | null | undefined) => ({
  name: site?.name ?? "",
  baseUrl: site?.baseUrl ?? "",
  timezone: site?.timezone ?? "UTC",
  defaultLocale: site?.defaultLocale ?? "en",
  locales: site?.locales?.length ? site.locales : [site?.defaultLocale ?? "en"],
  instruction: site?.instruction ?? "",
});

function General() {
  const s = useStore();
  const cloud = useCloud();
  const site = s.site;
  const [draft, setDraft] = useState(() => generalOf(site));
  const { name, baseUrl, timezone, defaultLocale, locales, instruction } = draft;
  const edit = (patch: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...patch }));
  /** The record the draft started from: a save elsewhere updates only fields not being edited here. */
  const from = useRef({ slug: site?.slug, values: draft });
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const [trashStep, setTrashStep] = useState<"closed" | "warn" | "verify">("closed");
  const [trashConfirmSlug, setTrashConfirmSlug] = useState("");
  const [trashBusy, setTrashBusy] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const siteUpdated = site?.updatedAt ?? "";
  const siteBase = site?.baseUrl ?? "";
  useEffect(() => {
    if (!site) return;
    const now = generalOf(site);
    const was = from.current;
    from.current = { slug: site.slug, values: now };
    setDraft((d) => (was.slug === site.slug ? rebaseDraft(d, was.values, now) : now));
  }, [site?.slug, siteUpdated, siteBase]); // eslint-disable-line react-hooks/exhaustive-deps
  const allLocales = locales.includes(defaultLocale) ? locales : [defaultLocale, ...locales];
  const changes: Partial<Record<keyof SiteInfo, unknown>> = {};
  if (site) {
    if (name.trim() !== site.name) changes.name = name.trim();
    if (baseUrl.trim() !== (site.baseUrl ?? "")) changes.baseUrl = baseUrl.trim();
    if (timezone !== (site.timezone ?? "UTC")) changes.timezone = timezone;
    if (defaultLocale.trim() !== (site.defaultLocale ?? "")) changes.defaultLocale = defaultLocale.trim();
    if (JSON.stringify(allLocales) !== JSON.stringify(site.locales ?? [])) changes.locales = allLocales;
    if (instruction.trim() !== (site.instruction ?? "")) changes.instruction = instruction.trim();
  }
  const dirty = Object.keys(changes).length > 0;
  const can = s.allows("site.update");
  useUnsaved(can && dirty);
  if (!site) return <Loading />;
  const save = async () => {
    setBusy(true);
    setIssues({});
    const clear: string[] = [];
    const body: Record<string, unknown> = { ...changes };
    for (const k of ["baseUrl", "instruction"] as const)
      if (k in body && body[k] === "") {
        delete body[k];
        clear.push(k);
      }
    try {
      const next = await sitesApi.update({ ...body, clearFields: clear });
      store.site = next;
      store.sites = store.sites.map((x) => (x.slug === next.slug ? { ...x, ...next } : x));
      store.emit();
      void refreshPreview({ content: true });
      store.toast("Saved.", "success");
    } catch (err) {
      if (cancelled(err)) return;
      const e = err as { issues?: { field?: string; message: string }[] };
      if (e.issues?.length) setIssues(Object.fromEntries(e.issues.map((i) => [i.field ?? "form", i.message])));
      else store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Section title="Site" id="general" meta={<span className="mono muted">{site.slug}</span>}>
        <fieldset className="fset fields" disabled={!can}>
          <FieldShell label="Name" htmlFor="site-name" error={issues.name}>
            <TextInput id="site-name" value={name} onChange={(v) => edit({ name: v ?? "" })} maxLength={200} />
          </FieldShell>
          <FieldShell label="Address" htmlFor="site-url" help="Where the site is published. Studio finds the site's canvas page here." error={issues.baseUrl}>
            <TextInput id="site-url" className="mono" value={baseUrl} onChange={(v) => edit({ baseUrl: v ?? "" })} type="url" placeholder="https://example.com" />
          </FieldShell>
          <FieldShell label="Time zone" htmlFor="site-tz" help="Scheduled publishing and the site's dates use it." error={issues.timezone}>
            <TimeZoneSelect id="site-tz" look="inline" value={timezone} onChange={(v) => edit({ timezone: v })} data-site-timezone="" />
          </FieldShell>
          <FieldShell label="Languages" help="The languages the site is written in. New pages start in the default one." error={issues.locales ?? issues.defaultLocale}>
            <LanguagesField
              id="site-languages"
              defaultLocale={defaultLocale}
              locales={allLocales}
              onChange={(next) => edit({ defaultLocale: next.defaultLocale, locales: next.locales })}
            />
          </FieldShell>
          <FieldShell label="AI instruction" htmlFor="site-instruction" help="What every assistant should know about this site: its voice, audience and rules." error={issues.instruction}>
            <textarea id="site-instruction" className="input textarea" rows={4} maxLength={8000} value={instruction} onChange={(e) => edit({ instruction: e.target.value })} />
          </FieldShell>
          {issues.form && <p className="field-error">{issues.form}</p>}
        </fieldset>
      </Section>
      {can && dirty && (
        <div className="set-savebar" data-general-save>
          <Button
            kind="ghost"
            disabled={busy}
            onClick={() => {
              setDraft(generalOf(site));
              setIssues({});
            }}
          >
            Discard
          </Button>
          <Button kind="primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      )}
      <Section title="Details" id="facts">
        <Facts
          rows={[
            ["Schema", <span className="num">{`version ${site.schemaVersion ?? 0}`}</span>],
            ["Created", <Time iso={site.createdAt} date />],
            ["Updated", <Time iso={site.updatedAt} />],
          ]}
        />
      </Section>
      {isWorkspaceAvailable() && <SiteCode slug={site.slug} />}
      <CloudLink />
      {((isCloudMode() && cloud.activeProject) || isLocalCore()) && can && site.slug !== "default" && (
        <>
          <Section
            title="Move site to trash"
            id="danger"
            desc={
              isLocalCore() ? (
                <>
                  Moves <span className="mono">{site.slug}</span> and its local files to Trash on this computer. You can restore it or delete it permanently anytime in Settings → Trash.
                </>
              ) : (
                <>
                  Takes <span className="mono">{site.slug}</span> offline immediately (live address, Delivery API, and Agent API disabled) and keeps it recoverable in Settings → Trash for 30 days. Other sites in this project are unaffected.
                </>
              )
            }
            actions={
              <Button
                size="sm"
                kind="danger"
                icon="trash"
                onClick={() => {
                  setTrashConfirmSlug("");
                  setTrashError(null);
                  setTrashStep("warn");
                }}
                data-site-trash=""
              >
                Move to trash
              </Button>
            }
          />
          {trashStep === "warn" && (
            <Modal
              title={`Move ${site.name} to trash?`}
              onClose={() => setTrashStep("closed")}
              width={440}
              footer={
                <>
                  <Button kind="ghost" onClick={() => setTrashStep("closed")}>
                    Cancel
                  </Button>
                  <Button
                    kind="danger"
                    onClick={() => {
                      setTrashConfirmSlug("");
                      setTrashError(null);
                      setTrashStep("verify");
                    }}
                    data-site-trash-continue=""
                  >
                    Continue
                  </Button>
                </>
              }
            >
              <p className="muted">
                {isLocalCore() ? (
                  <>
                    <span className="mono">{site.slug}</span> will be moved to Trash on this computer. Your content and files stay recoverable anytime from Settings → Trash until you permanently delete them.
                  </>
                ) : (
                  <>
                    The live site and all API endpoints for <span className="mono">{site.slug}</span> will turn off immediately. You can restore it from Settings → Trash within 30 days. Other sites in this project stay unaffected.
                  </>
                )}
              </p>
            </Modal>
          )}
          {trashStep === "verify" && (
            <Modal
              title={`Confirm moving ${site.name} to trash`}
              onClose={() => {
                if (!trashBusy) setTrashStep("closed");
              }}
              width={440}
              footer={
                <>
                  <Button kind="ghost" disabled={trashBusy} onClick={() => setTrashStep("warn")}>
                    Back
                  </Button>
                  <Button kind="ghost" disabled={trashBusy} onClick={() => setTrashStep("closed")}>
                    Cancel
                  </Button>
                  <Button
                    kind="danger"
                    disabled={trashBusy || trashConfirmSlug.trim() !== site.slug}
                    onClick={async () => {
                      setTrashBusy(true);
                      setTrashError(null);
                      try {
                        if (isLocalCore()) {
                          await desktop.trashLocalSite(site.slug);
                        } else {
                          await trashCloudSite(cloud.activeProject!.id, site.slug);
                        }
                        await store.loadSites().catch(() => undefined);
                        store.toast(`Moved ${site.name} to Trash.`, "success");
                        setTrashStep("closed");
                        dropUnsaved();
                        navigate("/sites");
                      } catch (err) {
                        if (!cancelled(err)) setTrashError(errorText(err));
                      } finally {
                        setTrashBusy(false);
                      }
                    }}
                    data-site-trash-confirm=""
                  >
                    {trashBusy ? "Moving…" : "Move to trash"}
                  </Button>
                </>
              }
            >
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (trashBusy || trashConfirmSlug.trim() !== site.slug) return;
                  setTrashBusy(true);
                  setTrashError(null);
                  try {
                    if (isLocalCore()) {
                      await desktop.trashLocalSite(site.slug);
                    } else {
                      await trashCloudSite(cloud.activeProject!.id, site.slug);
                    }
                    await store.loadSites().catch(() => undefined);
                    store.toast(`Moved ${site.name} to Trash.`, "success");
                    setTrashStep("closed");
                    dropUnsaved();
                    navigate("/sites");
                  } catch (err) {
                    if (!cancelled(err)) setTrashError(errorText(err));
                  } finally {
                    setTrashBusy(false);
                  }
                }}
              >
                <p className="muted">
                  To confirm moving <span className="mono">{site.slug}</span> to Trash, type <strong className="mono">{site.slug}</strong> below.
                </p>
                <FieldShell label={`Type "${site.slug}" to confirm`} htmlFor="trash-site-confirm" error={trashError ?? undefined}>
                  <TextInput
                    id="trash-site-confirm"
                    className="mono"
                    value={trashConfirmSlug}
                    onChange={(v) => setTrashConfirmSlug(v ?? "")}
                    placeholder={site.slug}
                    autoFocus
                  />
                </FieldShell>
              </form>
            </Modal>
          )}
        </>
      )}
    </>
  );
}

/** The site's code (its templates, styles and build setup) as a .zip, to keep or host elsewhere. */
function SiteCode({ slug }: { slug: string }) {
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const name = await workspaceApi.downloadExportZip(slug);
      store.toast(`Exported ${name}`, "success");
    } catch (err) {
      store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title="Site code"
      id="code"
      desc="The site's templates, styles and build setup, ready to run or host anywhere. Content stays in OvertCMS."
      actions={
        <Button size="sm" kind="outline" icon="download" disabled={busy} onClick={() => void download()} data-export-code="">
          {busy ? "Preparing…" : "Export .zip"}
        </Button>
      }
    />
  );
}

/** A site on this computer: which Cloud site it goes live on and syncs with (src/desktop/CloudSync.tsx). */
function CloudLink() {
  const s = useStore();
  const st = useSyncStatus();
  if (!cloudLinkAvailable() || st.phase === "unavailable") return null;
  const link = st.link;
  const when = link?.lastSyncAt ? new Date(link.lastSyncAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : null;
  return (
    <Section
      title="Publishing"
      id="cloud"
      desc={
        link
          ? `Published as ${link.siteName}${link.liveUrl ? ` (${link.liveUrl.replace(/^https?:\/\//, "")})` : ""}. ${when ? `Last published ${when}.` : "Not published yet."}`
          : "This site lives on this computer. Publish it when you are ready to put it online."
      }
      actions={
        <>
          {link?.liveUrl && (
            <Button size="sm" kind="ghost" icon="external" onClick={() => void desktop.openExternal(link.liveUrl!)}>
              Open live site
            </Button>
          )}
          <Button size="sm" kind="outline" icon="upload" onClick={() => s.setUi({ cloudSyncOpen: true })} data-cloud-settings="">
            {link ? "Publish updates…" : "Publish…"}
          </Button>
        </>
      }
    />
  );
}

function Redirects() {
  const s = useStore();
  const { value: list, error, reload } = useLoad<Redirect[]>(() => sitesApi.redirects(), [s.slug]);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [code, setCode] = useState(301);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Redirect | null>(null);
  const can = s.allows("redirects.change");
  useUnsaved(Boolean(from.trim() || to.trim()));
  const add = async () => {
    setBusy(true);
    setErr(null);
    try {
      await sitesApi.addRedirect({ fromPath: from.trim(), toPath: to.trim(), statusCode: code });
      setFrom("");
      setTo("");
      reload();
      store.toast("Redirect added.", "success");
    } catch (e) {
      if (!cancelled(e)) setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  if (error)
    return (
      <Section title="Redirects" id="redirects">
        <p className="field-error">{error}</p>
      </Section>
    );
  const shown = (list ?? []).filter((r) => !q || r.fromPath.includes(q) || r.toPath.includes(q));
  return (
    <>
      <Section
        title="Redirects"
        id="redirects"
        meta={
          <>
            {list?.length ? <span className="num">{list.length}</span> : null}
            <HelpTip label="About redirects and webhooks">The assistant can set up redirects and webhooks from a chat, too: ask it.</HelpTip>
          </>
        }
      >
        {can && (
          <form
            className="redirect-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (from.trim() && to.trim()) void add();
            }}
            data-redirect-form
          >
            <input className="input mono" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} placeholder="/old-address" data-redirect-from />
            <Icon name="chevron" size={14} className="redirect-arrow" />
            <input className="input mono" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} placeholder="/new-address" data-redirect-to />
            <Select<string>
              value={String(code)}
              onChange={(v) => setCode(Number(v))}
              label="Kind"
              options={[
                { value: "301", label: "Permanent", meta: "301" },
                { value: "302", label: "Temporary", meta: "302" },
                { value: "307", label: "Temporary", meta: "307" },
                { value: "308", label: "Permanent", meta: "308" },
              ]}
              display={`${code === 301 || code === 308 ? "Permanent" : "Temporary"} · ${code}`}
              data-redirect-code=""
            />
            <Button type="submit" kind="primary" disabled={busy || !from.trim() || !to.trim()} data-redirect-add="">
              Add
            </Button>
          </form>
        )}
        {err && <p className="field-error">{err}</p>}
        {list === null ? (
          <Loading />
        ) : list.length === 0 ? (
          <p className="muted set-empty">No redirects</p>
        ) : (
          <>
            {list.length > 8 && (
              <div className="filter-bar">
                <input className="input" type="search" placeholder="Find a path" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a path" />
              </div>
            )}
            <table className="htable" data-redirects>
              <thead>
                <tr>
                  <th scope="col">From</th>
                  <th scope="col">To</th>
                  <th scope="col" className="num-col">
                    Code
                  </th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id} data-redirect={r.fromPath}>
                    <td className="mono ellipsis">{r.fromPath}</td>
                    <td className="mono ellipsis">{r.toPath}</td>
                    <td className="num-col num">{r.statusCode}</td>
                    <td className="cell-end">{can && <Button size="sm" kind="quiet" icon="trash" title={`Remove ${r.fromPath}`} onClick={() => setRemoving(r)} data-redirect-remove={r.fromPath} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Section>
      {removing && (
        <Confirm
          title={`Remove the redirect from ${removing.fromPath}?`}
          action="Remove"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await sitesApi.removeRedirect(removing.id);
              reload();
            } catch (e) {
              if (!cancelled(e)) store.toast(errorText(e), "error");
            } finally {
              setRemoving(null);
            }
          }}
        />
      )}
    </>
  );
}

/** The kill switch: while paused, API keys and MCP may read but not write. */
function Agents() {
  const s = useStore();
  const site = s.site;
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  if (!site) return <Loading />;
  const paused = Boolean(site.agentWritesPaused);
  const flip = async () => {
    setBusy(true);
    try {
      const next = paused ? await sitesApi.resumeAgentWrites() : await sitesApi.pauseAgentWrites();
      store.site = next;
      store.sites = store.sites.map((x) => (x.slug === next.slug ? { ...x, ...next } : x));
      store.emit();
      store.toast(next.agentWritesPaused ? "Agent writes paused." : "Agent writes resumed.", "success");
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };
  return (
    <>
      <Section title="Agent writes" id="agents">
        <div className={cx("kill-switch", paused ? "paused" : "running")} data-agents={paused ? "paused" : "running"}>
          <span className="kill-icon">
            <Icon name={paused ? "pause" : "bolt"} size={18} />
          </span>
          <div className="kill-text">
            <strong>{paused ? "Paused" : "Allowed"}</strong>
            <span className="muted">{paused ? "Agents and API keys can read, not write." : "Agents and API keys write within their scopes."}</span>
          </div>
          {paused ? (
            <Button kind="primary" icon="play" disabled={busy} onClick={() => void flip()} data-agents-resume="">
              {busy ? "Resuming…" : "Resume"}
            </Button>
          ) : (
            <Button kind="danger" icon="pause" disabled={busy} onClick={() => setConfirm(true)} data-agents-pause="">
              Pause all
            </Button>
          )}
        </div>
      </Section>
      {confirm && (
        <Confirm title="Pause every agent write?" action="Pause" onClose={() => setConfirm(false)} onConfirm={flip}>
          Drafts in flight are refused until you resume.
        </Confirm>
      )}
    </>
  );
}

function Portability({ site }: { site: string }) {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const canImport = s.allows("site.import");
  const download = async () => {
    setBusy(true);
    try {
      await exportSite(site);
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Section
        title="Export & import"
        id="export"
        actions={
          <Button size="sm" kind="outline" icon="download" disabled={busy} onClick={() => void download()} data-export="">
            {busy ? "Preparing…" : "Export .ndjson"}
          </Button>
        }
      >
        {canImport && <ImportDrop onFile={setFile} className="import-zone" />}
      </Section>
      {file && <ImportDialog site={site} siteName={s.site?.name} file={file} onClose={() => setFile(null)} />}
    </>
  );
}

/** One of the site's settings tabs; each section in it shows only when the account may use it. */
export function SiteSettingsSection({ id }: { id: string }) {
  const s = useStore();
  const localCore = isLocalCore();
  const [newKey, setNewKey] = useState<"delivery" | "agent" | null>(null);
  const sec = siteSettingsFor(s.user, localCore).find((x) => x.id === id) ?? SITE_SETTINGS.find((x) => x.id === id) ?? AI_SETTINGS.find((x) => x.id === id);
  if (!sec) return null;
  if (!s.ready)
    return s.loadError ? (
      <Empty icon="warning" title="The site could not be opened">
        {s.loadError}
      </Empty>
    ) : (
      <Loading />
    );
  const allowed = [...siteSettingsFor(s.user, localCore), ...aiSettingsFor(s.user)].some((x) => x.id === sec.id);
  return (
    <div className="set-page" data-site-settings={sec.id}>
      <header className="set-page-head">
        <h2>{sec.label}</h2>
      </header>
      {!allowed ? (
        <Empty icon="lock" title="Not for your role" />
      ) : (
        // Keyed by site: a switch of site starts each form afresh.
        <div className="set-body" key={s.slug ?? ""}>
          {sec.id === "site" && <General />}
          {sec.id === "domains" && <DomainsSettings />}
          {sec.id === "env" && <EnvVarsSettings />}
          {sec.id === "visibility" && <VisibilitySettings />}
          {sec.id === "redirects" && (
            <>
              {s.allows("redirects.change") && <Redirects />}
              {!localCore && s.allows("webhooks.read") && <WebhookSettings />}
              {s.allows("site.portable") && s.slug && <Portability site={s.slug} />}
            </>
          )}
          {sec.id === "connect" && (
            <>
              <McpConnect onNewKey={s.allows("apiKeys.change") ? () => setNewKey("agent") : undefined} />
              {s.allows("apiKeys.change") && <ApiKeySettings create={newKey} onCreating={setNewKey} />}
              {s.allows("site.pauseAgents") && <Agents />}
            </>
          )}
        </div>
      )}
    </div>
  );
}
