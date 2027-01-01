/**
 * Whether two saved pins are the same spot. Coordinates are kept as text, and
 * "35.1" and "35.10" are one place: only a pin that moved loses its readings
 * and is looked up again.
 */
interface Pin {
  latitude: string | null;
  longitude: string | null;
}

const sameCoordinate = (a: string | null, b: string | null): boolean => (a === null || b === null ? a === b : Number(a) === Number(b));

export const samePin = (a: Pin, b: Pin): boolean => sameCoordinate(a.latitude, b.latitude) && sameCoordinate(a.longitude, b.longitude);
