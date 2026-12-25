import type { PreviewPage } from "./checkout-preview.tsx";

export type HistoryState<T> = {
  past: T[];
  present: T;
  future: T[];
};

const MAX_HISTORY = 50;

export function createHistory<T>(initial: T): HistoryState<T> {
  return { past: [], present: initial, future: [] };
}

export function pushHistory<T>(state: HistoryState<T>, next: T): HistoryState<T> {
  if (Object.is(state.present, next)) return state;
  const past = [...state.past, state.present];
  return {
    past: past.length > MAX_HISTORY ? past.slice(past.length - MAX_HISTORY) : past,
    present: next,
    future: [],
  };
}

export function undoHistory<T>(state: HistoryState<T>): HistoryState<T> {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1] as T;
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future],
  };
}

export function redoHistory<T>(state: HistoryState<T>): HistoryState<T> {
  if (state.future.length === 0) return state;
  const next = state.future[0] as T;
  return {
    past: [...state.past, state.present],
    present: next,
    future: state.future.slice(1),
  };
}

export function parseInitialPreviewPage(raw: string | undefined): PreviewPage {
  switch ((raw ?? "").toLowerCase().trim()) {
    case "thank-you":
    case "thank_you":
    case "thank you":
      return "Thank you";
    case "order-status":
    case "order_status":
    case "order status":
      return "Order status";
    case "email":
      return "Email";
    default:
      return "Checkout";
  }
}
