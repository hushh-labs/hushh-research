import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const service = vi.hoisted(() => ({ conversationRows: vi.fn() }));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));

import { MailCheckedList, type ListedConversation } from "@/components/gmail/mail-checked-list";

afterEach(cleanup);

it("lists every mailbox's emails newest first, however the private agent names them", async () => {
  const boxes = ["work", "home"].map((account) => ({ account }) as unknown as ListedConversation["box"]);
  // Thirty conversations, so they take two requests, and the newest is named last.
  const conversations = Array.from({ length: 30 }, (_, index) => ({ box: boxes[index % 2]!, source: `c${index}`, emails: 1 }));
  service.conversationRows.mockImplementation(async (_box: unknown, asked: string[]) => ({
    items: asked.map((conversation) => ({
      source: `m-${conversation}`, conversation, subject: `Subject ${conversation}`, sender: "Sam",
      received_at: conversation === "c3" ? null : new Date(Date.UTC(2026, 10, 1 + Number(conversation.slice(1)))).toISOString(),
    })),
  }));
  render(<MailCheckedList title="Emails not checked" conversations={conversations} total={30} onOpen={() => {}} onClose={() => {}} />);
  await screen.findByText("Subject c29");
  const subjects = () => screen.getAllByText(/^Subject/).map((node) => node.textContent);
  const newestFirst = Array.from({ length: 30 }, (_, index) => 29 - index).filter((index) => index !== 3).map((index) => `Subject c${index}`);
  expect(subjects()).toEqual(newestFirst.slice(0, 25));
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  // One without a date comes last.
  expect(subjects()).toEqual([...newestFirst, "Subject c3"]);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});
