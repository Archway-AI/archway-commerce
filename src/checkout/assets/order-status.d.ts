// Types for order-status.js, which the browser loads as it is; the tests import it.
export type OrderStatus = { state: string; orderNumber?: number };
export function delayAfter(attempt: number): number;
export function settled(state: string): boolean;
export function fetchStatus(sessionId: string): Promise<OrderStatus>;
export function pollOrderStatus(sessionId: string, options?: { onState?: (answer: OrderStatus) => void; stop?: (state: string) => boolean; deadlineMs?: number }): Promise<OrderStatus & { timedOut: boolean }>;
