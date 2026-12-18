/**
 * New site (OvertCMS Cloud only):
 * - When the account already has a running Project (Core engine), creates an isolated site directly
 *   inside that Core via `POST /v1/studio/projects/{projectId}/sites` (instant, no new container).
 * - When the account has 0 Projects yet (or chooses "New project"), creates a new Core project via
 *   `POST /v1/studio/projects`.
 */
import { useEffect, useState } from "react";
import { createCloudProject, createCloudSite, loadStudioTemplates, useCloud, type CloudStudioTemplate } from "../lib/cloud";
import { store } from "../lib/store";
import { navigate } from "../router";
import { Button, FieldShell, Modal } from "../ui/controls";
import { Select, type SelectOption } from "../ui/Select";
import { switchCloudProject } from "./cloudSession";
import { switchSite } from "./site";

const BLANK_STARTER = "blank";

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

export function NewSiteDialog({ onClose }: { onClose: () => void }) {
  const cloud = useCloud();
  const runningProjects = cloud.projects.filter((p) => p.status === "running");
  const defaultTarget = cloud.activeProjectId && runningProjects.some((p) => p.id === cloud.activeProjectId) ? cloud.activeProjectId : (runningProjects[0]?.id ?? NEW_PROJECT_TARGET);
  const [targetProjectId, setTargetProjectId] = useState<string>(defaultTarget);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [starter, setStarter] = useState<string>(BLANK_STARTER);
  const [templates, setTemplates] = useState<CloudStudioTemplate[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    loadStudioTemplates()
      .then((items) => {
        if (alive) setTemplates(items);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const starterOptions: SelectOption<string>[] = [
    { value: BLANK_STARTER, label: "Blank" },
    ...templates.map((tpl) => ({
      value: tpl.slug,
      label: tpl.name,
      meta: tpl.category || undefined,
    })),
  ];
  const selectedTemplate = templates.find((tpl) => tpl.slug === starter) ?? null;

  const creatingNewProject = targetProjectId === NEW_PROJECT_TARGET || runningProjects.length === 0;
  const base = creatingNewProject ? baseDomain(cloud.projects) : null;
  const slugError = slug && !SLUG_RULE.test(slug) ? "3 to 48 lower-case letters, digits or hyphens, starting and ending with a letter or digit." : undefined;
  const ready = name.trim().length > 0 && !slugError && !busy;

  const projectOptions = [
    ...runningProjects.map((p) => ({ value: p.id, label: `${p.name} (${p.primaryDomain})` })),
    { value: NEW_PROJECT_TARGET, label: "New project (separate Core)" },
  ];

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      if (creatingNewProject) {
        const { project } = await createCloudProject({
          name: name.trim(),
          slug: slug || undefined,
          starterBlueprint: starter === BLANK_STARTER ? undefined : starter,
        });
        store.toast(`Setting up ${project.name || name.trim()}…`, "success");
        onClose();
        navigate("/sites");
      } else {
        const targetProj = runningProjects.find((p) => p.id === targetProjectId) ?? runningProjects[0]!;
        const { site } = await createCloudSite(targetProj.id, {
          name: name.trim(),
          slug: slug || undefined,
          starterBlueprint: starter === BLANK_STARTER ? undefined : starter,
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
          <Button kind="primary" type="submit" form="new-site" disabled={!ready} data-create-site="">
            {busy ? "Creating…" : "Create site"}
          </Button>
        </>
      }
    >
      <form id="new-site" className="fields new-site" onSubmit={(e) => void submit(e)} noValidate>
        {runningProjects.length > 1 && (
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
        <FieldShell
          label="Start from"
          htmlFor="new-site-starter"
          help={selectedTemplate ? selectedTemplate.summary : "Start with an empty workspace or scaffold a ready-to-edit Astro template from OvertCMS/templates."}
          aside={
            selectedTemplate?.demoUrl ? (
              <a className="link-btn" href={selectedTemplate.demoUrl} target="_blank" rel="noopener noreferrer">
                Preview demo ↗
              </a>
            ) : undefined
          }
        >
          <Select id="new-site-starter" value={starter} options={starterOptions} onChange={setStarter} data-new-site-starter="" />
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
