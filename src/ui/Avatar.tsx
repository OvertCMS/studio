/**
 * A person as Claude Code draws one: a coloured circle with one white initial, the colour derived
 * from the name (or given, as Core's presence does). Every colour keeps the white initial at AA.
 */
import { mediaSrc } from "../lib/api";

export const AVATAR_COLORS = ["#d6336c", "#ae3ec9", "#7048e8", "#4263eb", "#1971c2", "#0b7285", "#237a3a", "#b4530a", "#c92a2a", "#5f3dc4"] as const;

/** The same name always gets the same colour. */
export function avatarColor(name: string): string {
  let h = 0;
  for (const ch of name.trim().toLowerCase()) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

/** One initial: the first letter or digit of the name (or the email). */
export function initialOf(name: string): string {
  const m = name.trim().match(/[\p{L}\p{N}]/u);
  return (m?.[0] ?? "?").toUpperCase();
}

/** A colour from Core when it is a plain hex colour, else one from the name. */
function colorFor(name: string, color?: string): string {
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color : avatarColor(name);
}

export function Avatar({ name, size = 20, color, assetId, className }: { name: string; size?: number; color?: string; assetId?: string | null; className?: string }) {
  const style = { width: size, height: size, fontSize: Math.round(size * 0.5), background: colorFor(name, color) };
  if (assetId) return <img className={`avatar${className ? ` ${className}` : ""}`} src={mediaSrc(assetId)} alt="" style={{ width: size, height: size }} aria-hidden="true" />;
  return (
    <span className={`avatar${className ? ` ${className}` : ""}`} style={style} aria-hidden="true">
      {initialOf(name)}
    </span>
  );
}
