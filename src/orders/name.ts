/** Orders placed before configurable names used the numeric order number prefixed by "#". */
export const displayOrderName = (order: { number: number; displayName?: string | null }): string =>
  order.displayName ?? `#${order.number}`;
