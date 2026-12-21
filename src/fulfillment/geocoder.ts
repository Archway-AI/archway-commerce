// The geocoder port: turns a postcode into a point, for radius delivery zones. No geocoding service is called anywhere in this repository; a real
// adapter (a postcode database, a maps API) would implement GeocoderPort and be set at start-up with setGeocoder. The stub knows the points it is given.
export type GeoPoint = { lat: number; lng: number };
export type GeocodeQuery = { country: string; postcode: string };

export interface GeocoderPort {
  /** The point for a postcode, or null when the adapter does not know it. */
  locate(query: GeocodeQuery): Promise<GeoPoint | null>;
}

export const normalizePostcode = (postcode: string) => postcode.replace(/[\s-]+/g, "").toUpperCase();
const key = (q: GeocodeQuery) => `${q.country.toUpperCase()}:${normalizePostcode(q.postcode)}`;

export class StubGeocoder implements GeocoderPort {
  readonly points = new Map<string, GeoPoint>();
  calls = 0;
  /** Teaches the stub a postcode. */
  set(country: string, postcode: string, point: GeoPoint): this {
    this.points.set(key({ country, postcode }), point);
    return this;
  }
  async locate(query: GeocodeQuery): Promise<GeoPoint | null> {
    this.calls++;
    return this.points.get(key(query)) ?? null;
  }
}

let current: GeocoderPort = new StubGeocoder();
export const geocoder = (): GeocoderPort => current;
/** Replaces the adapter (start-up, or a test). Returns the one it replaced. */
export function setGeocoder(port: GeocoderPort): GeocoderPort {
  const before = current;
  current = port;
  return before;
}

/** Great-circle distance in kilometres (haversine). */
export function distanceKm(a: GeoPoint, b: GeoPoint): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}
