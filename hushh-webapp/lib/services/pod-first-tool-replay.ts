// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useRef } from "react";
import { z } from "zod";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { chatKeyRefusalCode, oneChatKeyHeaders, routeChatKeyRefusal } from "@/lib/vault/one-chat-key";
import { ApiService } from "./api-service";
import { isOwnerPodRoute } from "./pod-app-access";

// Parsed fixture order and _case_inputs_sha256(load_cases()) in scripts/eval_one_first_tool.py.
// Keep the actual prompts out of the browser.
const INPUTS = "d9402e5b9981bd72fbe828cb3084f586c0cf07020bfe4461472e9e9b9ed1c579";
const CASES = new Set([
  "consent.pending_approval",
  "consent.who_can_see",
  "consent.sharing_with_named",
  "consent.still_has_address",
  "consent.what_did_i_ask",
  "consent.what_could_i_ask",
  "consent.request_finance_from_named",
  "consent.stop_sharing_finances",
  "consent.revoke_last_week",
  "consent.cancel_sent_request",
  "consent.deny_named_request",
  "consent.how_sharing_works",
  "consent.add_trusted_person",
  "consent.fields_in_professional",
  "consent.financial_fields_from_named_person",
  "consent.granted_readback",
  "consent.cancel_most_recent",
  "consent.exact_email_clarification",
  "location.my_shares",
  "location.shared_with_me",
  "location.my_circles",
  "location.circle_members",
  "location.pending_requests",
  "location.outgoing_requests",
  "location.navigate",
  "location.share_with_named",
  "email.draft_landlord",
  "email.share_own_memory_to_address",
  "email.share_own_memory_to_circle_person",
  "email.draft_running_late",
  "email.draft_thank_you",
  "email.mail_named_connection",
  "email.mail_named_connection_hinglish",
  "email.brief_anything_important",
  "email.brief_blockers",
  "email.who_mailed_today",
  "email.search_receipt_email",
  "receipts.spend_two_months",
  "receipts.spend_two_years",
  "receipts.overdue_invoices",
  "receipts.what_did_i_buy",
  "email.inbox_search_paused",
  "email.unread_messages_v2",
  "email.negated_send",
  "email.quoted_send_instruction",
  "finance.analyze_ticker",
  "finance.debate_ticker",
  "finance.pkm_portfolio",
  "finance.portfolio_performance",
  "finance.wallet_cards",
  "finance.market_today",
  "finance.navigate_holdings",
  "memory.remember_birthday",
  "memory.save_preference",
  "memory.save_pasted_context",
  "memory.read_health",
  "memory.read_travel",
  "general.your_name",
  "general.what_is_this_app",
  "general.explain_byok",
  "general.so_what",
  "general.public_fact_time_sensitive",
  "general.public_weather",
  "delegation.location_public_link",
  "delegation.location_device_permission",
  "delegation.remove_trusted_person",
  "delegation.change_relationship",
  "delegation.read_recent_mail_v2",
  "drive.browse_live_files",
  "drive.email_selected_file",
  "calendar.week_summary",
  "calendar.free_slot",
  "calendar.busy_window",
  "calendar.read_only_no_cancel",
  "calendar.read_only_no_reschedule",
  "calendar.schedule_exact",
]);
export const replayCaseIds: readonly string[] = Object.freeze([...CASES]);

const ROUTE = "first-tool-replay";
const image = /^uat-[a-f0-9]{40}-[1-9][0-9]{0,19}-[1-9][0-9]{0,9}$/;
const receipt = z.object({
  schema: z.literal("one.uat.first_tool.v1"),
  case_id: z.string(),
  attempt: z.union([z.literal(1), z.literal(2)]),
  model: z.literal("gemini-4-hydrogen"),
  image_tag: z.string().regex(image),
  revision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  case_inputs_sha256: z.literal(INPUTS),
  roster_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  first_tool: z.string().max(160).regex(/^(?:[a-zA-Z_][a-zA-Z0-9_]*|run_app_action:(?:[a-zA-Z0-9_.-]+|\?))$/).nullable(),
  tools_executed: z.literal(0),
  synthetic: z.literal(true),
  request_id: z.string().regex(/^[a-f0-9]{32}$/),
}).strict();

