/** The frame and the settings menu can unmount across a navigation. Keep the pending focus request across layouts. */
let choice: { at: number; link: Element | null } = { at: 0, link: null };

export function markSettingsChoice(link: Element | null = null) {
  choice = { at: Date.now(), link };
}

export function clearSettingsChoice() {
  choice = { at: 0, link: null };
}

export const lastSettingsChoice = () => choice;
