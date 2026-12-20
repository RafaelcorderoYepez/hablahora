// Modo claro u oscuro según el del dispositivo, antes de pintar (sin parpadeo). Archivo aparte: la CSP no admite scripts en línea.
(function () {
  var q = window.matchMedia("(prefers-color-scheme: dark)");
  function apply() {
    document.documentElement.classList.toggle("dark", q.matches);
  }
  apply();
  if (q.addEventListener) q.addEventListener("change", apply);
})();
