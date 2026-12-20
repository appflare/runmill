// Set the dark class before the first paint, so the page never flashes the
// wrong theme. A file rather than an inline script, so the dashboard's CSP can
// allow scripts from its own origin only.
(() => {
  var stored = localStorage.getItem("runmill:theme");
  var isDark = stored ? stored === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (isDark) document.documentElement.classList.add("dark");
})();
