/**
 * The composer, the same on a new chat and in a conversation: one raised card (radius 12, a 1px
 * edge). A row of chips above the text appears only when something is attached (a file, an entry,
 * or a part of the page picked with "Point to ask"), each chip dismissible. The text grows from 28
 * to 200px. Its toolbar has Attach (+) on the left and Send (↵, the site's accent) or Stop on the
 * right. Under the card, a quiet line: the site on the left, the model and its thinking level on the
 * right (or "Connect AI key"). Images dropped or pasted onto it are uploaded to Media and attached.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";
import { desktop, isDesktop } from "../../desktop/desktop";
import { mediaSrc } from "../../lib/api";
import { setSiteEnvVar } from "../../lib/siteEnv";
import { isCommandMod } from "../../lib/shortcuts";
import { store, useStore } from "../../lib/store";
import { Button, Popover, SearchBox, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { activeConfig, agentLabel, canTurnThinkingOff, claudeCaps, configuredProviders, isAgentId, keysVersion, levelToSend, modelLabel, providerConfig, providerInfo, readSettings, retireDemo, setActiveModel, setThinkingLevel, subscribeKeys, thinkingLevelLabel, thinkingLevelsForModel, writeSettings } from "../keys";
import type { Attachment, ModelOption, PermissionMode, ProviderConfig, ProviderId, ThinkingLevel } from "../types";
import { agentsAvailable, useAgents } from "../agents";
import { useProviderModels } from "../models";
import { downscaleImageFile } from "../providers/images";
import { detectPastedSecrets, replaceSecretWithPlaceholder, type DetectedSecret } from "../secretDetect";
import { ImageAnnotatorModal } from "./ImageAnnotatorModal";
import { scaled } from "../../ui/scale";

/** The AI provider and model in use, live. */
export function useActiveConfig() {
  useSyncExternalStore(subscribeKeys, keysVersion);
  return activeConfig();
}

