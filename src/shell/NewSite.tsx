/**
 * New site (local Core and OvertCMS Cloud):
 * - Step 1: name, optional slug/address, and "Start from" (`Blank` or `Start from template`).
 *   Choosing `Blank` creates immediately; choosing `Start from template` advances with "Next"
 *   to Step 2 (a 2-column grid of Studio-compatible templates from OvertCMS/templates with live demos).
 * - In local desktop mode, creates an isolated site in the bundled Core and unpacks the selected
 *   template from OvertCMS/templates (with offline fallback).
 * - In Cloud mode, creates an isolated site inside an existing running Project via
 *   `POST /v1/studio/projects/{projectId}/sites`, or creates a new Project via `POST /v1/studio/projects`.
 */
import { useEffect, useState } from "react";
import { isSyncRunning } from "../lib/sync/engine";
import { desktop, isLocalCore } from "../desktop/desktop";
import { createCloudProject, createCloudSite, isCloudMode, loadStudioTemplates, useCloud, type CloudStudioTemplate } from "../lib/cloud";
import { store } from "../lib/store";
import { navigate } from "../router";
import { Button, FieldShell, Modal, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Select, type SelectOption } from "../ui/Select";
import { switchCloudProject } from "./cloudSession";
import { switchSite } from "./site";

type StartMode = "blank" | "template";
type Step = "details" | "template";

const START_MODE_OPTIONS: SelectOption<StartMode>[] = [
  { value: "blank", label: "Blank" },
  { value: "template", label: "Start from template" },
];

const NEW_PROJECT_TARGET = "__new_project__";

/** The rule OvertCMS Cloud checks a project's slug against. */
export const SLUG_RULE = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;

/** The slug Cloud makes from a name when none is given (lower-case letters and digits, one hyphen between). */
export function slugFromName(name: string): string {
  let out = "";
  for (const ch of name.trim().toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) out += ch;
    else if (out && !out.endsWith("-")) out += "-";
  }
  out = out.replace(/^-+|-+$/g, "");
  if (out.length > 48) out = out.slice(0, 48).replace(/-+$/, "");
  return out.length < 3 ? "site" : out;
}

/** The domain Cloud's sites live under, read from a project's own address (`slug.<base>`). */
function baseDomain(projects: readonly { slug: string; primaryDomain: string }[]): string | null {
  for (const p of projects) if (p.primaryDomain?.startsWith(`${p.slug}.`)) return p.primaryDomain.slice(p.slug.length + 1);
  return null;
}

