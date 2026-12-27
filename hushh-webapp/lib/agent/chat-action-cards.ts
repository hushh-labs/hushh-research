import { readFileScheduleProposal, type FileScheduleProposal } from "@/lib/agent/file-schedule-proposal";
import {
  readPodScheduleControl,
  readPodScheduleProposal,
  type PodScheduleReview,
} from "@/lib/agent/pod-schedule-proposal";
import { sameGoalTitle } from "@/lib/goals/goal-model";
import {
  readGoalChatProposal,
  type GoalPlanProposal,
  type GoalWorkspaceOffer,
} from "@/lib/goals/goal-plan-proposal";

/** An answer holds one goal and one schedule, and every app action and email it prepared. */
export type ChatActionCardGroup = "goal" | "schedule" | "app" | "mail";

export type ChatAppDirective = {
  id: string;
  kind: "action" | "confirm_action" | "navigate";
  payload: Record<string, unknown>;
};

/**
 * What a saved-goals card keeps. Finishing a task by itself belongs to the live reply that
 * asked, never to the card, so no stopped, saved or restored card can carry it.
 */
export type SavedGoalsOffer = Omit<GoalWorkspaceOffer["workspace"], "runsNow"> & { runsNow?: never };

export function savedGoalsOffer({ runsNow: _live, ...offer }: GoalWorkspaceOffer["workspace"]): SavedGoalsOffer {
  return offer;
}

/**
 * A card One offered that still waits on the owner. It lives on its own message, live and
 * after a reload, until the owner acts on it. `unavailable` means One offered a card this
 * app cannot show, so the answer never points at nothing.
 */
export type ChatActionCard = { id: string } & (
  | { kind: "goal"; proposal: GoalPlanProposal }
  | { kind: "saved_goals"; offer: SavedGoalsOffer }
  | { kind: "schedule"; proposal: FileScheduleProposal | PodScheduleReview }
  | { kind: "record"; names: string[] }
  | { kind: "app"; directive: ChatAppDirective }
  | { kind: "unavailable"; of: ChatActionCardGroup }
);

/** Far more than one reply prepares, so a damaged record can never flood the chat. */
const MAX_CARDS = 16;
const CARD_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const DRAFT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const GROUP_BY_TOOL: Readonly<Record<string, ChatActionCardGroup>> = {
  propose_goal_plan: "goal",
  review_saved_goal_workspace: "goal",
  propose_pod_schedule: "schedule",
  review_pod_schedule_control: "schedule",
  propose_file_schedule: "schedule",
  app_action: "app",
  mail_draft: "mail",
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The id a goal or a scheduled run is saved under, so one card can never save twice. */
export function readActionCardId(value: unknown): string | undefined {
  return typeof value === "string" && DRAFT_ID.test(value) ? value : undefined;
}

function readAppDirective(value: unknown): ChatAppDirective | null {
  const directive = record(value);
  const payload = record(directive?.payload);
  const kind = directive?.kind;
  if (!payload || typeof directive?.id !== "string" || !CARD_ID.test(directive.id) ||
    (kind !== "action" && kind !== "confirm_action" && kind !== "navigate")) return null;
  return { id: directive.id, kind, payload };
}

/** One card from the encrypted chat. Anything unreadable becomes `unavailable`, never silence. */
function readActionCard(value: unknown): ChatActionCard | null {
  const entry = record(value);
  if (!entry || typeof entry.id !== "string" || !CARD_ID.test(entry.id) || typeof entry.tool !== "string") return null;
  const { id, tool, payload } = entry;
  if (tool === "app_record") {
    const names = record(payload)?.names;
    if (!Array.isArray(names) || names.length > 10 || !names.every(name => typeof name === "string")) return null;
    return { id, kind: "record", names };
  }
  const of = GROUP_BY_TOOL[tool];
  if (!of) return null;
  if (of === "app") {
    const directive = readAppDirective(payload);
    return directive ? { id, kind: "app", directive } : { id, kind: "unavailable", of };
  }
  if (readActionCardId(id) && of !== "mail") {
    if (tool === "propose_goal_plan" || tool === "review_saved_goal_workspace") {
      const proposal = readGoalChatProposal(tool, payload);
      if (proposal && "workspace" in proposal) {
        return { id, kind: "saved_goals", offer: savedGoalsOffer(proposal.workspace) };
      }
      // A direct save writes only from its own live turn. History never saves.
      if (proposal && !("directDraftId" in proposal)) return { id, kind: "goal", proposal };
    } else {
      const proposal = tool === "propose_file_schedule" ? readFileScheduleProposal(tool, payload)
        : tool === "review_pod_schedule_control" ? readPodScheduleControl(payload)
        : readPodScheduleProposal(payload);
      if (proposal) return { id, kind: "schedule", proposal };
    }
  }
  return { id, kind: "unavailable", of };
}

export function readActionCards(value: unknown): ChatActionCard[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_CARDS).map(readActionCard).filter((card): card is ChatActionCard => card !== null);
}

export function actionCardGroup(card: ChatActionCard): ChatActionCardGroup {
  if (card.kind === "record") return "app";
  if (card.kind === "unavailable") return card.of;
  return card.kind === "saved_goals" ? "goal" : card.kind;
}

/** One answer can prepare several of these, and each is told apart by its own id. */
export function holdsSeveral(card: ChatActionCard): boolean {
  const group = actionCardGroup(card);
  return group === "app" || group === "mail";
}

/** Add a card, or put its newer version in place of the earlier one. */
export function putActionCard(
  cards: readonly ChatActionCard[] | undefined, card: ChatActionCard,
): ChatActionCard[] {
  if (holdsSeveral(card)) {
    return cards?.some(held => held.id === card.id)
      ? cards.map(held => held.id === card.id ? card : held) : [...(cards ?? []), card];
  }
  return [...(cards ?? []).filter(held => actionCardGroup(held) !== actionCardGroup(card)), card];
}

/** Take a finished card off its message. Undefined when nothing is left, so an empty list never counts as content. */
export function withoutActionCard(
  cards: readonly ChatActionCard[] | undefined, id: string,
): ChatActionCard[] | undefined {
  const left = (cards ?? []).filter(card => card.id !== id);
  return left.length ? left : undefined;
}

export function actionCardOf<Kind extends ChatActionCard["kind"]>(
  message: { actionCards?: readonly ChatActionCard[] } | undefined, kind: Kind,
): Extract<ChatActionCard, { kind: Kind }> | undefined {
  return message?.actionCards?.find(
    (card): card is Extract<ChatActionCard, { kind: Kind }> => card.kind === kind);
}

/**
 * Drafts a later one took over: a newer version of the same goal, or a question the chat
 * has since answered. Every other draft is its own goal, so its Save keeps working.
 */
export function replacedGoalDrafts(
  messages: readonly { actionCards?: readonly ChatActionCard[] }[],
): ReadonlySet<string> {
  const drafts = messages.flatMap(message => actionCardOf(message, "goal") ?? []);
  return new Set(drafts.filter(({ proposal }, index) => drafts.slice(index + 1).some(later =>
    Boolean(proposal.clarification || proposal.approaches) ||
    sameGoalTitle(later.proposal.title, proposal.title))).map(draft => draft.id));
}