type Anchor = { x: number; y: number; w: number; h: number };
function anchorOf(el: HTMLElement): Anchor {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

const Loading = () => (
  <div className="loading" role="status" aria-label="Loading">
    <span className="spinner" />
  </div>
);

// The model ------------------------------------------------------------------------------------------

/** Where a model comes from: a provider with its key, or one local AI account (an agent). */
interface Source {
  key: string;
  provider: ProviderId;
  agentId?: string;
  label: string;
}

/** Short names for the top provider tabs. */
const SOURCE_LABELS: Partial<Record<ProviderId, string>> = { gemini: "Gemini", custom: "Custom", demo: "Demo" };
const sourceOf = (provider: ProviderId, agentId?: string): Source =>
  provider === "agent" ? { key: `agent:${agentId ?? ""}`, provider, agentId, label: agentLabel(agentId ?? "") } : { key: provider, provider, label: SOURCE_LABELS[provider] ?? providerInfo(provider).label };

/**
 * Where the chat passes a thinking level on: the Anthropic, OpenAI, Gemini and OpenRouter adapters
 * (providers/), and Claude Code, Codex, Antigravity and OpenCode (the desktop app's agents.rs passes
 * `--effort` and the like). Elsewhere (a custom server, DeepSeek, the other local accounts) a level
 * would change nothing, so none shows.
 */
const LEVEL_AGENTS = ["claude", "codex", "antigravity", "opencode"];
const takesLevel = (provider: ProviderId, agentId?: string) => (provider === "agent" ? LEVEL_AGENTS.includes(agentId ?? "") : ["anthropic", "openai", "gemini", "openrouter"].includes(provider));

/** The levels to choose from for `model`, Off first where it is real. */
function levelChoices(provider: ProviderId, agentId: string | undefined, model: string, option?: ModelOption): ThinkingLevel[] {
  if (!takesLevel(provider, agentId)) return [];
  const levels = thinkingLevelsForModel(provider, model, option).filter((l) => l !== "off");
  if (!levels.length) return [];
  // Off, where it really is off. Elsewhere the provider's own default applies, so there is none to offer.
  return canTurnThinkingOff(provider, model) ? ["off", ...levels] : levels;
}

/** The level in effect: the one sent for this model, else what the provider does with none. */
function levelInEffect(cfg: ProviderConfig, option?: ModelOption): ThinkingLevel | undefined {
  if (cfg.provider === "agent") return cfg.thinkingLevel ?? option?.defaultThinkingLevel;
  const sent = levelToSend(cfg);
  if (sent) return sent;
  return cfg.provider === "anthropic" && !claudeCaps(cfg.model).thinksByDefault ? "off" : option?.defaultThinkingLevel;
}

/** The pill's name: the model's own name, or the account's while it uses its own default model. */
function modelName(cfg: ProviderConfig, option?: ModelOption): string {
  if (cfg.provider === "agent" && (!cfg.model || isAgentId(cfg.model))) return agentLabel(cfg.agentId ?? cfg.model);
  return option?.name || modelLabel(cfg.model);
}

/** "Claude Sonnet 5.5" → "Sonnet 5.5": the Thinking column's note of the model it sets. */
const shortName = (name: string) => name.replace(/^(?:Claude|Gemini)\s+(?=\S)/i, "");

/** A maker's name for a group of models: "meta-llama" → "Meta Llama", with the usual spellings. */
const MAKERS: Record<string, string> = { openai: "OpenAI", "x-ai": "xAI", xai: "xAI", deepseek: "DeepSeek", mistralai: "Mistral", "meta-llama": "Meta Llama", "github-copilot": "GitHub Copilot", opencode: "OpenCode", moonshotai: "Moonshot AI", "z-ai": "Z.ai", openrouter: "OpenRouter" };
const groupLabel = (g: string) => MAKERS[g.toLowerCase()] ?? (/^[a-z0-9-]+$/.test(g) ? g.split("-").map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ") : g);

const contextLabel = (n?: number) => (!n ? "" : n >= 1_000_000 ? `${Number((n / 1_000_000).toFixed(1))}M` : `${Math.round(n / 1000)}K`);

/**
 * Every connected AI: the local accounts signed in on this computer first, then the keys. The
 * keyless demo only in a Studio set up for trying out (STUDIO_DEMO=on).
 */
function useSources(cfg: ProviderConfig): Source[] {
  const st = useAgents();
  const ready = configuredProviders();
  const saved = readSettings().providers.agent?.agentModels ?? {};
  const agents = st.chat ? st.agents.filter((a) => a.installed && (a.auth === "signed-in" || a.id === cfg.agentId || Boolean(saved[a.id]))).map((a) => a.id) : [];
  if (cfg.provider === "agent" && cfg.agentId && !agents.includes(cfg.agentId)) agents.unshift(cfg.agentId);
  return [...agents.map((id) => sourceOf("agent", id)), ...ready.filter((id) => id !== "agent" && (id !== "demo" || store.config.demo)).map((id) => sourceOf(id))];
}

/**
 * The model in use, as one quiet pill under the composer: the model's own name, then its thinking
 * level when it has levels and thinking is on ("Claude Sonnet 5.5 · High"). It opens the model
 * picker; "Connect AI" when no AI is connected.
 */
export function ModelSelect({ onConnect }: { onConnect: () => void }) {
  const cfg = useActiveConfig();
  const { models } = useProviderModels(cfg);
  const [at, setAt] = useState<Anchor | null>(null);
  const pill = useRef<HTMLButtonElement>(null);
  // The demo, still in use outside STUDIO_DEMO=on (App turns it off when Studio starts; a setting
  // synced later could bring it back): turned off, never shown.
  const stray = cfg?.provider === "demo" && !store.config.demo;
  useEffect(() => {
    if (stray) retireDemo();
  }, [stray]);
  // The window resized while the picker is open: it follows the pill and fits the new width,
  // measured a frame later, once the layout has moved (a narrow window's layout swaps for the wide one).
  const open = Boolean(at);
  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const follow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => pill.current?.isConnected && setAt(anchorOf(pill.current)));
    };
    window.addEventListener("resize", follow);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", follow);
    };
  }, [open]);
  if (!cfg || stray)
    return (
      <button type="button" className="ghost-pill" onClick={onConnect} data-connect-ai="">
        <Icon name={agentsAvailable() ? "plug" : "key"} size={14} />
        <span>{agentsAvailable() ? "Connect AI" : "Connect AI key"}</span>
      </button>
    );
  const option = models.find((m) => m.id === cfg.model);
  const name = modelName(cfg, option);
  const from = cfg.provider === "agent" ? agentLabel(cfg.agentId ?? "") : providerInfo(cfg.provider).label;
  const choices = levelChoices(cfg.provider, cfg.agentId, cfg.model, option);
  const level = choices.length ? levelInEffect(cfg, option) : undefined;
  // Off (or no level chosen where the provider has its own default) leaves the name alone.
  const shown = level && level !== "off" ? thinkingLevelLabel(level) : "";
  const tip = [from, name === from ? "" : cfg.model, choices.length ? `Thinking: ${thinkingLevelLabel(level)}` : ""].filter(Boolean).join(" · ");
  return (
    <>
      <button
        ref={pill}
        type="button"
        className="ghost-pill model-pill"
        onClick={(e) => setAt(at ? null : anchorOf(e.currentTarget))}
        aria-haspopup="dialog"
        aria-expanded={Boolean(at)}
        aria-label={`Model: ${name}${shown ? `, thinking ${shown}` : ""}`}
        data-model-pill={cfg.provider}
        data-thinking-level={choices.length ? (level ?? "default") : undefined}
        data-tip={tip}
      >
        <span className="model-pill-name">{name}</span>
        {shown && <span className="model-pill-level">· {shown}</span>}
        <Icon name="chevron-down" size={12} />
      </button>
      {at && <ModelPicker cfg={cfg} option={option} anchor={at} within={pill} onClose={() => setAt(null)} />}
    </>
  );
}

/** The picker's columns as drawn (chat.css): the models, and the thinking levels beside them. */
const MODELS_W = 296;
const THINKING_W = 150;

/**
 * The model picker. Across the top, text-only tabs for each connected AI (when there are two or
 * more; the one in use has a green dot); below, the chosen AI's models, and at the right, the
 * thinking levels of the model in use when it has them. A narrow window puts the levels in a row
 * under the models.
 */
