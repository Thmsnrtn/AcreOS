/** How a rental inspection is named and what it can say about a room. */
import type { InspectionKind } from "../schema/rental";

export const INSPECTION_KIND_NAMES: Record<InspectionKind, string> = {
  move_in: "Move-in inspection",
  move_out: "Move-out inspection",
  annual: "Yearly inspection",
  drive_by: "Drive-by check",
};

export const ROOM_CONDITIONS = ["excellent", "good", "fair", "damaged"] as const;
export type RoomCondition = (typeof ROOM_CONDITIONS)[number];

export const ROOM_CONDITION_NAMES: Record<RoomCondition, string> = {
  excellent: "Excellent",
  good: "Good",
  fair: "Fair",
  damaged: "Damaged",
};

export interface InspectedRoom {
  area: string;
  condition: RoomCondition;
  notes?: string;
}
