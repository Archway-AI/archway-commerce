// The stub carrier: keeps scripted events in memory and calls no one. For tests and local development.
import { CarrierPortError } from "./carrier-port.ts";
import type { CarrierEvent, CarrierTrackingPort } from "./carrier-port.ts";

export class StubCarrierTracking implements CarrierTrackingPort {
  readonly events = new Map<string, CarrierEvent[]>();
  calls = 0;
  /** Makes the next `track` fail, as a carrier that is down or throttling does. */
  failNext: CarrierPortError | null = null;
  readonly carrier: string;
  constructor(carrier = "stub") { this.carrier = carrier; }

  /** What the carrier will report for a number from now on (replacing what it said before). */
  script(trackingNumber: string, events: CarrierEvent[]): void {
    this.events.set(trackingNumber.replace(/\s+/g, "").toUpperCase(), [...events].sort((a, b) => a.happenedAt.getTime() - b.happenedAt.getTime()));
  }

  async track(trackingNumber: string, opts: { since?: Date } = {}): Promise<CarrierEvent[]> {
    this.calls++;
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    const all = this.events.get(trackingNumber.replace(/\s+/g, "").toUpperCase()) ?? [];
    return all.filter((e) => !opts.since || e.happenedAt > opts.since).map((e) => ({ ...e }));
  }
}