function ModelPicker({ cfg, option, anchor, within, onClose }: { cfg: ProviderConfig; option?: ModelOption; anchor: Anchor; within: RefObject<HTMLElement | null>; onClose: () => void }) {
  const sources = useSources(cfg);
  const current = sourceOf(cfg.provider, cfg.agentId).key;
  const [tab, setTab] = useState(current);
  const source = sources.find((x) => x.key === tab) ?? sources.find((x) => x.key === current) ?? sourceOf(cfg.provider, cfg.agentId);
  const choices = levelChoices(cfg.provider, cfg.agentId, cfg.model, option);
  const hasTabs = sources.length > 1;
  const thinking = choices.length > 0;
  const room = window.innerWidth - 16;
  const base = MODELS_W + 2;
  const stacked = thinking && base + THINKING_W > room;
  const width = Math.min(base + (thinking && !stacked ? THINKING_W : 0), room);
  // No taller than the room above the pill (less the top tabs, header and a row of levels): the
  // model list gives way and scrolls rather than covering the pill.
  const list = Math.max(140, Math.min(320, anchor.y - 72 - (hasTabs ? 42 : 0) - (stacked ? 48 : 0)));
  return (
    <Popover anchor={anchor} onClose={onClose} within={within} className="picker model-picker" width={width} placement="top-end" label="Model">
      <div className={cx("mp", hasTabs && "has-tabs", thinking && !stacked && "has-thinking")} style={{ "--mp-list": `${list}px` } as CSSProperties} data-model-picker="">
        {hasTabs && (
          <div className="mp-tabs" role="tablist" aria-orientation="horizontal" aria-label="AI">
            {sources.map((x, i) => (
              <Fragment key={x.key}>
                {i > 0 && sources[i - 1]!.provider === "agent" && x.provider !== "agent" && <span className="mp-tab-sep" aria-hidden="true" />}
                <button
                  type="button"
                  role="tab"
                  aria-selected={x.key === source.key}
                  className={cx("mp-tab", x.key === source.key && "on")}
                  onClick={() => setTab(x.key)}
                  data-model-source={x.key}
                >
                  {x.key === current && <span className="ai-dot on" aria-hidden="true" />}
                  <span>{x.label}</span>
                </button>
              </Fragment>
            ))}
          </div>
        )}
        <SourceModels key={source.key} source={source} cfg={cfg} onPicked={(stay) => stay || onClose()} />
        {thinking && <ThinkingLevels cfg={cfg} option={option} choices={choices} idle={source.key !== current} row={stacked} onPicked={onClose} />}
      </div>
    </Popover>
  );
}

/**
 * One AI's models: a search past six (else its name), grouped when they come from several makers
 * (the maker's name stays at the top while its models scroll by), a refresh. Opens on the model in
 * use, however far down a long list (OpenCode's, OpenRouter's) it is. Choosing a model keeps the
 * picker open when the model has thinking levels to set, and closes it otherwise.
 */
function SourceModels({ source, cfg, onPicked }: { source: Source; cfg: ProviderConfig; onPicked: (stay: boolean) => void }) {
  const { models, loading, error, refresh } = useProviderModels(providerConfig(source.provider, source.agentId));
  const [q, setQ] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const here = source.key === sourceOf(cfg.provider, cfg.agentId).key;
  const searchable = models.length > 6;
  // Typing filters at once: the search takes the focus when it shows (autoFocus alone loses it to the pill).
  useEffect(() => {
    if (searchable) body.current?.querySelector<HTMLInputElement>(".mp-head input")?.focus();
  }, [searchable]);
  const needle = q.trim().toLowerCase();
  const shown = needle ? models.filter((m) => `${m.name} ${m.id} ${m.group ?? ""} ${m.group ? groupLabel(m.group) : ""}`.toLowerCase().includes(needle)) : models;
  const groups = [...new Set(shown.map((m) => m.group ?? ""))];
  const grouped = groups.length > 1;
  // A search keeps the list as tall as it opened (the picker doesn't shrink under the pointer).
  const [floor, setFloor] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!needle && list.current && models.length) setFloor(list.current.offsetHeight);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models.length]);
  // The model in use in view (centred) once the list is there; a new search starts at the top.
  const centred = useRef(false);
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    if (needle) {
      box.scrollTop = 0;
      return;
    }
    const on = box.querySelector<HTMLElement>('[aria-checked="true"]');
    if (centred.current || !on) return;
    centred.current = true;
    const r = on.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - (b.height - r.height) / 2;
  }, [needle, models.length]);

  const pick = (m: ModelOption) => {
    // The level in use carries over when the new model has it (Opus 5.5 · Max → Sonnet 5.5 · Max,
    // across AIs too); else the one last chosen with this provider, if the new model has that.
    const levels = levelChoices(source.provider, source.agentId, m.id, m);
    const keep = [cfg.thinkingLevel, readSettings().providers[source.provider]?.thinkingLevel].find((l) => l && levels.includes(l));
    setActiveModel(source.provider, m.id, { agentId: source.agentId, thinkingLevel: keep });
    onPicked(levels.length > 0);
  };

  const reload = (
    <button type="button" className="icon-btn model-refresh" onClick={refresh} disabled={loading} aria-label="Refresh models" data-tip="Refresh models" data-refresh-models="">
      {loading ? <span className="spinner" /> : <Icon name="refresh" size={14} />}
    </button>
  );
  const row = (m: ModelOption) => {
    const on = here && m.id === cfg.model;
    const ctx = contextLabel(m.contextWindow);
    return (
      <button key={m.id} type="button" role="menuitemradio" aria-checked={on} className="menu-item" onClick={() => pick(m)} data-tip={m.name} data-tip-overflow=".model-name" data-model-option={m.id}>
        <span className="model-name">{m.name}</span>
        {ctx && <span className="menu-meta">{ctx}</span>}
        <span className="menu-check" aria-hidden="true">
          {on && <Icon name="check" size={16} />}
        </span>
      </button>
    );
  };

  return (
    <div
      ref={body}
      className="mp-models"
      role="group"
      aria-label={`${source.label} models`}
      onKeyDown={(e) => {
        // From the search: ↵ picks the first match, ↓ moves into the list.
        if (!(e.target instanceof HTMLInputElement)) return;
        if (e.key === "Enter" && shown[0]) {
          e.preventDefault();
          pick(shown[0]);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          list.current?.querySelector<HTMLElement>(".menu-item")?.focus();
        }
      }}
      data-model-list={source.key}
    >
      <div className="mp-head">
        {searchable ? (
          <SearchBox value={q} onChange={setQ} placeholder="Search models…" />
        ) : (
          <p className="mp-title" data-tip={source.label} data-tip-overflow="">
            {source.label}
          </p>
        )}
        {reload}
      </div>
      <div ref={list} className="menu-scroll model-list" style={{ minHeight: needle ? floor : undefined }}>
        {grouped
          ? groups.map((g) => (
              <div key={g} role="group" aria-label={g ? groupLabel(g) : source.label}>
                <p className="menu-label">{g ? groupLabel(g) : source.label}</p>
                {shown.filter((m) => (m.group ?? "") === g).map(row)}
              </div>
            ))
          : shown.map(row)}
        {!shown.length && (
          <p className="model-empty" role="status">
            {loading ? (
              <>
                <span className="spinner" /> Loading models…
              </>
            ) : needle ? (
              `No model matches “${q.trim()}”`
            ) : source.provider === "agent" ? (
              `${source.label} uses its own default model.`
            ) : (
              "No models found."
            )}
          </p>
        )}
      </div>
      {error && !loading && (
        <p className="model-error" role="status" data-tip={error}>
          <Icon name="warning" size={12} />
          <span>Could not load the latest list.</span>
        </p>
      )}
    </div>
  );
}