export type FirstToolReplayReceipt = z.infer<typeof receipt>;

export function validReplayBody(body: RequestInit["body"]): boolean {
  if (typeof body !== "string" || body.length > 128) return false;
  try {
    const { case_id, attempt } = JSON.parse(body);
    return CASES.has(case_id) && (attempt === 1 || attempt === 2) &&
      body === JSON.stringify({ case_id, attempt });
  } catch {
    return false;
  }
}

type VaultBinding = {
  owner: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionOwner>>;
  getKey: () => string | null;
};
let binding: VaultBinding | null = null;
const runOwners = new WeakMap<AbortSignal, number>();

// Mount in the diagnostic view only. No vault key or token is copied into service state.
export function useFirstToolReplayVault(): void {
  const { getVaultKey, isVaultUnlocked } = useVault();
  const generation = snapshotValidatedAuthSessionOwner()?.generation;
  const mountedGeneration = useRef<number | undefined>(undefined);
  useEffect(() => {
    const principal = snapshotValidatedAuthSessionOwner();
    if (!isOwnerPodRoute(ROUTE) || !isVaultUnlocked || !principal || principal.generation !== generation) return;
    mountedGeneration.current ??= generation;
    if (mountedGeneration.current !== generation) return;
    const active = { owner: principal, getKey: getVaultKey };
    binding = active;
    return () => { if (binding === active) binding = null; };
  }, [generation, getVaultKey, isVaultUnlocked]);
}

export async function replayFirstTool(
  caseId: string, attempt: 1 | 2, imageTag: string, signal: AbortSignal,
): Promise<FirstToolReplayReceipt> {
  const active = binding;
  const epoch = snapshotVaultSessionEpoch();
  const current = () => !!active && binding === active && isOwnerPodRoute(ROUTE) &&
    isValidatedAuthSessionOwnerCurrent(active.owner) && isVaultSessionEpochCurrent(epoch) && !signal.aborted;
  if (!active || !current() || !CASES.has(caseId) || (attempt !== 1 && attempt !== 2) ||
      typeof imageTag !== "string" || !image.test(imageTag)) throw new Error("FIRST_TOOL_REPLAY_REFUSED");

  // A batch sharing a cancellation signal cannot cross owners, even after remount.
  const generation = runOwners.get(signal);
  if (generation !== undefined && generation !== active.owner.generation)
    throw new Error("FIRST_TOOL_REPLAY_REFUSED");
  runOwners.set(signal, active.owner.generation);

  let reply: unknown;
  let ok: boolean;
  try {
    const headers = await oneChatKeyHeaders(active.getKey());
    if (!current()) throw new Error();
    const response = await ApiService.ownerPodRequest(ROUTE, {
      method: "POST", cache: "no-store", redirect: "error", signal,
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ case_id: caseId, attempt }),
    }, false, undefined, undefined, current);
    if (!current() || response.redirected) throw new Error();
    ok = response.status === 200;
    reply = await response.json();
  } catch {
    if (signal.aborted) throw new DOMException("Replay cancelled", "AbortError");
    throw new Error("FIRST_TOOL_REPLAY_UNAVAILABLE");
  }
  if (!current()) throw new Error("FIRST_TOOL_REPLAY_REFUSED");
  if (!ok) {
    const code = chatKeyRefusalCode(reply);
    if (code) throw routeChatKeyRefusal(code, epoch);
    throw new Error("FIRST_TOOL_REPLAY_UNAVAILABLE");
  }
  const parsed = receipt.safeParse(reply);
  if (!parsed.success || parsed.data.case_id !== caseId || parsed.data.attempt !== attempt ||
      parsed.data.image_tag !== imageTag) throw new Error("FIRST_TOOL_REPLAY_INVALID");
  return parsed.data;
}
