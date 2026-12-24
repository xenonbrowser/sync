// Applies the stored theme before the first paint; src/theme.ts owns it after that.
// A separate file because the content-security-policy allows no inline script.
try {
  if (localStorage.getItem("xenonsync.theme") === "light") document.documentElement.dataset.xnTheme = "light";
} catch {
  // Storage unavailable: keep the default theme.
}
