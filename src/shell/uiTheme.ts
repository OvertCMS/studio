/**
 * Studio's own look: Light, Dark or System (the default, following the operating system as it
 * changes). public/theme-boot.js applies the same choice before the first paint.
 */
export type UiTheme = "light" | "dark" | "system";

const KEY = "studio:ui-theme";

export function uiTheme(): UiTheme {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

const systemDark = () => typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;

function apply() {
  const pref = uiTheme();
  document.documentElement.dataset.ui = (pref === "system" ? systemDark() : pref === "dark") ? "dark" : "light";
}

export function setUiTheme(theme: UiTheme) {
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // Not stored; this page only.
    document.documentElement.dataset.ui = theme === "system" ? (systemDark() ? "dark" : "light") : theme;
    return;
  }
  apply();
}

/** On System, follows the operating system's light and dark as they change. Call once. */
export function followSystemTheme() {
  if (typeof matchMedia !== "function") return;
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (uiTheme() === "system") apply();
  });
  // Another tab changed the choice.
  window.addEventListener("storage", (e) => {
    if (e.key === KEY || e.key === null) apply();
  });
}
