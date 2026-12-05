/**
 * Parcel-shaped polygons for the setback-envelope tests: [longitude, latitude]
 * rings a subdivider would actually draw, sized in tens to hundreds of metres.
 * All coordinates are synthetic.
 */
import type { Position } from "geojson";

/** A four-sided tract, slightly out of square, about 190 m × 220 m. */
export const CONVEX: Position[][] = [
  [
    [-97.7431, 30.2672],
    [-97.7411, 30.2671],
    [-97.741, 30.2691],
    [-97.7432, 30.2692],
    [-97.7431, 30.2672],
  ],
];

/** An L-shaped tract: a 290 m × 220 m block with its north-east quarter cut out. */
export const CONCAVE: Position[][] = [
  [
    [-97.75, 30.3],
    [-97.747, 30.3],
    [-97.747, 30.301],
    [-97.7485, 30.301],
    [-97.7485, 30.302],
    [-97.75, 30.302],
    [-97.75, 30.3],
  ],
];

/** A square tract about 385 m on a side with an excluded pond in the middle. */
export const WITH_HOLE: Position[][] = [
  [
    [-96.804, 32.78],
    [-96.8, 32.78],
    [-96.8, 32.7835],
    [-96.804, 32.7835],
    [-96.804, 32.78],
  ],
  [
    [-96.8025, 32.7814],
    [-96.8025, 32.7821],
    [-96.8015, 32.7821],
    [-96.8015, 32.7814],
    [-96.8025, 32.7814],
  ],
];

/** A town lot about 19 m × 22 m — smaller than twice a 40 ft setback. */
export const TINY: Position[][] = [
  [
    [-97.0, 32.0],
    [-96.9998, 32.0],
    [-96.9998, 32.0002],
    [-97.0, 32.0002],
    [-97.0, 32.0],
  ],
];

/** A dumbbell: two blocks joined by a neck about 20 m wide, which a setback pinches off. */
export const DUMBBELL: Position[][] = [
  [
    [-98.0, 31.0],
    [-97.998, 31.0],
    [-97.998, 31.0009],
    [-97.9979, 31.0009],
    [-97.9979, 31.0],
    [-97.996, 31.0],
    [-97.996, 31.002],
    [-97.9979, 31.002],
    [-97.9979, 31.0011],
    [-97.998, 31.0011],
    [-97.998, 31.002],
    [-98.0, 31.002],
    [-98.0, 31.0],
  ],
];

/** A bow-tie: the outline crosses itself. */
export const BOW_TIE: Position[][] = [
  [
    [-97.0, 32.0],
    [-96.998, 32.002],
    [-96.998, 32.0],
    [-97.0, 32.002],
    [-97.0, 32.0],
  ],
];

/** Two triangles that meet at a single shared vertex: the outline touches itself. */
export const PINCHED: Position[][] = [
  [
    [-97.0, 32.0],
    [-96.999, 32.001],
    [-96.998, 32.0],
    [-96.998, 32.002],
    [-96.999, 32.001],
    [-97.0, 32.002],
    [-97.0, 32.0],
  ],
];

/** A square whose outline runs out along a spike and straight back. */
export const SPIKE: Position[][] = [
  [
    [-97.0, 32.0],
    [-96.998, 32.0],
    [-96.998, 32.001],
    [-96.997, 32.001],
    [-96.998, 32.001],
    [-96.998, 32.002],
    [-97.0, 32.002],
    [-97.0, 32.0],
  ],
];

/** A square with a hole whose corner sits on the outer ring. */
export const HOLE_TOUCHES_SHELL: Position[][] = [
  [
    [-97.0, 32.0],
    [-96.996, 32.0],
    [-96.996, 32.004],
    [-97.0, 32.004],
    [-97.0, 32.0],
  ],
  [
    [-97.0, 32.002],
    [-96.999, 32.001],
    [-96.999, 32.003],
    [-97.0, 32.002],
  ],
];

/** An axis-aligned rectangle ring from its south-west and north-east corners. */
export function rect(west: number, south: number, east: number, north: number): Position[][] {
  return [
    [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ],
  ];
}
