import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { unlockLive } from "./two-user-live-vault";

const requests = "/api/one/answer-requests";

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error("Missing exchange proof");
}

async function openPeer(page: Page, role: "A" | "B", peer: string, thread: string) {
  await page.goto("/one/messages");
  await unlockLive(page, role);
  requireProof(new URL(page.url()).pathname.replace(/\/$/, "") === "/one/messages");
  const refresh = page.getByRole("button", { name: "Refresh conversations", exact: true });
  const [inbox] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/one/messages/conversations" &&
      r.request().method() === "GET" && r.ok()),
    refresh.click(),
  ]);
  const items: { id: string; peerDisplayName: string; peerPersonRef: string }[] = (await inbox.json()).items;
  const matches = items.filter(item => item.peerDisplayName === peer);
  const [match] = matches;
  requireProof(matches.length === 1 && match && match.id === thread && match.peerPersonRef);
  const feed = page.getByRole("log", { name: peer + " message feed", exact: true });
  if (!await feed.isVisible()) {
    await page.getByRole("button", { name: new RegExp("^" + peer + "(?:, |$)") }).click();
  }
  await feed.waitFor();
  return match.peerPersonRef;
}

async function post(page: Page, suffix: string, action: Locator) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "POST" &&
      new URL(r.url()).pathname === requests + suffix),
    action.click(),
  ]);
  requireProof(response.ok());
  return response;
}

async function refreshCard(card: Locator) {
  await card.getByRole("button", { name: "Refresh question", exact: true }).click();
}

export async function liveExchange(
  owner: Page, requester: Page, markers: { answer: string; sibling: string },
): Promise<void> {
  const draft = owner.locator("#direct-message-draft");
  let seeded = false;
  let stage = "controlled account configuration";
  try {
    const a = process.env.E2E_USER_A_ALIAS ?? "";
    const b = process.env.E2E_USER_B_ALIAS ?? "";
    const thread = process.env.E2E_EXCHANGE_THREAD_ID ?? "";
    const alias = /^QA-[a-zA-Z0-9_-]{6,40}$/;
    requireProof(process.env.E2E_ALLOW_SYNTHETIC_EXCHANGE === "1" &&
      owner.context() !== requester.context() && alias.test(a) && alias.test(b) &&
      a.toLowerCase() !== b.toLowerCase() && thread.trim() &&
      markers.answer.trim() && markers.sibling.trim() && !markers.answer.includes(markers.sibling));
    stage = "reciprocal dedicated thread";
    const requesterRef = await openPeer(owner, "A", b, thread);
    const ownerRef = await openPeer(requester, "B", a, thread);
    requireProof(ownerRef !== requesterRef);

    for (const decline of [true, false]) {
      stage = decline ? "refusal request" : "free reply request";
      const nonce = randomUUID();
      const question = "Share only the synthetic test label for " + nonce + "?";
      await requester.getByRole("button", { name: "Add attachment", exact: true }).click();
      await requester.getByTestId("dm-composer-ask-question").click();
      await requester.getByTestId("dm-answer-request-input").fill(question);
      // Refuse submission if the selected account or the free request terms changed.
      let checked = false;
      await requester.route("**" + requests, async route => {
        const data = route.request().postDataJSON();
        if (data?.personRef === ownerRef && data.question === question &&
            data.engagementMode === "owner_deferred" && (data.offeredAmountCents ?? 0) === 0) {
          checked = true;
          await route.fallback();
        } else await route.abort();
      }, { times: 1 });
      const created = await post(requester, "", requester.getByTestId("dm-answer-request-submit"));
      requireProof(checked);
      const id = (await created.json()).requestId;
      requireProof(typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id));
      const sent = requester.getByTestId("dm-answer-request-card-" + id);
      const received = owner.getByTestId("dm-answer-request-card-" + id);
      const pending = received.getByTestId("open-ended-owner-card-" + id);
      await sent.getByText(nonce, { exact: false }).waitFor();
      await pending.getByText(nonce, { exact: false }).first().waitFor();
      const open = sent.getByRole("button", { name: "Open answer", exact: true });
      requireProof(!await open.count() && !(await sent.innerText()).includes(markers.answer));
      if (decline) {
        stage = "decline propagation";
        await post(owner, "/" + id + "/decline", pending.getByTestId("owner-commitment-footer")
          .getByRole("button", { name: "Decline", exact: true }));
        await refreshCard(sent);
        await sent.getByTestId("answer-request-status-pill").filter({ hasText: /^Declined$/ }).waitFor();
        requireProof(!await open.count() && !(await sent.innerText()).includes(markers.answer));
        continue;
      }

      stage = "explicit free encrypted release";
      // A sibling is an actual unsent owner draft. Never replace an existing draft.
      requireProof(await draft.inputValue() === "");
      seeded = true;
      await draft.fill(markers.sibling);
      requireProof(await draft.isVisible() && await draft.inputValue() === markers.sibling);
      await pending.getByTestId("owner-toggle-reply-note-btn").click();
      const composer = pending.getByTestId("owner-unified-reply-composer");
      await composer.getByRole("textbox").fill(markers.answer);
      await composer.getByRole("spinbutton").fill("0");
      requireProof(await composer.getByRole("spinbutton").inputValue() === "0");
      const release = "/" + id + "/vault-blob-release";
      let free = false;
      await owner.route("**" + requests + release, async route => {
        const body = route.request().postDataJSON();
        if (body?.releasePriceCents !== 0 || body?.sourceKind !== "unified_reply") {
          await route.abort();
          return;
        }
        free = true;
        await route.fallback();
      }, { times: 1 });
      const released = await post(owner, release,
        composer.getByTestId("owner-send-unified-reply-btn"));
      const result = await released.json();
      requireProof(free && result.requestId === id && result.amountCents === 0);
      stage = "scoped answer receipt";
      await refreshCard(sent);
      await open.click();
      await sent.getByText(markers.answer, { exact: true }).first().waitFor();
      requireProof(await draft.inputValue() === markers.sibling);
      requireProof(await requester.evaluate(sibling =>
        !document.body.textContent?.includes(sibling) &&
        !Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea"))
          .some(field => field.value.includes(sibling)), markers.sibling));
      await draft.fill("");
      requireProof(await draft.inputValue() === "");
      seeded = false;

      stage = "owner disposal";
      await received.getByRole("button", { name: "Revoke & dispose", exact: true }).click();
      const revoked = await post(owner, "/" + id + "/revoke", received
        .locator('[data-testid="confirm-revoke-and-dispose-btn"], [data-testid="chat-receipt-revoke-confirm-btn"]'));
      const receipt = await revoked.json();
      requireProof(receipt.requestId === id && receipt.status === "revoked" && receipt.disposed === true);
      stage = "first requester refresh after disposal";
      await refreshCard(sent);
      await sent.getByTestId("answer-revoked-tombstone").waitFor();
      requireProof(!await open.count() && !(await sent.textContent())?.includes(markers.answer));
    }
  } catch {
    throw new Error("Live exchange failed at " + stage);
  } finally {
    if (seeded && await draft.inputValue().catch(() => null) === markers.sibling) {
      await draft.fill("").catch(() => undefined);
    }
  }
}
