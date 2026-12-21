export function isEmail(value: unknown): boolean;
export function problem(key: string, value: unknown, opts?: { required?: boolean; pattern?: string }): string;
export function deliveryProblems(values: Record<string, string>, required: string[], patterns?: Record<string, string>): Record<string, string>;
export function stripeAddress(values: Record<string, string>): { name: string; address: { country: string; line1?: string; line2?: string; city?: string; postal_code?: string; state?: string } };
export function phoneOf(values: Record<string, string>): string | null;