/** Whether a template's demoUrl is an externally hosted live preview (rather than an unhosted placeholder). */
function hasExternalDemo(tpl: CloudStudioTemplate): boolean {
  const url = tpl.demoUrl?.trim();
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith(".templates.overtcms.com") && tpl.inspiredBy && tpl.inspiredBy.length > 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function NewSiteDialog({ onClose }: { onClose: () => void }) {
  const localMode = isLocalCore() && !isCloudMode();
  const cloud = useCloud();
  const runningProjects = cloud.projects.filter((p) => p.status === "running");
  const defaultTarget = cloud.activeProjectId && runningProjects.some((p) => p.id === cloud.activeProjectId) ? cloud.activeProjectId : (runningProjects[0]?.id ?? NEW_PROJECT_TARGET);
  const [targetProjectId, setTargetProjectId] = useState<string>(defaultTarget);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [startMode, setStartMode] = useState<StartMode>("blank");
  const [step, setStep] = useState<Step>("details");
  const [templates, setTemplates] = useState<CloudStudioTemplate[]>([]);
  const [loadingTemplates, setLoadingTemplates] = useState(true);
  const [selectedSlug, setSelectedSlug] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const loader = localMode ? desktop.templates() : loadStudioTemplates();
    loader
      .then((items) => {
        if (!alive) return;
        setTemplates(items);
        if (items.length > 0) setSelectedSlug((prev) => prev || items[0]!.slug);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoadingTemplates(false);
      });
    return () => {
      alive = false;
    };
  }, [localMode]);

  const creatingNewProject = !localMode && (targetProjectId === NEW_PROJECT_TARGET || runningProjects.length === 0);
  const base = creatingNewProject ? baseDomain(cloud.projects) : null;
  const slugError = slug && !SLUG_RULE.test(slug) ? "3 to 48 lower-case letters, digits or hyphens, starting and ending with a letter or digit." : undefined;
  const detailsReady = name.trim().length > 0 && !slugError && !busy;
  const templateReady = detailsReady && selectedSlug.length > 0;

  const projectOptions = [
    ...runningProjects.map((p) => ({ value: p.id, label: `${p.name} (${p.primaryDomain})` })),
    { value: NEW_PROJECT_TARGET, label: "New project (separate Core)" },
  ];

  const createNow = async (starterBlueprint: string | undefined) => {
    setBusy(true);
    setError(null);
    try {
      if (localMode) {
        if (isSyncRunning()) throw new Error("Wait for Cloud sync to finish before creating a site.");
        const res = await desktop.createLocalSite({
          name: name.trim(),
          slug: slug || undefined,
          template: starterBlueprint || "blank",
        });
        store.toast(`Created ${res.name || name.trim()}`, "success");
        onClose();
        await store.loadSites().catch(() => undefined);
        await switchSite(res.slug);
        navigate("/");
        return;
      }
      if (creatingNewProject) {
        const { project } = await createCloudProject({
          name: name.trim(),
          slug: slug || undefined,
          starterBlueprint,
        });
        store.toast(`Setting up ${project.name || name.trim()}…`, "success");
        onClose();
        navigate("/sites");
      } else {
        const targetProj = runningProjects.find((p) => p.id === targetProjectId) ?? runningProjects[0]!;
        const { site } = await createCloudSite(targetProj.id, {
          name: name.trim(),
          slug: slug || undefined,
          starterBlueprint,
        });
        store.toast(`Created ${site.name || name.trim()}`, "success");
        onClose();
        if (cloud.activeProjectId !== targetProj.id) {
          await switchCloudProject(targetProj, site.slug);
        } else {
          await store.loadSites().catch(() => undefined);
          if (site.slug) {
            await switchSite(site.slug);
            navigate("/");
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "The site could not be created.");
      setBusy(false);
    }
  };

  const handleDetailsSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailsReady) return;
    if (startMode === "template") {
      setError(null);
      setStep("template");
      return;
    }
    await createNow(undefined);
  };

  const handleTemplateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!templateReady) return;
    await createNow(selectedSlug);
  };

  if (step === "template") {
    return (
      <Modal
        title="Choose a template"
        onClose={onClose}
        width={600}
        footer={
          <>
            <Button kind="ghost" onClick={() => setStep("details")} disabled={busy}>
              Back
            </Button>
            <Button kind="primary" type="submit" form="new-site-template" disabled={!templateReady} data-create-site="">
              {busy ? "Creating…" : "Create site"}
            </Button>
          </>
        }
      >
        <form id="new-site-template" className="fields new-site" onSubmit={(e) => void handleTemplateSubmit(e)} noValidate>
          {loadingTemplates ? (
            <p className="template-empty">Loading templates…</p>
          ) : templates.length === 0 ? (
            <p className="template-empty">No templates could be loaded right now. Go back to start from a blank site.</p>
          ) : (
            <div className="template-grid" role="radiogroup" aria-label="Templates">
              {templates.map((tpl) => {
                const selected = selectedSlug === tpl.slug;
                const credit = tpl.inspiredBy?.[0];
                const showDemo = hasExternalDemo(tpl);
                return (
                  <div
                    key={tpl.slug}
                    role="radio"
                    tabIndex={0}
                    aria-checked={selected}
                    className={cx("template-card", selected && "selected")}
                    onClick={() => setSelectedSlug(tpl.slug)}
                    onKeyDown={(e) => {
                      if (e.key === " " || e.key === "Enter") {
                        e.preventDefault();
                        setSelectedSlug(tpl.slug);
                      }
                    }}
                    data-template-card={tpl.slug}
                  >
                    <div className="template-card-head">
                      <span className="template-card-title">{tpl.name}</span>
                      {tpl.category && <span className="template-card-cat">{tpl.category}</span>}
                      <span className="template-card-check" aria-hidden="true">
                        <Icon name="check" size={12} />
                      </span>
                    </div>
                    <p className="template-card-summary">{tpl.summary}</p>
                    <div className="template-card-foot">
                      <span className="template-card-by">By {tpl.authorName || "OvertCMS"}</span>
                      <span className="template-card-links">
                        {credit && (
                          <a className="template-card-link" href={credit.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                            Inspired by {credit.name} ↗
                          </a>
                        )}
                        {showDemo && tpl.demoUrl && (
                          <a className="template-card-link" href={tpl.demoUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                            Live demo ↗
                          </a>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </form>
      </Modal>
    );
  }

  return (
    <Modal
      title="New site"
      onClose={onClose}
      width={420}
      footer={
        <>
          <Button kind="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" form="new-site" disabled={!detailsReady} data-create-site="">
            {busy ? "Creating…" : startMode === "template" ? "Next" : "Create site"}
          </Button>
        </>
      }
    >
      <form id="new-site" className="fields new-site" onSubmit={(e) => void handleDetailsSubmit(e)} noValidate>
        {!localMode && runningProjects.length > 1 && (
          <FieldShell label="Project" htmlFor="new-site-project" help="Choose which CMS engine hosts this site, or start a separate one.">
            <Select id="new-site-project" value={targetProjectId} options={projectOptions} onChange={setTargetProjectId} data-new-site-project="" />
          </FieldShell>
        )}
        <FieldShell label="Name" htmlFor="new-site-name">
          <input id="new-site-name" className="input" value={name} maxLength={120} autoFocus autoComplete="off" onChange={(e) => setName(e.target.value)} data-new-site-name="" />
        </FieldShell>
        <FieldShell label={creatingNewProject ? "Address" : "Slug"} htmlFor="new-site-slug" aside="Optional" error={slugError}>
          <div className="input-group">
            <input
              id="new-site-slug"
              className="input mono"
              value={slug}
              maxLength={48}
              autoComplete="off"
              spellCheck={false}
              placeholder={slugFromName(name)}
              onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
              data-new-site-slug=""
            />
            {base && <span className="input-suffix mono">.{base}</span>}
          </div>
        </FieldShell>
        <FieldShell label="Start from" htmlFor="new-site-starter">
          <Select id="new-site-starter" value={startMode} options={START_MODE_OPTIONS} onChange={setStartMode} data-new-site-starter="" />
        </FieldShell>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