/**
 * The thinking levels of the model in use (named in the header), Off first where it is real; one
 * click applies a level and closes the picker. While the rail shows another AI the levels are
 * dimmed, as they belong to the model in use, not to the models looked at. In a narrow window they
 * are a row of chips under the models.
 */
function ThinkingLevels({ cfg, option, choices, idle, row, onPicked }: { cfg: ProviderConfig; option?: ModelOption; choices: ThinkingLevel[]; idle: boolean; row: boolean; onPicked: () => void }) {
  const level = levelInEffect(cfg, option);
  const name = modelName(cfg, option);
  return (
    <div className={cx("mp-think", row && "row", idle && "idle")} role="group" aria-label={`Thinking for ${name}`} data-thinking-levels={idle ? "idle" : ""}>
      <div className="mp-head">
        <p className="mp-title">Thinking</p>
        <span className="mp-for" data-tip={idle ? `For ${name}, the model in use` : name} data-tip-overflow={idle ? undefined : ""}>
          {shortName(name)}
        </span>
      </div>
      <div className="mp-levels">
        {choices.map((l) => (
          <button
            key={l}
            type="button"
            role="menuitemradio"
            aria-checked={l === level}
            disabled={idle}
            className="menu-item"
            onClick={() => {
              setThinkingLevel(l);
              onPicked();
            }}
            data-thinking-option={l}
          >
            <span>{thinkingLevelLabel(l)}</span>
            <span className="menu-check" aria-hidden="true">
              {l === level && <Icon name="check" size={16} />}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// Permission mode ------------------------------------------------------------------------------------

function PermissionPill() {
  useSyncExternalStore(subscribeKeys, keysVersion);
  const mode: PermissionMode = readSettings().permissionMode ?? "ask";
  const [at, setAt] = useState<Anchor | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const pick = (next: PermissionMode) => {
    writeSettings({ permissionMode: next });
    setAt(null);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={cx("ghost-pill", "permission-pill", mode === "full" && "full")}
        onClick={(e) => setAt(at ? null : anchorOf(e.currentTarget))}
        aria-haspopup="menu"
        aria-expanded={Boolean(at)}
        aria-label={`Permissions: ${mode === "full" ? "Full access" : "Ask"}`}
        data-permission-pill={mode}
        data-tip={mode === "full" ? "Full access: routine edits and non-secret file reads run without prompts" : "Ask: prompts before sensitive actions or reading folders outside this site"}
      >
        <Icon name={mode === "full" ? "bolt" : "shield"} size={12} />
        <span>{mode === "full" ? "Full access" : "Ask"}</span>
        <Icon name="chevron-down" size={11} />
      </button>
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} within={btnRef} className="menu" placement="top-end" width={250} label="Permissions">
          <button type="button" role="menuitemradio" aria-checked={mode === "ask"} className="menu-item" onClick={() => pick("ask")} data-permission-option="ask">
            <Icon name="shield" size={14} />
            <span className="perm-opt-text">
              <strong>Ask</strong>
              <span className="muted small">Prompt before sensitive actions or outside folders</span>
            </span>
            <span className="menu-check" aria-hidden="true">
              {mode === "ask" && <Icon name="check" size={14} />}
            </span>
          </button>
          <button type="button" role="menuitemradio" aria-checked={mode === "full"} className="menu-item" onClick={() => pick("full")} data-permission-option="full">
            <Icon name="bolt" size={14} />
            <span className="perm-opt-text">
              <strong>Full access</strong>
              <span className="muted small">Auto-approve routine actions; secret files stay blocked</span>
            </span>
            <span className="menu-check" aria-hidden="true">
              {mode === "full" && <Icon name="check" size={14} />}
            </span>
          </button>
        </Popover>
      )}
    </>
  );
}

// Attach ---------------------------------------------------------------------------------------------

/** Upload images to Media, share local files/PDFs, attach a reference-only screenshot, or name a page, entry, component or file. */
function AttachButton({
  site,
  onPick,
  onFiles,
  onReferenceFiles,
  onPickLocalFiles,
  canUpload,
}: {
  site: string;
  onPick: (a: Attachment) => void;
  onFiles: (files: File[]) => void;
  onReferenceFiles: (files: File[]) => void;
  onPickLocalFiles?: () => void;
  canUpload: boolean;
}) {
  const s = useStore();
  const [at, setAt] = useState<Anchor | null>(null);
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const refInput = useRef<HTMLInputElement>(null);
  const docInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (at && (s.slug !== site || !s.ready)) void store.openSite(site);
  }, [at, site, s.slug, s.ready]);
  const ready = s.ready && s.slug === site;
  const items: (Attachment & { group: string })[] = [];
  if (at && ready) {
    for (const pt of s.schema.postTypes) {
      const list = pt.kind === "singleton" ? [s.singleton(pt.slug)].filter(Boolean) : s.list(pt.slug).slice(0, 60);
      for (const e of list) items.push({ kind: "entry", id: e!.id, label: s.label(e!), group: pt.kind === "singleton" ? "Site" : pt.pluralName });
    }
    for (const c of s.schema.components) items.push({ kind: "component", id: c.slug, label: c.label, group: "Sections" });
    for (const a of s.assets.slice(0, 60)) items.push({ kind: "media", id: a.id, label: a.filename, group: "Media" });
  }
  const shown = items.filter((i) => !q || i.label.toLowerCase().includes(q.toLowerCase())).slice(0, 80);
  const groups = [...new Set(shown.map((i) => i.group))];
  return (
    <>
      <button type="button" className="composer-icon" data-tip="Attach" aria-label="Attach" aria-haspopup="dialog" onClick={(e) => setAt(anchorOf(e.currentTarget))} data-attach="">
        <Icon name="plus" size={16} />
      </button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
        data-attach-file=""
      />
      <input
        ref={refInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onReferenceFiles(files);
        }}
        data-attach-reference-file=""
      />
      <input
        ref={docInput}
        type="file"
        accept=".md,.markdown,.txt,.json,.csv,.ts,.tsx,.js,.jsx,.css,.html,.xml,.yaml,.yml,.astro,.pdf"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
        data-attach-doc-file=""
      />
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} className="menu attach-pop" placement="top-start" width={scaled(300)} label="Attach">
          {isDesktop() && onPickLocalFiles ? (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                setAt(null);
                onPickLocalFiles();
              }}
              data-attach-local-file=""
            >
              <Icon name="folder" size={14} />
              <span>Share local file (PDF, doc, code)…</span>
            </button>
          ) : (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                setAt(null);
                docInput.current?.click();
              }}
              data-attach-doc=""
            >
              <Icon name="file" size={14} />
              <span>Attach document or code file</span>
            </button>
          )}
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              setAt(null);
              refInput.current?.click();
            }}
            data-attach-reference=""
          >
            <Icon name="image" size={14} />
            <span>Attach reference image</span>
          </button>
          {canUpload && (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                setAt(null);
                input.current?.click();
              }}
              data-attach-upload=""
            >
              <Icon name="paperclip" size={14} />
              <span>Upload to site Media</span>
            </button>
          )}
          <div className="menu-sep" />
          <div className="attach-search">
            <SearchBox value={q} onChange={setQ} placeholder="Find a page, entry or file" autoFocus />
          </div>
          {!ready ? (
            <Loading />
          ) : (
            <div className="attach-list">
              {groups.map((g) => (
                <div key={g}>
                  <p className="menu-label">{g}</p>
                  {shown
                    .filter((i) => i.group === g)
                    .map((i) => (
                      <button
                        key={`${i.kind}:${i.id}`}
                        type="button"
                        className="menu-item"
                        onClick={() => {
                          onPick({ kind: i.kind, id: i.id, label: i.label });
                          setAt(null);
                        }}
                        data-attach-item={i.id}
                      >
                        <Icon name={i.kind === "media" ? "image" : i.kind === "component" ? "component" : "file"} size={14} />
                        <span>{i.label}</span>
                      </button>
                    ))}
                </div>
              ))}
              {!shown.length && <p className="menu-label">Nothing found</p>}
            </div>
          )}
        </Popover>
      )}
    </>
  );
}

