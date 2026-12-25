/**
 * When the person last chose a settings page or the way back to one, and the link in the title bar or menu they used. Users and permissions and
 * Approvals open under their own layout, which mounts a second settings list, so this is not a ref.
 */
let choice: { at: number; link: Element | null } = { at: 0, link: null };

export function markSettingsChoice(link: Element | null = null) {
  choice = { at: Date.now(), link };
}

export function clearSettingsChoice() {
  choice = { at: 0, link: null };
}

export const lastSettingsChoice = () => choice;
