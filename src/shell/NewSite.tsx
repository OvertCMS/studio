/**
 * New site (OvertCMS Cloud only): a name, an optional address slug and a starter, then
 * `POST /v1/studio/projects` (lib/cloud.ts). The new site appears on All sites while Cloud sets it
 * up, and opens from there once it is running.
 */
import { useState } from "react";
import { createCloudProject, useCloud } from "../lib/cloud";
import { store } from "../lib/store";
import { navigate } from "../router";
import { Button, FieldShell, Modal } from "../ui/controls";
import { Select } from "../ui/Select";

type Starter = "blank" | "editorial-blog" | "docs-hub" | "company-marketing";

const STARTERS: { value: Starter; label: string }[] = [
  { value: "blank", label: "Blank" },
  { value: "editorial-blog", label: "Editorial blog" },
  { value: "docs-hub", label: "Docs hub" },
  { value: "company-marketing", label: "Company marketing" },
];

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
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [starter, setStarter] = useState<Starter>("blank");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = baseDomain(cloud.projects);
  const slugError = slug && !SLUG_RULE.test(slug) ? "3 to 48 lower-case letters, digits or hyphens, starting and ending with a letter or digit." : undefined;
  const ready = name.trim().length > 0 && !slugError && !busy;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const { project } = await createCloudProject({ name: name.trim(), slug: slug || undefined, starterBlueprint: starter === "blank" ? undefined : starter });
      store.toast(`Setting up ${project.name || name.trim()}…`, "success");
      onClose();
      navigate("/sites");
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
        <FieldShell label="Name" htmlFor="new-site-name">
          <input id="new-site-name" className="input" value={name} maxLength={120} autoFocus autoComplete="off" onChange={(e) => setName(e.target.value)} data-new-site-name="" />
        </FieldShell>
        <FieldShell label="Address" htmlFor="new-site-slug" aside="Optional" error={slugError}>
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
          <Select id="new-site-starter" value={starter} options={STARTERS} onChange={setStarter} data-new-site-starter="" />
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
