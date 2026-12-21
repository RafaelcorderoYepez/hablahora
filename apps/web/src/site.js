// Lo que necesita la página: el menú del teléfono y saber si el chat de la demo responde.
const button = document.getElementById("menu-button");
const menu = document.getElementById("menu");
if (button && menu) {
  const set = (open) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", () => set(menu.hidden));
  menu.addEventListener("click", (e) => {
    if (e.target instanceof HTMLAnchorElement) set(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      set(false);
      button.focus();
    }
  });
}

// El chat vive en otro servidor y puede estar apagado (p. ej. Render suspendido). La página sale con
// los botones hacia el chat; si no responde o está desactivado, pasan a pedir la demo por correo.
// Los textos de ambos casos están en el HTML de cada idioma (data-demo, data-chat-on/off).
const CHAT = "https://chat.hablahora.cl/api/chat/hablahora";

function withoutChat() {
  for (const link of document.querySelectorAll("a[data-demo]")) {
    link.href = link.dataset.demoHref;
    link.textContent = link.dataset.demo;
    link.removeAttribute("target");
    link.removeAttribute("rel");
  }
  for (const el of document.querySelectorAll("[data-chat-on]")) el.hidden = true;
  for (const el of document.querySelectorAll("[data-chat-off]")) el.hidden = false;
}

if (document.querySelector("a[data-demo]")) {
  fetch(CHAT, { signal: AbortSignal.timeout(8000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      if (!info?.available) withoutChat();
    })
    .catch(withoutChat);
}
