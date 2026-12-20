/**
 * How much larger than Claude Code's measured sizes Studio draws its interface (tokens.css says
 * which): 8%, for a calmer, easier-to-click interface. The style sheets carry it in their pixel
 * sizes; what is sized in code (icons, avatars, dialog widths) goes through `scaled`.
 */
export const UI_SCALE = 1.08;

/** A size given at the measured scale, drawn at Studio's: whole pixels, so lines stay crisp. */
export const scaled = (px: number) => Math.round(px * UI_SCALE);
