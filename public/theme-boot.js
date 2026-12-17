// Studio's light or dark interface, set before the first paint (no flash). A file rather than an
// inline script, so the Content-Security-Policy can say script-src 'self'.
try {
  var saved = localStorage.getItem("studio:ui-theme");
  var dark = saved ? saved === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.ui = dark ? "dark" : "light";
} catch (e) {}
