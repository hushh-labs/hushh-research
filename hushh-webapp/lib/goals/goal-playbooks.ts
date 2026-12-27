import type { GoalZoneId } from "./goal-model";

export type ClientGoalZone = {
  id: GoalZoneId;
  label: string;
};

export const GOAL_ZONES: readonly ClientGoalZone[] = [
  { id: "health", label: "Health & Fitness" },
  { id: "career", label: "Career" },
  { id: "money", label: "Money & Finance" },
  { id: "learning", label: "Learning & Skills" },
  { id: "relationships", label: "Relationships" },
  { id: "family", label: "Family" },
  { id: "travel", label: "Travel" },
  { id: "home", label: "Home & Living" },
  { id: "creativity", label: "Creativity" },
  { id: "mind", label: "Mind & Wellbeing" },
];

const ZONE_MAP = new Map<GoalZoneId, ClientGoalZone>(GOAL_ZONES.map((zone) => [zone.id, zone]));

export function getGoalZone(zoneId: GoalZoneId | null | undefined): ClientGoalZone | null {
  if (!zoneId) return null;
  return ZONE_MAP.get(zoneId) ?? null;
}
