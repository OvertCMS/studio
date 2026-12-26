/**
 * The composer, the same on a new chat and in a conversation: one raised card (radius 12, a 1px
 * edge). A row of chips above the text appears only when something is attached (a file, an entry,
 * or a part of the page picked with "Point to ask"), each chip dismissible. The text grows from 28
 * to 200px. Its toolbar has Attach (+) on the left and Send (↵, the site's accent) or Stop on the
 * right. Under the card, a quiet line: the site on the left, the model and its thinking level on the
 * right (or "Connect AI key"). Images dropped or pasted onto it are uploaded to Media and attached.
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";
import { desktop, desktopInfo, isDesktop } from "../../desktop/desktop";
import { mediaSrc } from "../../lib/api";
import { setSiteEnvVar } from "../../lib/siteEnv";
import { formatShortcut, isCommandMod } from "../../lib/shortcuts";
import { store, useStore } from "../../lib/store";
import { Button, Popover, SearchBox, Skeleton, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { activeConfig, agentLabel, canTurnThinkingOff, claudeCaps, configuredProviders, isAgentId, keysVersion, levelToSend, modelLabel, providerConfig, providerInfo, readSettings, retireDemo, setActiveModel, setThinkingLevel, subscribeKeys, thinkingLevelLabel, thinkingLevelsForModel, writeSettings } from "../keys";
import type { Attachment, ContextUsage, ModelOption, PermissionMode, ProviderConfig, ProviderId, ThinkingLevel } from "../types";
import { agentsAvailable, useAgents } from "../agents";
import { loadDraft, saveDraft } from "../drafts";
import { useProviderModels } from "../models";
import { downscaleImageFile } from "../providers/images";
import { detectPastedSecrets, fillPlaceholder, replaceSecretWithPlaceholder, type DetectedSecret } from "../secretDetect";
import { historyIndex, joinDraft, splice, triggerAt } from "./composerText";
import { startMicRecorder, transcribeAudioWav, useSpeechAvailable, type RecorderSession } from "../speech";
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
 * level when it has levels and thinking is on ("Claude Sonnet 5.5 High", the level muted). It opens the model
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
  const tip = [from, name === from ? "" : cfg.model, choices.length ? `Thinking: ${thinkingLevelLabel(level)}` : ""].filter(Boolean).join(", ");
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
        {shown && <span className="model-pill-level">{shown}</span>}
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

export const PERMISSION_MODE_COPY: Record<PermissionMode, { label: string; summary: string }> = {
  ask: {
    label: "Ask",
    summary: "Asks before commands or live changes.",
  },
  full: {
    label: "Full access",
    summary: "Runs locally without asking. Still asks to publish.",
  },
};

export function PermissionOptions({ mode, onPick }: { mode: PermissionMode; onPick: (next: PermissionMode) => void }) {
  return (
    <>
      <button type="button" role="menuitemradio" aria-checked={mode === "ask"} className="menu-item" onClick={() => onPick("ask")} data-permission-option="ask">
        <Icon name="shield" size={14} />
        <span className="perm-opt-text">
          <strong>{PERMISSION_MODE_COPY.ask.label}</strong>
          <span className="muted small">{PERMISSION_MODE_COPY.ask.summary}</span>
        </span>
        <span className="menu-check" aria-hidden="true">
          {mode === "ask" && <Icon name="check" size={14} />}
        </span>
      </button>
      <button type="button" role="menuitemradio" aria-checked={mode === "full"} className="menu-item" onClick={() => onPick("full")} data-permission-option="full">
        <Icon name="bolt" size={14} />
        <span className="perm-opt-text">
          <strong>{PERMISSION_MODE_COPY.full.label}</strong>
          <span className="muted small">{PERMISSION_MODE_COPY.full.summary}</span>
        </span>
        <span className="menu-check" aria-hidden="true">
          {mode === "full" && <Icon name="check" size={14} />}
        </span>
      </button>
    </>
  );
}

export function PermissionPill() {
  useSyncExternalStore(subscribeKeys, keysVersion, keysVersion);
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
        aria-label={`Permissions: ${PERMISSION_MODE_COPY[mode].label}`}
        data-permission-pill={mode}
        data-tip={`${PERMISSION_MODE_COPY[mode].label} — ${PERMISSION_MODE_COPY[mode].summary}`}
      >
        <Icon name={mode === "full" ? "bolt" : "shield"} size={12} />
        <span className="permission-pill-label">{PERMISSION_MODE_COPY[mode].label}</span>
        <span className="permission-pill-caret" aria-hidden="true">
          <Icon name="chevron-down" size={11} />
        </span>
      </button>
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} within={btnRef} className="menu" placement="top-end" width={scaled(256)} label="Permissions">
          <PermissionOptions mode={mode} onPick={pick} />
        </Popover>
      )}
    </>
  );
}

// Attach ---------------------------------------------------------------------------------------------

/** Upload images to Media, attach local files/images/folders, or name a page, entry, component or file. */
function AttachButton({
  site,
  onPick,
  onFiles,
  onLocalFileInput,
  onPickLocal,
  onPickLocalFolder,
  canUpload,
}: {
  site: string;
  onPick: (a: Attachment) => void;
  onFiles: (files: File[]) => void;
  onLocalFileInput: (files: File[]) => void;
  onPickLocal?: () => void;
  onPickLocalFolder?: () => void;
  canUpload: boolean;
}) {
  const s = useStore();
  const [at, setAt] = useState<Anchor | null>(null);
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const localInput = useRef<HTMLInputElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (at && (s.slug !== site || !s.ready)) void store.openSite(site);
  }, [at, site, s.slug, s.ready]);
  const ready = s.ready && s.slug === site;
  const items: (Attachment & { group: string })[] = [];
  if (at && ready) {
    for (const pt of s.schema.postTypes) {
      const list =
        pt.kind === "singleton"
          ? [s.singleton(pt.slug)].filter(Boolean)
          : [...s.list(pt.slug)]
              .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
              .slice(0, 60);
      for (const e of list) items.push({ kind: "entry", id: e!.id, label: s.label(e!), group: pt.kind === "singleton" ? "Site" : pt.pluralName });
    }
    for (const c of s.schema.components) items.push({ kind: "component", id: c.slug, label: c.label, group: "Sections" });
    for (const a of [...s.assets].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")).slice(0, 60)) {
      items.push({ kind: "media", id: a.id, label: a.filename, group: "Media" });
    }
  }
  const query = q.trim().toLowerCase();
  const matched = query ? items.filter((i) => i.label.toLowerCase().includes(query) || i.group.toLowerCase().includes(query)) : items;
  const shown = (() => {
    if (query) return matched.slice(0, 12);
    const perGroup = new Map<string, number>();
    const compact: (Attachment & { group: string })[] = [];
    for (const item of matched) {
      const count = perGroup.get(item.group) ?? 0;
      if (count >= 3) continue;
      perGroup.set(item.group, count + 1);
      compact.push(item);
      if (compact.length >= 8) break;
    }
    return compact;
  })();
  const hiddenCount = Math.max(0, matched.length - shown.length);
  const groups = [...new Set(shown.map((i) => i.group))];
  return (
    <>
      <button ref={btn} type="button" className="composer-icon" data-tip="Attach" aria-label="Attach" aria-haspopup="dialog" aria-expanded={Boolean(at)} onClick={(e) => setAt(at ? null : anchorOf(e.currentTarget))} data-attach="">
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
        ref={localInput}
        type="file"
        accept="image/*,.md,.markdown,.txt,.json,.csv,.ts,.tsx,.js,.jsx,.css,.html,.xml,.yaml,.yml,.astro,.pdf"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onLocalFileInput(files);
        }}
        data-attach-doc-file=""
      />
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} within={btn} className="menu attach-pop" placement="top-start" width={scaled(300)} label="Attach">
          {isDesktop() && onPickLocal ? (
            <>
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  setAt(null);
                  onPickLocal();
                }}
                data-attach-local-file=""
              >
                <Icon name="file" size={14} />
                <span>{onPickLocalFolder ? "Add files or images…" : "Add files, images, or folders…"}</span>
              </button>
              {onPickLocalFolder && (
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    setAt(null);
                    onPickLocalFolder();
                  }}
                  data-attach-local-folder=""
                >
                  <Icon name="folder" size={14} />
                  <span>Add folder…</span>
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                setAt(null);
                localInput.current?.click();
              }}
              data-attach-doc=""
            >
              <Icon name="file" size={14} />
              <span>Add files or images…</span>
            </button>
          )}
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
            <Skeleton rows={3} />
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
              {hiddenCount > 0 && (
                <p className="menu-label muted">
                  {hiddenCount} more. Type above to find them.
                </p>
              )}
              {!shown.length && <p className="menu-label">Nothing found</p>}
            </div>
          )}
        </Popover>
      )}
    </>
  );
}

