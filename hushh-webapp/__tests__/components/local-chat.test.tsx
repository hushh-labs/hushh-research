import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const place = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname: () => place.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { LocalChat } from "@/components/local-one/local-chat";
import type { LocalAgentBridge, LocalChatMessage } from "@/lib/desktop/agent";

const at = "2026-12-31T10:00:00.000Z";
const message = (id: string, role: "user" | "assistant", text: string): LocalChatMessage => ({
  id, chatId: "chat:1", role, text, createdAt: at, status: "done", cards: [],
});
const chat = { id: "chat:1", title: "Trip", updatedAt: at };
let saved: LocalChatMessage[];
const agent = {
  listChats: vi.fn(async () => (saved.length ? [chat] : [])),
  openChat: vi.fn(async () => saved),
  send: vi.fn(async (text: string) => [message("q3", "user", text), message("a3", "assistant", "New")]),
  regenerate: vi.fn(async () => [message("q4", "user", "Second"), message("a4", "assistant", "Better")]),
  deleteExchange: vi.fn(async () => void (saved = saved.slice(2))),
  rateReply: vi.fn(async () => {}),
  renameChat: vi.fn(async () => {}),
  searchChats: vi.fn(async () => []),
  getWebSearch: vi.fn(async () => ({ service: null, withKey: [] })),
  onNotice: () => () => {},
  onMessage: () => () => {},
};

async function show() {
  const view = render(
    <LocalChat agent={agent as unknown as LocalAgentBridge} onChangeModel={() => {}} onLock={() => {}} />,
  );
  await screen.findByText("Dos");
  return view;
}
const menuOf = (text: string) => {
  const row = screen.getByText(text).closest<HTMLElement>(".one-muse-message-row")!;
  fireEvent.click(within(row).getByRole("button", { name: /^More actions/, hidden: true }));
  return screen.getByRole("group", { name: /^Actions for/ });
};

describe("the offline chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    place.pathname = "/";
    Element.prototype.scrollIntoView = vi.fn();
    saved = [
      message("q1", "user", "First"), message("a1", "assistant", "Uno"),
      message("q2", "user", "Second"), message("a2", "assistant", "Dos"),
    ];
  });

  it("likes a reply, and takes it back", async () => {
    await show();
    fireEvent.click(within(menuOf("Uno")).getByText("Like"));
    await waitFor(() => expect(agent.rateReply).toHaveBeenLastCalledWith("a1", "up"));
    fireEvent.click(within(menuOf("Uno")).getByText("Like"));
    await waitFor(() => expect(agent.rateReply).toHaveBeenLastCalledWith("a1", null));
  });

  it("deletes an exchange only after the question", async () => {
    await show();
    fireEvent.click(within(menuOf("Uno")).getByText("Delete"));
    expect(agent.deleteExchange).not.toHaveBeenCalled();
    const review = await screen.findByRole("alertdialog");
    fireEvent.click(within(review).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("First")).toBeNull());
    expect(agent.deleteExchange).toHaveBeenCalledWith("a1");
    expect(screen.getByText("Second")).toBeTruthy();
  });

  it("answers only the last question again, in its place", async () => {
    await show();
    expect(within(menuOf("Uno")).queryByText("Regenerate")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(within(menuOf("Dos")).getByText("Regenerate"));
    await screen.findByText("Better");
    expect(screen.queryByText("Dos")).toBeNull();
    expect(screen.getByText("Uno")).toBeTruthy();
  });

  it("shows a long answer in one bubble, and the search above the chats", async () => {
    saved = [message("a1", "assistant", "First part.\n\n- A point\n\nDos")];
    await show();
    expect(document.querySelectorAll(".one-muse-bubble")).toHaveLength(1);
    const list = screen.getByRole("list", { name: /conversations$/ });
    expect(screen.getByRole("searchbox").compareDocumentPosition(list)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("replies to a message with its words quoted", async () => {
    await show();
    const row = screen.getByText("Uno").closest<HTMLElement>(".one-muse-message-row")!;
    fireEvent.click(within(row).getByRole("button", { name: /^Reply to/, hidden: true }));
    const field = screen.getByRole("textbox", { name: "Message One" });
    fireEvent.change(field, { target: { value: "Why?" } });
    await act(async () => void fireEvent.submit(field.closest("form")!));
    expect(agent.send).toHaveBeenCalledWith("> One: Uno\n\nWhy?", "chat:1", []);
  });

  it("gives the keyboard back to the sidebar after Search and voice", async () => {
    await show();
    const row = screen.getByRole("button", { name: "Search and voice" });
    row.focus();
    fireEvent.click(row);
    const sheet = await screen.findByRole("dialog", { name: "Search and voice" });
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it("opens Dashboard, Connect and Feed, and keeps the draft", async () => {
    const pushed = vi.spyOn(window.history, "pushState");
    const view = await show();
    const field = () => screen.getByRole("textbox", { name: "Message One" }) as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "Half a thought" } });
    const pages = { Dashboard: "/one", Connect: "/one/connect", Feed: "/one/feed" };
    const again = () =>
      view.rerender(
        <LocalChat agent={agent as unknown as LocalAgentBridge} onChangeModel={() => {}} onLock={() => {}} />,
      );
    for (const [label, address] of Object.entries(pages)) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(pushed).toHaveBeenLastCalledWith(null, "", address);
      place.pathname = address;
      again();
      expect(screen.getByRole("heading", { name: label })).toBeTruthy();
      expect(screen.getByText(/needs an account/)).toBeTruthy();
    }
    place.pathname = "/";
    again();
    expect(field().value).toBe("Half a thought");
    window.history.replaceState(null, "", "/");
  });
});
