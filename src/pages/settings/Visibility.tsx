/**
 * Site settings → Search & AI: everything Core's visibility settings hold (core
 * domain/visibility.go). Search engines (indexing, titles, the sharing
 * image), the sitemap (default change frequency and priority), robots.txt (the sitemap line,
 * kept-out paths, custom rules), the RSS feed, the site's identity for structured data (type, name,
 * logo, profiles), AI files (llms.txt, llms-full.txt and how many entries it holds, the summary,
 * extra Markdown, AI crawlers and per-bot rules), then per model: which files list it, its change
 * frequency, priority and the fields its summary and body come from. A live preview of each file as
 * Core would serve it now; the viewer is shared (ArtifactPreview) with the chat's Visibility tab.
 */
import { useEffect, useId, useState } from "react";
import { mediaSrc, sites as sitesApi, siteApi } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import { useUnsaved } from "../../lib/unsaved";
import { markCloudRebuildNeeded, refreshPreview } from "../../lib/workspace";
import type { Visibility, VisibilityArtifact, VisibilityPreview, VisibilityView } from "../../lib/types";
import { MediaLibrary } from "../../panels/MediaPanels";
import { CodeViewer } from "../../ui/CodeViewer";
import { Button, FieldShell, HelpTip, Modal, Switch, TextInput, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { TagInput } from "../../ui/TagInput";
import { Loading, Section, cancelled, errorText, useLoad } from "./kit";

export const ARTIFACTS: VisibilityArtifact[] = ["robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt", "rss.xml"];

/** The four files Core serves for a site, one at a time, as plain text with Copy. */
export function ArtifactPreview({ site, version = 0, initial = "robots.txt", maxHeight = 320 }: { site: string; version?: number; initial?: VisibilityArtifact; maxHeight?: number }) {
  const [artifact, setArtifact] = useState<VisibilityArtifact>(initial);
  const [preview, setPreview] = useState<VisibilityPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setPreview(null);
    setError(null);
    siteApi(site)
      .site.visibilityPreview(artifact)
      .then(
        (p) => live && setPreview(p),
        (err: unknown) => live && setError(errorText(err)),
      );
    return () => {
      live = false;
    };
  }, [site, artifact, version]);
  const tabs = (
    <div className="code-tabs" role="tablist" aria-label="File">
      {ARTIFACTS.map((a) => (
        <button key={a} type="button" role="tab" aria-selected={a === artifact} className={cx("code-tab", "mono", a === artifact && "on")} onClick={() => setArtifact(a)} data-artifact={a}>
          {a}
        </button>
      ))}
    </div>
  );
  return (
    <div className="artifact-preview" data-artifact-preview={artifact} data-artifact-state={error ? "error" : preview ? (preview.enabled ? "on" : "off") : "loading"}>
      <CodeViewer label={artifact} toolbar={tabs} text={error ? "" : preview ? (preview.enabled ? preview.content : "") : null} empty={error ?? "Turned off"} maxHeight={maxHeight} />
    </div>
  );
}

const CHANGE_FREQ = ["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"] as const;
const FREQ_OPTIONS = CHANGE_FREQ.map((f) => ({ value: f as string, label: f[0]!.toUpperCase() + f.slice(1) }));
const BOT_NAME = /^\S+$/;

