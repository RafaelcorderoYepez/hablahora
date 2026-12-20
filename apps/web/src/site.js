// Lo único que necesita la página: el menú del teléfono.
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