// The composer ---------------------------------------------------------------------------------------

const chipIcon = (a: Attachment) => (a.mimeType === "inode/directory" ? "folder" : a.kind === "media" ? "image" : a.kind === "component" ? "component" : a.kind === "block" ? "cursor" : a.kind === "element" ? "crosshair" : "file");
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
      s.toast(`${key} is saved encrypted with the site's environment variables.`, "info");
      setAt(null);
      onSaved(key);
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not save the key.", "error");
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
        data-tip={`Detected ${secret.provider} key (${secret.masked}). Click to save it encrypted.`}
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
            <Button kind="primary" disabled={!site || !envKey.trim() || saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save encrypted"}
            </Button>
            <Button
              kind="ghost"
              onClick={() => {
                setAt(null);
                onPasteRaw();
              }}
            >
              Keep in message
            </Button>
          </div>
        </Popover>
      )}
    </span>
  );
}

interface SlashCommand {
  id: string;
  label: string;
  hint: string;
  icon: string;
}

const SLASH_COMMANDS: SlashCommand[] = [
  { id: "clear", label: "/clear", hint: "Start fresh: the AI forgets this chat so far", icon: "refresh" },
  { id: "review", label: "/review", hint: "Review the active page on desktop and mobile", icon: "eye" },
  { id: "seo", label: "/seo", hint: "Check titles, descriptions and headings", icon: "search" },
  { id: "accessibility", label: "/accessibility", hint: "Check contrast, alt text, and labels", icon: "check" },
  { id: "publish", label: "/publish", hint: "Review and publish changes", icon: "upload" },
];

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
  onTyped,
  onHeldSendChange,
  onFreshContext,
  onOpenPublish,
  promptHistory = [],
  onInspectImage,
  chatKey = "new",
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
  /** Fires on each keystroke so docked banners can hold briefly while typing. */
  onTyped?: () => void;
  /** Reports when Enter was pressed while images are still uploading (`count > 0` = held). */
  onHeldSendChange?: (count: number, cancel: () => void) => void;
  /** `/clear` handler to start fresh context in the same chat. */
  onFreshContext?: () => void;
  /** `/publish` handler to open the publish dialog. */
  onOpenPublish?: () => void;
  /** Prior user prompts in this chat for Arrow-Up recall. */
  promptHistory?: string[];
  /** Latest reported context window usage for this chat. */
  usage?: ContextUsage;
  /** Opens a clicked image thumbnail in the zoomable lightbox. */
  onInspectImage?: (url: string, label: string) => void;
  /** The chat it writes in: its stashed draft is kept with it. */
  chatKey?: string;
  children?: ReactNode;
}) {
  const s = useStore();
  const speechAvailable = useSpeechAvailable();
  const own = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? own;
  const [uploading, setUploading] = useState<string[]>([]);
  /** Enter was pressed while images upload: what to do once they are ready. */
  const [heldSend, setHeldSend] = useState<"send" | "steer" | null>(null);
  const uploadFailed = useRef(false);
  const [drag, setDrag] = useState(false);
  const [secrets, setSecrets] = useState<DetectedSecret[]>([]);
  const [annotating, setAnnotating] = useState<{ attachment: Attachment; src: string } | null>(null);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const stashKey = `${chatKey}:stash`;
  const readStash = () => {
    const kept = loadDraft(site ?? "", stashKey);
    return kept.updatedAt ? { text: kept.text, attachments: kept.attachments } : null;
  };
  const [stashed, setStashedState] = useState<{ text: string; attachments: Attachment[] } | null>(readStash);
  const setStashed = (next: { text: string; attachments: Attachment[] } | null) => {
    setStashedState(next);
    saveDraft(site ?? "", stashKey, next?.text ?? "", next?.attachments ?? []);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setStashedState(readStash()), [site, stashKey]);
  const [menuIndex, setMenuIndex] = useState(0);
  /** The microphone: "opening" while macOS asks the person, "on" while it records. */
  const [mic, setMic] = useState<"off" | "opening" | "on">("off");
  const recording = mic === "on";
  const [transcribing, setTranscribing] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const recorderRef = useRef<RecorderSession | null>(null);
  /** The press that is down on the microphone button, if it began a recording. */
  const micPress = useRef<number | null>(null);
  /** Counts recordings: one that was cancelled while the microphone opened must not start. */
  const micRun = useRef(0);
  const pasteInlineUntil = useRef<number>(0);
  const lastStopAt = useRef(0);
  const depth = useRef(0);
  const canUpload = Boolean(site && s.slug === site && s.ready && s.can("media:upload"));

  // The newest text, for work that ends later than it began (dictation).
  const valueRef = useRef(value);
  valueRef.current = value;
  // The caret as of the text it was read in; words put in from elsewhere leave it at their end.
  const [caretIn, setCaretIn] = useState({ value: "", at: 0 });
  const caret = caretIn.value === value ? caretIn.at : value.length;
  const put = (text: string, at = text.length) => {
    onChange(text);
    setCaretIn({ value: text, at });
    requestAnimationFrame(() => {
      ref.current?.focus();
      if (ref.current?.value === text) ref.current.setSelectionRange(at, at);
    });
  };

  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const found = useMemo(() => triggerAt(value, caret), [value, caret]);
  const triggerKey = found && `${found.kind}:${found.start}`;
  useEffect(() => {
    if (triggerKey !== dismissedAt) setDismissedAt(null);
  }, [triggerKey, dismissedAt]);
  const trigger = triggerKey === dismissedAt ? null : found;

  const mentionItems = useMemo(() => {
    if (!trigger || trigger.kind !== "mention" || !site || s.slug !== site || !s.ready) return [];
    const q = trigger.query;
    const out: Array<{ key: string; label: string; hint?: string; icon: string; attachment: Attachment }> = [];
    for (const pt of s.schema.postTypes) {
      const list = pt.kind === "singleton" ? [s.singleton(pt.slug)].filter(Boolean) : s.list(pt.slug).slice(0, 40);
      for (const e of list) {
        if (!e) continue;
        const label = s.label(e);
        const hint = pt.kind === "singleton" ? "Site" : pt.pluralName;
        if (q && !`${label} ${hint} ${e.slug ?? ""}`.toLowerCase().includes(q)) continue;
        out.push({
          key: `e:${e.id}`,
          label,
          hint,
          icon: pt.slug === "pages" ? "pages" : "file",
          attachment: { kind: "entry", id: e.id, label },
        });
      }
    }
    for (const c of s.schema.components) {
      const label = c.label || c.slug;
      if (q && !`${label} ${c.slug}`.toLowerCase().includes(q)) continue;
      out.push({
        key: `c:${c.slug}`,
        label,
        hint: "Section",
        icon: "component",
        attachment: { kind: "component", id: c.slug, label },
      });
    }
    for (const m of s.assets.slice(0, 30)) {
      if (q && !m.filename.toLowerCase().includes(q)) continue;
      out.push({
        key: `m:${m.id}`,
        label: m.filename,
        hint: "Media",
        icon: "media",
        attachment: { kind: "media", id: m.id, label: m.filename },
      });
    }
    return out.slice(0, 8);
  }, [trigger, site, s]);

  const slashItems = useMemo(() => {
    if (!trigger || trigger.kind !== "slash") return [];
    const can = (id: string) => (id === "clear" ? Boolean(onFreshContext) : id === "publish" ? Boolean(onOpenPublish) : true);
    return SLASH_COMMANDS.filter((c) => can(c.id) && (!trigger.query || c.id.includes(trigger.query) || c.hint.toLowerCase().includes(trigger.query)));
  }, [trigger, onFreshContext, onOpenPublish]);

  const commandOpen = Boolean((trigger?.kind === "mention" && mentionItems.length > 0) || (trigger?.kind === "slash" && slashItems.length > 0));
  useEffect(() => setMenuIndex(0), [trigger?.kind, trigger?.query]);

  // Held-send automation: when all uploads finish while a send is held, it goes on its way.
  const cancelHeld = useCallback(() => setHeldSend(null), []);
  const heldCount = heldSend ? uploading.length : 0;
  useEffect(() => {
    onHeldSendChange?.(heldCount, cancelHeld);
  }, [heldCount, cancelHeld, onHeldSendChange]);
  useEffect(() => {
    if (!heldSend || uploading.length > 0) return;
    setHeldSend(null);
    // An image that did not upload was announced; the message waits for the person to decide.
    if (uploadFailed.current || !value.trim()) return;
    if (!running) onSend();
    else if (heldSend === "steer" && onSteer) onSteer();
    else onQueue?.();
  }, [heldSend, uploading.length, value, running, onSend, onQueue, onSteer]);

  // Type-anywhere / Paste-anywhere focus redirect + Shift+Cmd+V inline-paste bypass detector.
  useEffect(() => {
    const isBlockedTarget = (el: HTMLElement | null) => {
      if (!el) return false;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable) return true;
      if (el.closest(".modal-backdrop, .popover, [role='dialog'], [data-chat-find], [data-quote-comment]")) return true;
      return false;
    };
    const onWinKey = (e: KeyboardEvent) => {
      if (isCommandMod(e) && e.shiftKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) {
        pasteInlineUntil.current = Date.now() + 1000;
        return;
      }
      if (e.key === "Escape" && heldSend) {
        setHeldSend(null);
        return;
      }
      if (e.key === "Escape" && mic !== "off") {
        cancelRecording();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (e.key.length !== 1) return;
      const target = e.target as HTMLElement | null;
      if (isBlockedTarget(target) || document.querySelector("[role='dialog'], .modal-backdrop")) return;
      if (target?.closest("button, a, [role='button'], [role='menuitem'], [data-ask-user], [data-composer-approval]")) return;
      if (!ref.current) return;
      ref.current.focus();
    };
    const onWinPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (isBlockedTarget(target) || !ref.current || target === ref.current) return;
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) {
        e.preventDefault();
        ref.current.focus();
        void upload(files);
      }
    };
    window.addEventListener("keydown", onWinKey);
    window.addEventListener("paste", onWinPaste);
    return () => {
      window.removeEventListener("keydown", onWinKey);
      window.removeEventListener("paste", onWinPaste);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heldSend, mic, ref]);

  const cancelRecording = () => {
    micRun.current++;
    micPress.current = null;
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setMic("off");
  };
  // Leaving the page, or this chat, lets go of the microphone.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      micRun.current++;
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const stopAndTranscribe = async () => {
    const rec = recorderRef.current;
    recorderRef.current = null;
    setMic("off");
    if (!rec) return;
    const run = micRun.current;
    setTranscribing(true);
    try {
      const wav = await rec.stop();
      if (wav.length <= 44) {
        if (run === micRun.current) s.toast("Recording was too short.", "info");
        return;
      }
      const vocab = [
        s.site?.name || "",
        ...[...s.entries.values()].slice(0, 30).map((e) => s.label(e)),
        ...s.schema.components.slice(0, 20).map((c) => c.label || ""),
      ].filter(Boolean);
      const transcript = await transcribeAudioWav(wav, vocab);
      if (run !== micRun.current) return;
      if (transcript) put(joinDraft(valueRef.current, transcript, " "));
      else s.toast("No speech heard.", "info");
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Voice transcription failed.", "error");
    } finally {
      setTranscribing(false);
    }
  };

  const startRecording = async () => {
    if (mic !== "off" || transcribing) return;
    const run = ++micRun.current;
    setMic("opening");
    try {
      const rec = await startMicRecorder(setMicLevel);
      // Let go of, or cancelled, while macOS asked about the microphone.
      if (run !== micRun.current) {
        rec.cancel();
        return;
      }
      recorderRef.current = rec;
      setMic("on");
    } catch (err) {
      if (run !== micRun.current) return;
      setMic("off");
      s.toast(err instanceof Error ? err.message : "Could not access microphone.", "error");
    }
  };

  const applySlashCommand = (cmd: SlashCommand) => {
    if (cmd.id === "clear" && running) {
      s.toast("Stop the reply first, then start a fresh context.", "info");
      return;
    }
    onChange("");
    if (cmd.id === "clear") {
      onFreshContext?.();
      return;
    }
    if (cmd.id === "publish") {
      onOpenPublish?.();
      return;
    }
    const prompts: Record<string, string> = {
      review: "Review the active page on both desktop and mobile viewports and fix any layout, visual, or console issues.",
      seo: "Review this site's titles, meta descriptions, heading hierarchy, canonical URLs, and structured data, then fix any issues.",
      accessibility: "Check this site for contrast, missing image alt text, unlabeled inputs, and keyboard accessibility, then fix any issues.",
    };
    const next = prompts[cmd.id];
    if (next) put(next);
  };

  const applyMention = (item: (typeof mentionItems)[number]) => {
    if (!trigger) return;
    // The words after the mention stay; one space is enough between the two halves.
    const end = /\s$/.test(value.slice(0, trigger.start)) && /^ /.test(value.slice(trigger.end)) ? trigger.end + 1 : trigger.end;
    const next = splice(value, trigger.start, end, "");
    put(next.text, next.caret);
    onAttachments((list) => withAttachment(list, item.attachment));
  };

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
      if (!here.current) return;
      const id = `ref:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      onAttachments((list) => withAttachment(list, { kind: "media", id, label: f.name, reference: true, image: img }));
    }
    ref.current?.focus();
  };

  /** Unified native picker on desktop: auto-detects folders, reference images, and local files. */
  const pickLocal = async () => {
    try {
      const res = await desktop.pickFiles();
      if (res.skippedSecrets) {
        s.toast("Skipped credential or secret item(s) for safety.", "info");
      }
      for (const f of res.files ?? []) {
        if (!here.current) return;
        const kind = f.kind ?? (f.mimeType === "inode/directory" ? "folder" : "file");
        if (kind === "folder") {
          const id = `localdir:${f.path}`;
          onAttachments((list) =>
            withAttachment(list, {
              kind: "file",
              id,
              label: `${f.name}/`,
              localPath: f.path,
              mimeType: "inode/directory",
            }),
          );
          continue;
        }
        if (kind === "image" && f.dataUrl) {
          const img = await fetch(f.dataUrl)
            .then((r) => r.blob())
            .then((blob) => downscaleImageFile(new File([blob], f.name, { type: f.mimeType })))
            .catch(() => null);
          if (!here.current) return;
          if (img) {
            const id = `ref:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            onAttachments((list) => withAttachment(list, { kind: "media", id, label: f.name, reference: true, image: img }));
            continue;
          }
        }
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

  const pickLocalFolder = async () => {
    try {
      const res = await desktop.pickLocalFolder();
      if (!here.current) return;
      if (res.skippedSecret) {
        s.toast("Skipped credential or secret folder for safety.", "info");
        return;
      }
      if (res.folder) {
        const id = `localdir:${res.folder.path}`;
        onAttachments((list) =>
          withAttachment(list, {
            kind: "file",
            id,
            label: `${res.folder!.name}/`,
            localPath: res.folder!.path,
            mimeType: "inode/directory",
          }),
        );
      }
      ref.current?.focus();
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not open folder picker.", "error");
    }
  };

  /** Unified non-desktop file input: routes images to visual references and text/code files to file attachments. */
  const attachLocalInput = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    const docs = files.filter((f) => !f.type.startsWith("image/"));
    if (images.length) await attachReference(images);
    if (docs.length) await upload(docs);
  };

  /** Handles dropped or picked files: images go to Media (or reference), text/code files attach cleanly. */
  const upload = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    const docs = files.filter((f) => !f.type.startsWith("image/"));

    for (const f of docs) {
      if (TEXT_FILE_RE.test(f.name) || f.type.startsWith("text/") || f.type === "application/json") {
        if (f.size > 1024 * 1024) {
          s.toast(`${f.name}: file is over 1 MB, too large to attach.`, "info");
          continue;
        }
        const textContent = await f.text().catch(() => null);
        if (!here.current) return;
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
        const attachLabel = desktopInfo()?.platform !== "macos" ? "Add files or images…" : "Add files, images, or folders…";
        s.toast(`Use Attach → ${attachLabel} to share PDFs directly from disk.`, "info");
      } else {
        s.toast(`${f.name}: attach images, text, Markdown, code files, or share a local PDF.`, "info");
      }
    }

    if (images.length) {
      if (!canUpload) {
        await attachReference(images);
        return;
      }
      if (!uploading.length) uploadFailed.current = false;
      for (const f of images) {
        setUploading((u) => [...u, f.name]);
        try {
          const [asset, img] = await Promise.all([store.upload(f), downscaleImageFile(f).catch(() => null)]);
          // Another chat is open by now: the image is in Media, and not that chat's.
          if (!here.current) return;
          onAttachments((list) => withAttachment(list, { kind: "media", id: asset.id, label: asset.filename, ...(img ? { image: img } : {}) }));
        } catch (err) {
          uploadFailed.current = true;
          s.toast(`${f.name}: ${err instanceof Error ? err.message : "not uploaded"}`, "error");
        } finally {
          setUploading((u) => {
            const i = u.indexOf(f.name);
            return i < 0 ? u : [...u.slice(0, i), ...u.slice(i + 1)];
          });
        }
      }
    }
    if (here.current) ref.current?.focus();
  };
  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");

  const safeSend = () => {
    if (Date.now() - lastStopAt.current < 500) return;
    if (!value.trim()) return;
    if (uploading.length > 0) {
      setHeldSend("send");
      return;
    }
    onSend();
  };

  const handleStop = () => {
    lastStopAt.current = Date.now();
    onStop?.();
  };

  return (
    <div className="composer-wrap">
      {commandOpen && trigger && (
        <div className="composer-cmd-menu" role="listbox" aria-label={trigger.kind === "slash" ? "Quick actions" : "Mention from site"} data-composer-cmd-menu="">
          {trigger.kind === "slash"
            ? slashItems.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  role="option"
                  aria-selected={idx === menuIndex}
                  className={cx("composer-cmd-row", idx === menuIndex && "on")}
                  onMouseEnter={() => setMenuIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashCommand(cmd);
                  }}
                >
                  <Icon name={cmd.icon} size={14} />
                  <strong className="mono">{cmd.label}</strong>
                  <span className="muted small">{cmd.hint}</span>
                </button>
              ))
            : mentionItems.map((m, idx) => (
                <button
                  key={m.key}
                  type="button"
                  role="option"
                  aria-selected={idx === menuIndex}
                  className={cx("composer-cmd-row", idx === menuIndex && "on")}
                  onMouseEnter={() => setMenuIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMention(m);
                  }}
                >
                  <Icon name={m.icon} size={14} />
                  <strong>{m.label}</strong>
                  {m.hint && <span className="muted small">{m.hint}</span>}
                </button>
              ))}
        </div>
      )}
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
                    return;
                  }
                  const named = fillPlaceholder(value, sec.suggestedKey, `$${key}`);
                  if (named !== null) onChange(named);
                  else if (!value.includes(`$${key}`)) onChange(value ? `${value} (saved as $${key})` : `Use $${key}`);
                }}
                onPasteRaw={() => {
                  setSecrets((prev) => prev.filter((x) => x.id !== sec.id));
                  onChange(fillPlaceholder(value, sec.suggestedKey, sec.raw) ?? `${value}${sec.raw}`);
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
                  {image ? (
                    <img
                      src={thumbSrc}
                      alt=""
                      onClick={() => onInspectImage?.(thumbSrc, a.label)}
                      style={onInspectImage ? { cursor: "zoom-in" } : undefined}
                    />
                  ) : (
                    <Icon name={chipIcon(a)} size={12} />
                  )}
                  <span className={cx(image && "sr-only")}>{a.label}</span>
                  <button type="button" aria-label={`Remove ${a.label}`} onClick={() => onAttachments((list) => list.filter((x) => !sameAttachment(x, a)))}>
                    <Icon name="x" size={11} />
                  </button>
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
          placeholder={running ? "Type a follow-up…" : placeholder}
          aria-label="Message"
          autoFocus={autoFocus}
          onFocus={onIntent}
          onChange={(e) => {
            setHistoryIdx(-1);
            if (heldSend) setHeldSend(null);
            onChange(e.target.value);
            setCaretIn({ value: e.target.value, at: e.target.selectionStart });
            onIntent?.();
            onTyped?.();
          }}
          onSelect={(e) => {
            const { value: now, selectionStart: at } = e.currentTarget;
            setCaretIn((c) => (c.value === now && c.at === at ? c : { value: now, at }));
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
                const next = splice(value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd, cleaned);
                put(next.text, next.caret);
              }
              return;
            }
            // Auto-fold very large pastes (>6,000 UTF-8 bytes) unless user pressed Shift+Cmd+V to paste inline.
            const byteLen = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(pasted).length : pasted.length;
            const bypassFold = Date.now() < pasteInlineUntil.current;
            if (byteLen > AUTO_FOLD_PASTE_CHARS && !bypassFold) {
              e.preventDefault();
              const id = `paste:${Date.now().toString(36)}`;
              const label = `pasted-text-${Math.round(byteLen / 1000)}k.txt`;
              onAttachments((list) =>
                withAttachment(list, {
                  kind: "file",
                  id,
                  label,
                  textContent: pasted,
                  mimeType: "text/plain",
                  sizeBytes: byteLen,
                  pastedText: true,
                }),
              );
              s.toast(`Long text attached as ${label}. Use ${formatShortcut("⇧⌘V")} to paste it into the message.`, "info");
            }
          }}
          onKeyDown={(e) => {
            if (commandOpen && trigger) {
              const count = trigger.kind === "slash" ? slashItems.length : mentionItems.length;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMenuIndex((i) => (i + 1) % count);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMenuIndex((i) => (i - 1 + count) % count);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                if (trigger.kind === "slash") {
                  const chosen = slashItems[menuIndex];
                  if (chosen) applySlashCommand(chosen);
                } else {
                  const chosen = mentionItems[menuIndex];
                  if (chosen) applyMention(chosen);
                }
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setDismissedAt(triggerKey);
                return;
              }
            }
            // Arrow-Up recalls prior prompts in this chat when composer is empty (or already browsing history).
            const at = historyIndex(value, promptHistory, historyIdx);
            if (e.key === "ArrowUp" && !e.shiftKey && !e.metaKey && !e.ctrlKey && promptHistory.length > 0 && (!value || at >= 0)) {
              const next = Math.min(promptHistory.length - 1, at + 1);
              if (next !== at) {
                e.preventDefault();
                setHistoryIdx(next);
                onChange(promptHistory[promptHistory.length - 1 - next]!);
                return;
              }
            }
            if (e.key === "ArrowDown" && at >= 0) {
              e.preventDefault();
              const next = at - 1;
              setHistoryIdx(next);
              onChange(next < 0 ? "" : promptHistory[promptHistory.length - 1 - next]!);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!value.trim()) return;
              const steers = running && (isCommandMod(e) || e.altKey) && Boolean(onSteer);
              if (uploading.length > 0) {
                setHeldSend(steers ? "steer" : "send");
                return;
              }
              if (running) {
                if (steers) onSteer!();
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
                onLocalFileInput={(f) => void attachLocalInput(f)}
                onPickLocal={isDesktop() ? () => void pickLocal() : undefined}
                onPickLocalFolder={isDesktop() && desktopInfo()?.platform !== "macos" ? () => void pickLocalFolder() : undefined}
                canUpload={canUpload}
              />
            )}
            {children}
            {stashed ? (
              <button
                type="button"
                className="stash-pill"
                data-tip="Restore stashed draft"
                onClick={() => {
                  const back = stashed;
                  // What is in the box now takes its place, rather than being lost.
                  setStashed(value.trim() || attachments.length ? { text: value, attachments: [...attachments] } : null);
                  onChange(back.text);
                  onAttachments(() => back.attachments);
                  ref.current?.focus();
                }}
                data-restore-stash=""
              >
                <Icon name="history" size={12} />
                <span>Restore draft</span>
              </button>
            ) : value.trim().length > 24 ? (
              <button
                type="button"
                className="icon-btn stash-btn"
                aria-label="Stash draft"
                data-tip="Stash draft for later"
                onClick={() => {
                  setStashed({ text: value, attachments: [...attachments] });
                  onChange("");
                  onAttachments(() => []);
                }}
                data-stash-draft=""
              >
                <Icon name="history" size={14} />
              </button>
            ) : null}
          </div>
          <div className="composer-right">
            {speechAvailable && (
              <button
                type="button"
                className={cx("icon-btn mic-btn", recording && "recording")}
                aria-label={recording ? "Stop recording" : transcribing ? "Transcribing voice" : "Dictate message (click or hold)"}
                data-tip={recording ? "Stop recording (Esc to cancel)" : "Voice input (tap or hold)"}
                disabled={transcribing}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  if (mic !== "off") {
                    if (recording) void stopAndTranscribe();
                    else cancelRecording();
                    return;
                  }
                  // Kept while the pointer leaves the button, so letting go anywhere ends the hold.
                  e.currentTarget.setPointerCapture(e.pointerId);
                  micPress.current = Date.now();
                  void startRecording();
                }}
                onPointerUp={() => {
                  const since = micPress.current;
                  micPress.current = null;
                  // A tap goes on recording until the next one; a hold ends here.
                  if (since === null || Date.now() - since < 300) return;
                  if (recording) void stopAndTranscribe();
                  else if (mic === "opening") cancelRecording();
                }}
                onPointerCancel={() => {
                  if (micPress.current !== null) cancelRecording();
                }}
                onClick={(e) => {
                  // The keyboard's click: the pointer's was handled above.
                  if (e.detail !== 0) return;
                  if (recording) void stopAndTranscribe();
                  else if (mic === "off") void startRecording();
                  else cancelRecording();
                }}
                data-voice-btn=""
              >
                {transcribing ? (
                  <span className="spinner" />
                ) : recording ? (
                  <span className="mic-wave" style={{ transform: `scaleY(${0.35 + micLevel * 0.9})` }} />
                ) : (
                  <Icon name="mic" size={15} />
                )}
              </button>
            )}
            {running ? (
              <>
                {value.trim() && onQueue && (
                  <button
                    type="button"
                    className="send-btn queue-btn"
                    onClick={onQueue}
                    disabled={uploading.length > 0}
                    data-tip={`Send after this reply (${formatShortcut("⌘↵")} sends now)`}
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
