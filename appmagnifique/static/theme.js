"use strict";
(() => {
  const key = "appmagnifique.theme";
  let theme = "light";
  try { if (localStorage.getItem(key) === "dark") theme = "dark"; } catch {}
  const apply = () => {
    document.documentElement.dataset.bsTheme = theme;
    const button = document.getElementById("theme-toggle");
    if (button) {
      button.setAttribute("aria-pressed", String(theme === "dark"));
      button.classList.toggle("active", theme === "dark");
    }
    const logo = document.querySelector(".brand-logo");
    if (logo) logo.src = theme === "dark" ? "/logo-dark.svg" : "/logo.svg";
  };
  apply();
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.getElementById("theme-toggle").addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      apply();
      try { localStorage.setItem(key, theme); } catch {}
    });
  });
})();
