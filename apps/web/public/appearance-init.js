// Paints the theme and density chosen in Settings > Appearance before the first
// frame. The app's bundle is a module, which runs after the page has been
// drawn once: without this a light or compact device would show the dark
// default first and switch when core/appearance-preferences.ts applies the
// stored choice. This is a classic script in the head (the CSP allows only
// the app's own files), so it blocks that first draw. Keep it in step with
// AppearancePreferences and applyAppearance there: the same key, the same
// per-field fallbacks and the same palette colours.
(() => {
  let theme = "dark";
  let density = "comfortable";
  try {
    const stored = JSON.parse(localStorage.getItem("omp-remote.appearance"));
    if (stored.theme === "light" || stored.theme === "system")
      theme = stored.theme;
    if (stored.density === "compact") density = "compact";
  } catch {
    // No stored choice, denied storage or malformed JSON: the defaults.
  }
  const light =
    theme === "light" ||
    (theme === "system" && matchMedia("(prefers-color-scheme: light)").matches);
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.density = density;
  const meta = (name, content) => {
    const tag = document.head.querySelector(`meta[name="${name}"]`);
    if (tag) tag.content = content;
  };
  meta("theme-color", light ? "#f7f5f0" : "#000000");
  meta("color-scheme", light ? "light" : "dark");
})();
