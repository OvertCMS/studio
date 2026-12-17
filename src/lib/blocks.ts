/**
 * Blocks (and navigation items): list items with a `type` that picks one of the field's variants.
 * The schema gives their names, help and fields; the canvas manifest may add an icon, a
 * description, the content a new block starts with and what an empty one needs.
 */
import { variantFields, variantsOf, type SiteModel } from "./model";
import type { Data, Field, Schema, Variant } from "./types";

export { variantFields, variantsOf };

/** A Studio icon name for a variant: the manifest's, else a guess from its type. */
export function variantIcon(model: SiteModel, type: string, nav = false): string {
  const hint = nav ? model.variant(type) : model.block(type);
  if (hint.icon) return hint.icon;
  const t = type.toLowerCase();
  if (/hero|intro|header|profile/.test(t)) return "user";
  if (/text|prose|body|rich/.test(t)) return "text";
  if (/photo|gallery/.test(t)) return "camera";
  if (/image|picture|media/.test(t)) return "image";
  if (/video/.test(t)) return "video";
  if (/link|social/.test(t)) return "link";
  if (/post|blog|writing|archive/.test(t)) return "pen";
  if (/project|code/.test(t)) return "code";
  if (/contact|mail/.test(t)) return "mail";
  if (/timeline|milestone/.test(t)) return "flag";
  if (/experience|work|job/.test(t)) return "briefcase";
  if (/row|table|ledger/.test(t)) return "table";
  if (/divider|separator|spacer/.test(t)) return "minus";
  if (/theme|toggle/.test(t)) return "sun";
  if (/page/.test(t)) return "pages";
  if (/skill|tag/.test(t)) return "spark";
  return nav ? "link" : "layers";
}

/** A variant's display name: the manifest's label, else the schema's. */
export function variantLabel(model: SiteModel, variant: Variant | undefined, type: string, nav = false): string {
  const hint = nav ? model.variant(type) : model.block(type);
  return hint.label ?? variant?.label ?? type.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** The value a field starts with in a new item: its schema default, if any. */
function defaultsFrom(fields: Field[]): Data {
  const out: Data = {};
  for (const f of fields) if (f.defaultValue !== undefined && f.defaultValue !== null) out[f.key] = structuredClone(f.defaultValue);
  return out;
}

/** A new block of a type, with the content the manifest says it starts with. */
export function defaultBlock(schema: Schema, model: SiteModel, variants: Variant[], type: string, nav = false): Data {
  const variant = variants.find((v) => v.type === type);
  const fields = variantFields(schema, variant);
  const hint = nav ? model.variant(type) : model.block(type);
  const base: Data = { type, ...defaultsFrom(fields), ...(hint.defaults ? structuredClone(hint.defaults) : {}) };
  if (fields.some((f) => f.key === "hidden" && f.type === "boolean") && base.hidden === undefined) base.hidden = false;
  return base;
}

/** A block's name in Layers: its type, then its own heading or title when it has one. */
export function blockName(model: SiteModel, variants: Variant[], block: Data, nav = false): { type: string; title?: string } {
  const type = String(block.type ?? "");
  const variant = variants.find((v) => v.type === type);
  let title: string | undefined;
  for (const k of ["heading", "title", "label", "name", "badge", "text"]) {
    const v = block[k];
    if (typeof v === "string" && v.trim()) {
      title = v.trim().slice(0, 60);
      break;
    }
  }
  return { type: variantLabel(model, variant, type, nav), title };
}

/** True when a list item looks like a variant item. */

const PROSE = new Set(["string", "text", "markdown", "richtext", "rich_text", "richText"]);
const NOT_PROSE = /(^|_)(slug|url|href|anchor|id|icon|color|colour|format|style|layout|variant|size|align)$/;

/** A line of what the block says: its first prose field, never a setting such as a format or a colour. */
export function summary(block: Data, fields: Field[]): string {
  for (const f of fields) {
    if (["type", "heading", "title"].includes(f.key) || !PROSE.has(f.type) || NOT_PROSE.test(f.key) || f.constraints?.options?.length) continue;
    const v = block[f.key];
    if (typeof v === "string" && v.trim()) return v.replace(/<[^>]*>/g, " ").replace(/[#*_`>[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 140);
  }
  return "";
}