// The composer ---------------------------------------------------------------------------------------

const chipIcon = (a: Attachment) => (a.kind === "media" ? "image" : a.kind === "component" ? "component" : a.kind === "block" ? "cursor" : a.kind === "element" ? "crosshair" : "file");
const sameAttachment = (a: Attachment, b: Attachment) => a.kind === b.kind && a.id === b.id && a.path === b.path;

/** The text's height, from one line (28px) to 200px; past that it scrolls. */
function fitHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${Math.max(28, Math.min(el.scrollHeight, 200))}px`;
}

/** Adds `a` to `list` unless it is there already. */
export function withAttachment(list: Attachment[], a: Attachment): Attachment[] {
  return list.some((x) => sameAttachment(x, a)) ? list : [...list, a];
}

const TEXT_FILE_RE = /\.(md|markdown|txt|json|csv|ts|tsx|js|jsx|mjs|cjs|css|scss|html|xml|svg|yaml|yml|toml|astro|py|go|rs|sql|sh)$/i;
const AUTO_FOLD_PASTE_CHARS = 6000;

function SecretChip({
  secret,
  site,
  onSaved,
  onPasteRaw,
  onDismiss,
}: {
  secret: DetectedSecret;
  site: string | null;
  onSaved: (envKey: string) => void;
  onPasteRaw: () => void;
  onDismiss: () => void;
}) {
  const s = useStore();
  const [at, setAt] = useState<Anchor | null>(null);
  const [envKey, setEnvKey] = useState(secret.suggestedKey);
  const [saving, setSaving] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  const save = async () => {
    const key = envKey.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    if (!key || !site || saving) return;
    setSaving(true);
    try {
      await setSiteEnvVar(key, secret.raw, site);
      s.toast(`Saved ${key} to encrypted Site Env Vars.`, "info");
      setAt(null);
      onSaved(key);
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not save environment variable.", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <span className="ctx-chip secret-chip" data-secret-chip={secret.suggestedKey}>
      <Icon name="key" size={11} />
      <button
        ref={btnRef}
        type="button"
        className="secret-chip-trigger"
        onClick={(e) => setAt(at ? null : anchorOf(e.currentTarget))}
        data-tip={`Detected ${secret.provider} key (${secret.masked}) — click to save encrypted`}
      >
        <span>{secret.suggestedKey}</span>
        <span className="muted mono">{secret.masked}</span>
      </button>
      <button type="button" aria-label={`Dismiss ${secret.suggestedKey}`} onClick={onDismiss}>
        <Icon name="x" size={11} />
      </button>
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} within={btnRef} className="menu secret-pop" placement="top-start" width={290} label="Save secret">
          <p className="small muted">Detected {secret.provider} key. Save it encrypted instead of sending it in chat.</p>
          <div className="secret-pop-row">
            <input
              type="text"
              className="input mono"
              aria-label="Environment variable name"
              value={envKey}
              onChange={(e) => setEnvKey(e.target.value)}
            />
          </div>
          <div className="secret-pop-actions">
            <Button size="sm" kind="primary" disabled={!site || !envKey.trim() || saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save to Site Env"}
            </Button>
            <Button
              size="sm"
              kind="ghost"
              onClick={() => {
                setAt(null);
                onPasteRaw();
              }}
            >
              Paste as-is
            </Button>
          </div>
        </Popover>
      )}
    </span>
  );
}

export function Composer({
  site,
  value,
  onChange,
  onSend,
  onQueue,
  onSteer,
  onStop,
  running = false,
  attachments,
  onAttachments,
  onConnect,
  placeholder = "Ask Studio to edit your site…",
  autoFocus,
  textareaRef,
  onIntent,
  children,
}: {
  site: string | null;
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onQueue?: () => void;
  onSteer?: () => void;
  onStop?: () => void;
  running?: boolean;
  attachments: Attachment[];
  onAttachments: (fn: (list: Attachment[]) => Attachment[]) => void;
  /** Opens the key setup. */
  onConnect: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** The person started writing (the chat's code can load ahead of Send). */
  onIntent?: () => void;
  children?: ReactNode;
}) {
  const s = useStore();
  const own = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? own;
  const [uploading, setUploading] = useState<string[]>([]);
  const [drag, setDrag] = useState(false);
  const [secrets, setSecrets] = useState<DetectedSecret[]>([]);
  const [annotating, setAnnotating] = useState<{ attachment: Attachment; src: string } | null>(null);
  const lastStopAt = useRef(0);
  const depth = useRef(0);
  const canUpload = Boolean(site && s.slug === site && s.ready && s.can("media:upload"));
  useLayoutEffect(() => {
    if (ref.current) fitHeight(ref.current);
  }, [value, ref]);
  // A narrower or wider pane wraps the text anew: the height follows.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitHeight(el));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [ref]);

  /** Attaches reference-only screenshots for visual inspiration without uploading them into Core Media. */
  const attachReference = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) {
      s.toast("Select an image file to attach as a reference.", "info");
      return;
    }
    for (const f of images) {
      const img = await downscaleImageFile(f).catch(() => null);
      if (!img) {
        s.toast(`${f.name}: could not read image.`, "error");
        continue;
      }
      const id = `ref:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      onAttachments((list) => withAttachment(list, { kind: "media", id, label: f.name, reference: true, image: img }));
    }
    ref.current?.focus();
  };

  /** Native local file picker on desktop (supports PDFs, docs, code, images without copying). */
  const pickLocalFiles = async () => {
    try {
      const res = await desktop.pickFiles();
      if (res.skippedSecrets) {
        s.toast("Skipped credential or secret file(s) for safety.", "info");
      }
      for (const f of res.files ?? []) {
        const id = `local:${f.path}`;
        onAttachments((list) =>
          withAttachment(list, {
            kind: "file",
            id,
            label: f.name,
            localPath: f.path,
            mimeType: f.mimeType,
            sizeBytes: f.bytes,
          }),
        );
      }
      ref.current?.focus();
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not open file picker.", "error");
    }
  };

  /** Handles dropped or picked files: images go to Media (or reference), text/code files attach cleanly. */
  const upload = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    const docs = files.filter((f) => !f.type.startsWith("image/"));

    for (const f of docs) {
      if (TEXT_FILE_RE.test(f.name) || f.type.startsWith("text/") || f.type === "application/json") {
        if (f.size > 1024 * 1024) {
          s.toast(`${f.name}: file exceeds 1 MB inline limit.`, "info");
          continue;
        }
        const textContent = await f.text().catch(() => null);
        if (textContent === null) continue;
        const id = `file:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        onAttachments((list) =>
          withAttachment(list, {
            kind: "file",
            id,
            label: f.name,
            textContent,
            mimeType: f.type || "text/plain",
            sizeBytes: f.size,
          }),
        );
      } else if (/\.pdf$/i.test(f.name) && isDesktop()) {
        s.toast("Use Attach → Share local file… to read PDFs directly from disk.", "info");
      } else {
        s.toast(`${f.name}: attach images, text, Markdown, code files, or share a local PDF.`, "info");
      }
    }

    if (images.length) {
      if (!canUpload) {
        await attachReference(images);
        return;
      }
      for (const f of images) {
        setUploading((u) => [...u, f.name]);
        try {
          const [asset, img] = await Promise.all([store.upload(f), downscaleImageFile(f).catch(() => null)]);
          onAttachments((list) => withAttachment(list, { kind: "media", id: asset.id, label: asset.filename, ...(img ? { image: img } : {}) }));
        } catch (err) {
          s.toast(`${f.name}: ${err instanceof Error ? err.message : "not uploaded"}`, "error");
        } finally {
          setUploading((u) => {
            const i = u.indexOf(f.name);
            return i < 0 ? u : [...u.slice(0, i), ...u.slice(i + 1)];
          });
        }
      }
    }
    ref.current?.focus();
  };
  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");

  const safeSend = () => {
    if (Date.now() - lastStopAt.current < 500) return;
    if (uploading.length > 0 || !value.trim()) return;
    onSend();
  };

  const handleStop = () => {
    lastStopAt.current = Date.now();
    onStop?.();
  };

  return (
    <div className="composer-wrap">
      <div
        className={cx("composer", drag && "dragging")}
        data-composer=""
        onDragEnter={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          depth.current++;
          setDrag(true);
        }}
        onDragOver={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(e) => {
          if (!hasFiles(e)) return;
          depth.current = Math.max(0, depth.current - 1);
          if (!depth.current) setDrag(false);
        }}
        onDrop={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          depth.current = 0;
          setDrag(false);
          void upload([...e.dataTransfer.files]);
        }}
      >
        {(attachments.length > 0 || uploading.length > 0 || secrets.length > 0) && (
          <div className="composer-chips">
            {secrets.map((sec) => (
              <SecretChip
                key={sec.id}
                secret={sec}
                site={site}
                onSaved={(key) => {
                  setSecrets((prev) => prev.filter((x) => x.id !== sec.id));
                  if (value.includes(sec.raw)) {
                    onChange(replaceSecretWithPlaceholder(value, sec.raw, key));
                  } else if (!value.includes(`$${key}`)) {
                    onChange(value ? `${value} (saved as $${key})` : `Use $${key}`);
                  }
                }}
                onPasteRaw={() => {
                  setSecrets((prev) => prev.filter((x) => x.id !== sec.id));
                  onChange(value ? `${value}${sec.raw}` : sec.raw);
                  ref.current?.focus();
                }}
                onDismiss={() => setSecrets((prev) => prev.filter((x) => x.id !== sec.id))}
              />
            ))}
            {attachments.map((a) => {
              // An image from Media or a reference image shows its thumbnail; everything else is a chip with its name.
              const refImg = Boolean(a.reference && a.image);
              const mediaImg = !a.reference && a.kind === "media" && s.slug === site && s.assets.some((x) => x.id === a.id && x.kind === "image");
              const image = refImg || mediaImg;
              const thumbSrc = refImg && a.image ? `data:${a.image.mediaType};base64,${a.image.data}` : mediaSrc(a.id);
              return (
                <span key={`${a.kind}:${a.id}:${a.path ?? ""}`} className={cx("ctx-chip", image && "ctx-thumb")} data-tip={refImg ? `${a.label} (reference)` : a.localPath ? a.localPath : image ? a.label : undefined} data-attached={a.path ? `${a.id}:${a.path}` : a.id} data-attached-kind={a.kind}>
                  {image ? <img src={thumbSrc} alt="" /> : <Icon name={chipIcon(a)} size={12} />}
                  <span className={cx(image && "sr-only")}>{a.label}</span>
                  {image && (
                    <button
                      type="button"
                      className="ctx-thumb-edit"
                      aria-label={`Annotate ${a.label}`}
                      data-tip="Annotate"
                      onClick={() => setAnnotating({ attachment: a, src: thumbSrc })}
                    >
                      <Icon name="pen" size={10} />
                    </button>
                  )}
                  <button type="button" aria-label={`Remove ${a.label}`} onClick={() => onAttachments((list) => list.filter((x) => !sameAttachment(x, a)))}>
                    <Icon name="x" size={11} />
                  </button>
                </span>
              );
            })}
            {uploading.map((name, i) => (
              <span key={`up:${name}:${i}`} className="ctx-chip uploading" data-uploading="">
                <span className="spinner" />
                <span>{name}</span>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ref}
          className="composer-input"
          rows={1}
          value={value}
          placeholder={running ? "Type a follow-up (↵ queues · ⌘↵ steers now)…" : placeholder}
          aria-label="Message"
          autoFocus={autoFocus}
          onFocus={onIntent}
          onChange={(e) => {
            onChange(e.target.value);
            onIntent?.();
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              void upload(files);
              return;
            }
            const pasted = e.clipboardData.getData("text/plain");
            if (!pasted) return;
            // Intercept pasted API keys/tokens so users can save them encrypted instead of leaking into prompts.
            const detected = detectPastedSecrets(pasted);
            if (detected.length) {
              e.preventDefault();
              setSecrets((prev) => [...prev, ...detected.filter((d) => !prev.some((p) => p.raw === d.raw))]);
              let cleaned = pasted;
              for (const d of detected) {
                cleaned = replaceSecretWithPlaceholder(cleaned, d.raw, d.suggestedKey);
              }
              if (cleaned.trim()) {
                onChange(value ? `${value}${cleaned}` : cleaned);
              }
              return;
            }
            // Auto-fold very large pastes (>6,000 chars) into a removable text file chip.
            if (pasted.length > AUTO_FOLD_PASTE_CHARS) {
              e.preventDefault();
              const id = `paste:${Date.now().toString(36)}`;
              const label = `pasted-text-${Math.round(pasted.length / 1000)}k.txt`;
              onAttachments((list) =>
                withAttachment(list, {
                  kind: "file",
                  id,
                  label,
                  textContent: pasted,
                  mimeType: "text/plain",
                  sizeBytes: pasted.length,
                  pastedText: true,
                }),
              );
              s.toast(`Folded long paste into ${label}.`, "info");
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (uploading.length > 0 || !value.trim()) return;
              if (running) {
                if ((isCommandMod(e) || e.altKey) && onSteer) onSteer();
                else if (onQueue) onQueue();
              } else {
                safeSend();
              }
            }
          }}
          data-prompt=""
        />
        <div className="composer-bar">
          <div className="composer-left">
            {site && (
              <AttachButton
                site={site}
                onPick={(a) => onAttachments((list) => withAttachment(list, a))}
                onFiles={(f) => void upload(f)}
                onReferenceFiles={(f) => void attachReference(f)}
                onPickLocalFiles={isDesktop() ? () => void pickLocalFiles() : undefined}
                canUpload={canUpload}
              />
            )}
            {children}
          </div>
          <div className="composer-right">
            {running ? (
              <>
                {value.trim() && onQueue && (
                  <button
                    type="button"
                    className="send-btn queue-btn"
                    onClick={onQueue}
                    disabled={uploading.length > 0}
                    data-tip="Queue follow-up (⌘↵ to steer now)"
                    aria-label="Queue follow-up"
                    data-queue=""
                  >
                    <Icon name="return" size={15} />
                  </button>
                )}
                <button type="button" className="send-btn stop" onClick={handleStop} data-tip="Stop" aria-label="Stop" data-stop="">
                  <Icon name="stop" size={14} />
                </button>
              </>
            ) : (
              <button type="button" className="send-btn" onClick={safeSend} disabled={!value.trim() || uploading.length > 0} data-tip="Send" data-tip-kbd="↵" aria-label="Send" data-send="">
                <Icon name="return" size={16} />
              </button>
            )}
          </div>
        </div>
        {drag && (
          <div className="composer-drop" aria-hidden="true">
            <Icon name="file" size={16} />
            <span>Drop images or files to attach</span>
          </div>
        )}
      </div>
      <div className="composer-foot">
        {site && (
          <span className="composer-site" data-tip={s.site?.baseUrl || undefined}>
            <Icon name="globe" size={14} />
            <span>{(s.slug === site && s.site?.name) || site}</span>
          </span>
        )}
        <span className="composer-foot-fill" />
        <PermissionPill />
        <ModelSelect onConnect={onConnect} />
      </div>
      {annotating && (
        <ImageAnnotatorModal
          src={annotating.src}
          filename={annotating.attachment.label}
          onClose={() => setAnnotating(null)}
          onSave={(img, name) => {
            const target = annotating.attachment;
            onAttachments((list) =>
              list.map((x) =>
                sameAttachment(x, target)
                  ? { kind: "media", id: `ref:${Date.now().toString(36)}`, label: name, reference: true, image: img }
                  : x,
              ),
            );
            setAnnotating(null);
          }}
        />
      )}
    </div>
  );
}
