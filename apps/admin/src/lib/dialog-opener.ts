/**
 * The element a dialog gives focus back to when it closes: the one focused as it opened. A dialog opened from a menu item is opened by the
 * menu's button, since the item is gone once the menu closes. Null when nothing was focused (the page itself).
 */
export function dialogOpener(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  const menu = active?.closest<HTMLElement>('[role="menu"]');
  const menuButton = menu?.id ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`) : null;
  return menuButton ?? active;
}
