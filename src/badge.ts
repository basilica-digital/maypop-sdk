import { mountMaypopBadge } from "./shell-badge";

(() => {
  const script = document.currentScript;
  const href = script?.dataset.maypopBadge ?? "";
  const mount = () => mountMaypopBadge(window, { href, zIndex: 2147483646 });
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
})();