/** robots.txt rules per AI crawler: a user-agent and Allow or Disallow, one row each. */
function BotRules({ value, onChange, disabled }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void; disabled?: boolean }) {
  const [bot, setBot] = useState("");
  // A name typed but not added yet is lost with the page too.
  useUnsaved(Boolean(bot.trim()));
  const rows = Object.entries(value);
  const add = () => {
    const name = bot.trim();
    if (!BOT_NAME.test(name)) return;
    onChange({ ...value, [name]: "disallow" });
    setBot("");
  };
  return (
    <div className="bot-rules wide" data-bot-rules={rows.length}>
      {rows.map(([name, rule]) => (
        <div key={name} className="bot-rule">
          <span className="mono">{name}</span>
          <Select<string>
            look="inline"
            value={rule}
            label={`${name}: allow or block`}
            disabled={disabled}
            options={[
              { value: "allow", label: "Allow" },
              { value: "disallow", label: "Block" },
            ]}
            onChange={(v) => onChange({ ...value, [name]: v })}
            data-bot-rule={name}
          />
          <button
            type="button"
            className="copy-btn"
            aria-label={`Remove ${name}`}
            data-tip="Remove"
            disabled={disabled}
            onClick={() => {
              const next = { ...value };
              delete next[name];
              onChange(next);
            }}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
      <div className="bot-rule add">
        <input
          className="input mono"
          value={bot}
          placeholder="GPTBot"
          aria-label="A crawler's name"
          disabled={disabled}
          onChange={(e) => setBot(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          data-bot-name=""
        />
        <Button kind="outline" icon="plus" disabled={disabled || !BOT_NAME.test(bot.trim())} onClick={add} data-bot-add="">
          Add rule
        </Button>
      </div>
    </div>
  );
}

/** One model's own sitemap values and the fields the AI files read; saved with the rest of the tab. */
function ModelDialog({ name, slug, value, priority, fields, disabled, onChange, onClose }: { name: string; slug: string; value: Visibility["models"][string]; priority: number; fields: { key: string; label: string }[]; disabled: boolean; onChange: (p: Partial<Visibility["models"][string]>) => void; onClose: () => void }) {
  const uid = useId();
  const from = [{ value: "", label: "Automatic" }, "-" as const, ...fields.map((f) => ({ value: f.key, label: f.label }))];
  return (
    <Modal
      title={name}
      onClose={onClose}
      width={440}
      footer={
        <Button kind="outline" onClick={onClose} data-model-done="">
          Done
        </Button>
      }
    >
      <fieldset className="fset set-form" disabled={disabled} data-model-detail={slug}>
        <FieldShell label="Pages change" htmlFor={`${uid}-freq`}>
          <Select<string> id={`${uid}-freq`} value={value.changeFreq ?? ""} options={[{ value: "", label: "Same as the site" }, "-", ...FREQ_OPTIONS]} onChange={(v) => onChange({ changeFreq: v || undefined })} data-model-freq={slug} />
        </FieldShell>
        <FieldShell label="Priority" htmlFor={`${uid}-priority`} help="0 to 1. Leave empty to use the site's.">
          <input id={`${uid}-priority`} className="input input-number num" type="number" min={0} max={1} step={0.1} placeholder={String(priority)} value={value.priority ?? ""} onChange={(e) => onChange({ priority: e.target.value === "" ? undefined : Math.min(1, Math.max(0, Number(e.target.value))) })} />
        </FieldShell>
        <FieldShell label="Summary comes from" htmlFor={`${uid}-summary`}>
          <Select<string> id={`${uid}-summary`} value={value.summaryField ?? ""} options={from} onChange={(v) => onChange({ summaryField: v || undefined })} data-model-summary={slug} />
        </FieldShell>
        <FieldShell label="Full text comes from" htmlFor={`${uid}-body`}>
          <Select<string> id={`${uid}-body`} value={value.bodyField ?? ""} options={from} onChange={(v) => onChange({ bodyField: v || undefined })} data-model-body={slug} />
        </FieldShell>
      </fieldset>
    </Modal>
  );
}

export function VisibilitySettings() {
  const s = useStore();
  const { value: view, error, set: setView } = useLoad<VisibilityView>(() => sitesApi.visibility(), [s.slug]);
  const [draft, setDraft] = useState<Visibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<null | "og" | "logo">(null);
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const uid = useId();
  const idOf = (name: string) => `${uid}-${name}`;
  useEffect(() => {
    if (view) setDraft(structuredClone(view.visibility));
  }, [view]);
  const dirty = Boolean(view && draft && JSON.stringify(draft) !== JSON.stringify(view.visibility));
  useUnsaved(dirty);
  if (error) return <p className="field-error">{error}</p>;
  if (!view || !draft || !s.slug) return <Loading />;
  const can = s.allows("site.updateVisibility");
  const seo = draft.seo;
  const aeo = draft.aeo;
  const set = (fn: (v: Visibility) => void) => {
    const next = structuredClone(draft);
    fn(next);
    setDraft(next);
  };
  const save = async () => {
    setBusy(true);
    setIssues({});
    try {
      const next = await sitesApi.updateVisibility({ seo: draft.seo, aeo: draft.aeo, models: draft.models });
      setView(next);
      setVersion((v) => v + 1);
      markCloudRebuildNeeded();
      void refreshPreview({ content: true });
      store.toast("Saved.", "success");
    } catch (err) {
      if (cancelled(err)) return;
      const e = err as { issues?: { field?: string; message: string }[] };
      if (e.issues?.length) {
        setIssues(Object.fromEntries(e.issues.map((i) => [i.field ?? "form", i.message])));
        store.toast(e.issues[0]!.message, "error");
      } else store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const toggle = (label: string, help: string, value: boolean, onChange: (v: boolean) => void, off = false) => (
    <div className="field field-switch">
      <div className="field-head">
        <span className="field-label">{label}</span>
        <HelpTip label={`About ${label}`}>{help}</HelpTip>
        <Switch checked={value} onChange={onChange} label={label} disabled={off} />
      </div>
    </div>
  );
  const og = seo.defaultOgImageAssetId;
  const logo = aeo.entity?.logoAssetId ?? "";
  const ai = aeo.enabled;
  const fieldsOf = (slug: string) => (s.postType(slug)?.fields ?? []).filter((f) => ["text", "textarea", "rich_text", "rich_html", "markdown", "string"].includes(f.type));
  const patchModel = (slug: string, p: Partial<Visibility["models"][string]>) => set((d) => void (d.models[slug] = { ...(d.models[slug] ?? {}), ...p }));
  const model = view.models.find((m) => m.slug === open);
  return (
    <>
      <Section title="Search engines" id="seo">
        <fieldset className="fset fields" disabled={!can}>
          {toggle("Let search engines index the site", "Turned off, search engines are asked not to list any page.", seo.allowIndexing, (v) => set((d) => void (d.seo.allowIndexing = v)))}
          <FieldShell label="Title template" htmlFor={idOf("title")} help="How page titles read in search results; %s is the page's own title.">
            <TextInput id={idOf("title")} value={seo.titleTemplate} onChange={(v) => set((d) => void (d.seo.titleTemplate = v ?? ""))} placeholder="%s · Site name" />
          </FieldShell>
          <FieldShell label="Default description" htmlFor={idOf("description")} help="Used where a page has no description of its own.">
            <textarea id={idOf("description")} className="input textarea" rows={2} maxLength={300} value={seo.defaultDescription} onChange={(e) => set((d) => void (d.seo.defaultDescription = e.target.value))} />
          </FieldShell>
          <FieldShell label="Default sharing image" help="Shown when a link to the site is shared, unless a page has its own.">
            <div className="og-pick">
              {og ? <img src={mediaSrc(og)} alt="" /> : <span className="muted small">None</span>}
              <Button kind="outline" onClick={() => setPicker("og")}>
                {og ? "Change" : "Choose"}
              </Button>
              {og && (
                <Button kind="outline" onClick={() => set((d) => void (d.seo.defaultOgImageAssetId = ""))}>
                  Remove
                </Button>
              )}
            </div>
          </FieldShell>
          <FieldShell label="X (Twitter) handle" htmlFor={idOf("handle")}>
            <TextInput id={idOf("handle")} value={seo.twitterHandle} onChange={(v) => set((d) => void (d.seo.twitterHandle = v ?? ""))} placeholder="@name" />
          </FieldShell>
        </fieldset>
      </Section>
      <Section title="Sitemap" id="sitemap">
        <fieldset className="fset fields" disabled={!can}>
          {toggle("sitemap.xml", "Lists every published page for search engines.", seo.sitemap.enabled, (v) => set((d) => void (d.seo.sitemap.enabled = v)))}
          <FieldShell label="Pages change" htmlFor={idOf("freq")} help="How often pages usually change, unless a model says otherwise.">
            <Select<string> id={idOf("freq")} look="inline" value={seo.sitemap.defaultChangeFreq || "weekly"} disabled={!seo.sitemap.enabled} options={FREQ_OPTIONS} onChange={(v) => set((d) => void (d.seo.sitemap.defaultChangeFreq = v))} data-sitemap-freq="" />
          </FieldShell>
          <FieldShell label="Priority" htmlFor={idOf("priority")} help="0 to 1: how important pages are against each other, unless a model says otherwise." error={issues["seo.sitemap.defaultPriority"]}>
            <input id={idOf("priority")} className="input input-number num" type="number" min={0} max={1} step={0.1} value={seo.sitemap.defaultPriority} disabled={!seo.sitemap.enabled} onChange={(e) => set((d) => void (d.seo.sitemap.defaultPriority = Math.min(1, Math.max(0, Number(e.target.value) || 0))))} data-sitemap-priority="" />
          </FieldShell>
        </fieldset>
      </Section>
      <Section title="robots.txt" id="robots">
        <fieldset className="fset fields" disabled={!can}>
          {toggle("Point to the sitemap", "Tells search engines where to find sitemap.xml.", seo.robots.includeSitemapDirective, (v) => set((d) => void (d.seo.robots.includeSitemapDirective = v)))}
          <FieldShell label="Paths kept out of search" help="Search engines are asked to skip these, for example /drafts/.">
            <TagInput value={seo.robots.disallowPaths ?? []} onChange={(v) => set((d) => void (d.seo.robots.disallowPaths = v))} label="Add a path" />
          </FieldShell>
          <FieldShell label="Custom rules" htmlFor={idOf("robots")} help="Added to robots.txt as written, at most 8 KB." error={issues["seo.robots.customRules"]}>
            <textarea id={idOf("robots")} className="input textarea mono" rows={3} maxLength={8192} placeholder={"User-agent: *\nCrawl-delay: 2"} value={seo.robots.customRules ?? ""} onChange={(e) => set((d) => void (d.seo.robots.customRules = e.target.value))} data-robots-rules="" />
          </FieldShell>
        </fieldset>
      </Section>
      <Section title="RSS feed" id="rss">
        <fieldset className="fset fields" disabled={!can}>
          {toggle("rss.xml", "A feed readers can subscribe to.", seo.rss.enabled, (v) => set((d) => void (d.seo.rss.enabled = v)))}
          {seo.rss.enabled && (
            <>
              <FieldShell label="Feed title" htmlFor={idOf("feed")}>
                <TextInput id={idOf("feed")} value={seo.rss.title} onChange={(v) => set((d) => void (d.seo.rss.title = v ?? ""))} placeholder={view.siteName} />
              </FieldShell>
              <FieldShell label="Feed description" htmlFor={idOf("feed-desc")}>
                <TextInput id={idOf("feed-desc")} value={seo.rss.description} onChange={(v) => set((d) => void (d.seo.rss.description = v ?? ""))} data-rss-description="" />
              </FieldShell>
              <FieldShell label="Items in the feed" htmlFor={idOf("items")} error={issues["seo.rss.maxItems"]}>
                <input id={idOf("items")} className="input input-number num" type="number" min={1} max={100} value={seo.rss.maxItems || ""} onChange={(e) => set((d) => void (d.seo.rss.maxItems = Math.min(100, Number(e.target.value) || 0)))} />
              </FieldShell>
            </>
          )}
        </fieldset>
      </Section>
      <Section title="Identity" id="identity">
        <fieldset className="fset fields" disabled={!can}>
          <FieldShell label="The site is" htmlFor={idOf("entity")} help="Tells search engines and AI assistants who the site belongs to.">
            <Select<string>
              id={idOf("entity")}
              look="inline"
              value={aeo.entity?.type || "Organization"}
              options={[
                { value: "Organization", label: "An organization" },
                { value: "Person", label: "A person" },
              ]}
              onChange={(v) => set((d) => void (d.aeo.entity = { ...d.aeo.entity, type: v }))}
              data-entity-type=""
            />
          </FieldShell>
          <FieldShell label="Name" htmlFor={idOf("entity-name")}>
            <TextInput id={idOf("entity-name")} value={aeo.entity?.name ?? ""} onChange={(v) => set((d) => void (d.aeo.entity = { ...d.aeo.entity, name: v ?? "" }))} placeholder={view.siteName} />
          </FieldShell>
          <FieldShell label={aeo.entity?.type === "Person" ? "Photo" : "Logo"} error={issues["aeo.entity.logoAssetId"]}>
            <div className="og-pick">
              {logo ? <img src={mediaSrc(logo)} alt="" className="logo" /> : <span className="muted small">None</span>}
              <Button kind="outline" onClick={() => setPicker("logo")} data-entity-logo="">
                {logo ? "Change" : "Choose"}
              </Button>
              {logo && (
                <Button kind="outline" onClick={() => set((d) => void (d.aeo.entity = { ...d.aeo.entity, logoAssetId: "" }))}>
                  Remove
                </Button>
              )}
            </div>
          </FieldShell>
          <FieldShell label="Profiles elsewhere" help="Full addresses of the same organization or person on other sites, for example a LinkedIn page." error={Object.entries(issues).find(([k]) => k.startsWith("aeo.entity.sameAs"))?.[1]}>
            <TagInput value={aeo.entity?.sameAs ?? []} onChange={(v) => set((d) => void (d.aeo.entity = { ...d.aeo.entity, sameAs: v }))} max={20} label="Add an address" />
          </FieldShell>
        </fieldset>
      </Section>
      <Section title="AI assistants" id="aeo">
        <fieldset className="fset fields" disabled={!can}>
          {toggle("AI files", "The two files below, which help AI assistants read the site.", ai, (v) => set((d) => void (d.aeo.enabled = v)))}
          {toggle("llms.txt", "A plain summary of the site for AI assistants.", aeo.llmsTxtEnabled, (v) => set((d) => void (d.aeo.llmsTxtEnabled = v)), !ai)}
          {toggle("llms-full.txt", "The full text of published entries, for AI assistants.", aeo.llmsFullEnabled, (v) => set((d) => void (d.aeo.llmsFullEnabled = v)), !ai)}
          {aeo.llmsFullEnabled && (
            <FieldShell label="Entries in llms-full.txt" htmlFor={idOf("full")} help="The newest entries, 1 to 200." error={issues["aeo.maxFullEntries"]}>
              <input id={idOf("full")} className="input input-number num" type="number" min={1} max={200} value={aeo.maxFullEntries || ""} disabled={!ai} onChange={(e) => set((d) => void (d.aeo.maxFullEntries = Math.min(200, Number(e.target.value) || 0)))} data-llms-full-max="" />
            </FieldShell>
          )}
          <FieldShell label="Summary" htmlFor={idOf("summary")} help="One paragraph that says what the site is.">
            <textarea id={idOf("summary")} className="input textarea" rows={3} maxLength={1000} value={aeo.summary} onChange={(e) => set((d) => void (d.aeo.summary = e.target.value))} />
          </FieldShell>
          <FieldShell label="More for llms.txt" htmlFor={idOf("md")} help="Markdown added to llms.txt as written: notes, links, how to cite the site." error={issues["aeo.customMarkdown"]}>
            <textarea id={idOf("md")} className="input textarea mono" rows={4} maxLength={32768} placeholder="## Notes" value={aeo.customMarkdown ?? ""} onChange={(e) => set((d) => void (d.aeo.customMarkdown = e.target.value))} data-llms-markdown="" />
          </FieldShell>
          <FieldShell label="AI crawlers" htmlFor={idOf("crawlers")}>
            <Select<string>
              id={idOf("crawlers")}
              look="inline"
              value={aeo.crawlerPolicy}
              options={[
                { value: "allow_all", label: "Allow all" },
                { value: "search_only", label: "Search assistants only" },
                { value: "block_all", label: "Block all" },
                "-",
                { value: "custom", label: "Rules per crawler" },
              ]}
              onChange={(v) => set((d) => void (d.aeo.crawlerPolicy = v))}
              data-crawler-policy=""
            />
          </FieldShell>
          {aeo.crawlerPolicy === "custom" && (
            <FieldShell label="Rules per crawler" help="Allow or block each AI crawler by name, for example GPTBot.">
              <BotRules value={aeo.customBotRules ?? {}} onChange={(v) => set((d) => void (d.aeo.customBotRules = v))} disabled={!can} />
            </FieldShell>
          )}
        </fieldset>
      </Section>
      {view.models.length > 0 && (
        <Section title="Per model" id="models">
          <fieldset className="fset" disabled={!can}>
            <table className="htable vis-table">
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col">Sitemap</th>
                  <th scope="col">RSS</th>
                  <th scope="col">llms.txt</th>
                  <th scope="col">llms-full</th>
                  <th scope="col">
                    <span className="sr-only">More</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {view.models.map((m) => {
                  const o = draft.models[m.slug] ?? {};
                  const eff = m.effective ?? {};
                  const patch = (p: Partial<Visibility["models"][string]>) => patchModel(m.slug, p);
                  const cell = (k: "includeInSitemap" | "includeInRss" | "includeInLlmsTxt" | "includeInLlmsFull", name: string) => (
                    <td>
                      <input type="checkbox" aria-label={`${m.pluralName ?? m.slug} in ${name}`} checked={o[k] ?? eff[k] ?? false} onChange={(e) => patch({ [k]: e.target.checked })} />
                    </td>
                  );
                  return (
                    <tr key={m.slug}>
                      <th scope="row">{m.pluralName ?? m.slug}</th>
                      {cell("includeInSitemap", "the sitemap")}
                      {cell("includeInRss", "the feed")}
                      {cell("includeInLlmsTxt", "llms.txt")}
                      {cell("includeInLlmsFull", "llms-full.txt")}
                      <td className="cell-end">
                        <Button size="sm" kind="quiet" icon="settings" title={`Settings for ${m.pluralName ?? m.slug}`} aria-haspopup="dialog" onClick={() => setOpen(m.slug)} data-model-more={m.slug} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </fieldset>
        </Section>
      )}
      {can && dirty && (
        <div className="set-savebar" data-visibility-save>
          <Button kind="ghost" disabled={busy} onClick={() => {
              setDraft(structuredClone(view.visibility));
              setIssues({});
            }}>
            Discard
          </Button>
          <Button kind="primary" disabled={busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      )}
      <Section title="Preview" id="preview">
        <ArtifactPreview site={s.slug} version={version} />
      </Section>
      {model && <ModelDialog name={model.pluralName ?? model.slug} slug={model.slug} value={draft.models[model.slug] ?? {}} priority={seo.sitemap.defaultPriority} fields={fieldsOf(model.slug)} disabled={!can} onChange={(p) => patchModel(model.slug, p)} onClose={() => setOpen(null)} />}
      {picker && (
        <MediaLibrary
          kind="image"
          onClose={() => setPicker(null)}
          onPick={(a) => {
            if (picker === "og") set((d) => void (d.seo.defaultOgImageAssetId = a.id));
            else set((d) => void (d.aeo.entity = { ...d.aeo.entity, logoAssetId: a.id }));
            setPicker(null);
          }}
        />
      )}
    </>
  );
}
