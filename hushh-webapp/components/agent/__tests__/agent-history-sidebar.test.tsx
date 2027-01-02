import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHistorySidebar, displayConversationLabel, stripSearchExcerptMarkdown } from "@/components/agent/agent-history-sidebar";
import { nativeHistoryProjection } from "@/components/agent/native-history-presentation";
import { nativeDrawerChoiceAllowed, validNativeDrawerProjection } from "@/lib/capacitor/native-drawers";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";

import { useChatHistorySearch } from "@/lib/agent/use-chat-history-search";
import { AgentChatSearchUnavailableError, searchAgentChatHistory } from "@/lib/services/agent-chat-client";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { AGENT_CHAT_HISTORY_INVALIDATED_EVENT, dispatchAgentChatTitlesChanged } from "@/lib/agent/agent-chat-history-events";
vi.mock("@/lib/services/agent-chat-client", () => ({ searchAgentChatHistory: vi.fn(), AgentChatSearchUnavailableError: class extends Error {} }));

const conversations: [AgentChatConversation] = [
  {
    id: "conv_1",
    is_main_chat: false,
    title: "What needs a reply today?",
    status: "active",
    message_count: 2,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_message_at: new Date().toISOString(),
  },
];

function renderSidebar(extra: Partial<Parameters<typeof AgentHistorySidebar>[0]> = {}) {
  return render(
    <AgentHistorySidebar
      conversations={conversations}
      activeConversationId="conv_1"
      mode="mobile"
      onClose={vi.fn()}
      onOpenConnectors={vi.fn()}
      {...extra}
      onToggleCollapsed={vi.fn()}
      onCreateNew={vi.fn()}
      onSelectConversation={vi.fn()}
      onRenameConversation={extra.onRenameConversation ?? vi.fn()}
      onDeleteConversation={vi.fn()}
    />
  );
}

describe("AgentHistorySidebar", () => {
  it("keeps saved Puppy conversations selectable without write controls when offline", () => {
    const props = { surface: "puppy" as const, conversations, readOnly: true };
    renderSidebar({ ...props, createNewDisabled: true });
    expect(screen.getByRole("button", { name: "Create new chat" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^What needs a reply today/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Open actions for/ })).toBeNull();
    const projection = nativeHistoryProjection({ ...props, owner: "synthetic-owner", vaultEpoch: 1,
      ready: true, open: true, createDisabled: true, selected: "conv_1", pending: null, loading: false,
      create: vi.fn(), select: vi.fn(), rename: vi.fn(), remove: vi.fn(), setOpen: vi.fn() });
    const row = projection.sections.flatMap(section => section.rows).find(item => item.selected)!;
    expect(projection.actions.rows.has(row.id)).toBe(true);
    expect(row.renameActionId).toBeUndefined();
    expect(row.deleteActionId).toBeUndefined();
  });

  it("keeps conflicting Main roles readable by ID without choosing or mutating either row", async () => {
    const select = vi.fn(), selectMain = vi.fn();
    const rows = ["older", "newer"].map(id => ({ ...conversations[0], id, title: id, is_main_chat: true }));
    const props = { conversations: rows, activeConversationId: "older", mode: "mobile" as const,
      pinnedOneConversationId: "newer", onSelectOneStream: selectMain, onCreateNew: vi.fn(),
      onSelectConversation: select, onRenameConversation: vi.fn(), onDeleteConversation: vi.fn() };
    const view = render(<AgentHistorySidebar {...props} />);
    expect(screen.getByTestId("agent-history-pinned-one")).toBeDisabled();
    const target = screen.getByRole("button", { name: /^Newer/ });
    fireEvent.click(target);
    expect(select).toHaveBeenCalledWith("newer");
    view.rerender(<AgentHistorySidebar {...props} activeConversationId="newer" />);
    expect(target).toHaveAttribute("aria-current", "page");
    expect(screen.queryByLabelText("Loading chats")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open actions/ })).toBeNull();

    const projection = nativeHistoryProjection({ owner: "owner", vaultEpoch: 1, ready: true, open: true,
      surface: "one", conversations: rows, selected: "newer", pending: null, loading: false,
      pinnedOne: { id: "newer", selected: true, waiting: 0, select: selectMain },
      select, create: vi.fn(), rename: vi.fn(), remove: vi.fn(), setOpen: vi.fn() });
    expect(projection.actions.rows.has("one-stream")).toBe(false);
    const nativeRows = projection.sections.filter(section => section.id.startsWith("group-")).flatMap(section => section.rows);
    expect(nativeRows).toHaveLength(2);
    expect(nativeRows.every(row => !row.deleteActionId && !row.renameActionId)).toBe(true);
    await projection.actions.rows.get(nativeRows.find(row => row.label === "Older")!.id)?.({} as never);
    expect(select).toHaveBeenLastCalledWith("older");
    expect(selectMain).not.toHaveBeenCalled();
  });

  it("withdraws a mobile delete when the row role becomes unresolved before the tap", async () => {
    const remove = vi.fn();
    const props = { conversations, activeConversationId: null, mode: "mobile" as const,
      onCreateNew: vi.fn(), onSelectConversation: vi.fn(), onRenameConversation: vi.fn(), onDeleteConversation: remove };
    const view = render(<AgentHistorySidebar {...props} />);
    fireEvent.keyDown(screen.getByRole("button", { name: /Open actions/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    view.rerender(<AgentHistorySidebar {...props} conversations={[{ ...conversations[0], is_main_chat: null }]} />);
    const stale = screen.queryByRole("button", { name: "Delete" });
    if (stale) fireEvent.click(stale);
    expect(remove).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("projects native message search without reading offscreen history timestamps", () => {
    let reads = 0;
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...conversations[0], id: String(i),
      get last_message_at() { reads++; return i + 1; } }));
    const projection = nativeHistoryProjection({ owner: "owner", vaultEpoch: 1, ready: true, open: true,
      surface: "one", conversations: rows, selected: null, pending: null, loading: false,
      search: { query: "apple", pending: false, results: [{ conversation: rows[0], messageId: "m", excerpt: "apple", createdAt: null }],
        error: false, incomplete: false, hasMore: false, limited: false, setQuery: vi.fn(), more: vi.fn(), retry: vi.fn() },
      select: vi.fn(), create: vi.fn(), rename: vi.fn(), remove: vi.fn(), setOpen: vi.fn() });
    expect(projection.sections.find(section => section.id === "search-results")?.rows[0].label).toBe("apple");
    expect(reads).toBe(0);
  });

  it("never retargets native actions when activity order or the agent surface changes", async () => {
    const handles = new Map<string, string>();
    const rename = vi.fn(), remove = vi.fn();
    const second = { ...conversations[0], id: "conv_2", title: "Second public sample", last_message_at: new Date(Date.now() - 60_000).toISOString() };
    const port = { owner: "synthetic-owner", vaultEpoch: 1, ready: true, open: true, surface: "one" as const,
      conversations: [...conversations, second], selected: "conv_1", pending: null, loading: false,
      create: vi.fn(), select: vi.fn(), rename, remove, setOpen: vi.fn() };
    const first = nativeHistoryProjection(port, handles).sections.flatMap(section => section.rows).find(row => row.selected)!;
    const reordered = nativeHistoryProjection({ ...port, conversations: [second, { ...conversations[0], last_message_at: new Date(Date.now() - 120_000).toISOString() }] }, handles);
    expect(reordered.sections.flatMap(section => section.rows).find(row => row.selected)?.id).toBe(first.id);
    const choice = { documentId: "public", ownerEpoch: "opaque", ownerGeneration: 1, revision: 1, family: "history" as const,
      updateSequence: 1, privacyGeneration: 0, sequence: 1, interactionGeneration: 1, action: "row" as const };
    await reordered.actions.rows.get(first.deleteActionId!)?.({ ...choice, rowId: first.deleteActionId });
    expect(remove).toHaveBeenCalledWith("conv_1");
    const puppy = nativeHistoryProjection({ ...port, surface: "puppy" }, handles);
    expect(puppy.actions.rows.has(first.deleteActionId!)).toBe(false);
  });
  it("pins the main stream and keeps focused One chats chronological without smart category pills", async () => {
    const selectMain = vi.fn(), clear = vi.fn();
    const port = { owner: "test-owner", vaultEpoch: 1, ready: true, open: true, surface: "one" as const,
      conversations: [{ ...conversations[0], id: "pinned", is_main_chat: true }, { ...conversations[0], id: "legacy", title: "One", is_main_chat: null },
        { ...conversations[0], category: "Travel", category_source: "custom" as const }], selected: null, pending: null, loading: false,
      create: vi.fn(), select: vi.fn(), rename: vi.fn(), remove: vi.fn(), setOpen: vi.fn(),
      pinnedOne: { id: "pinned", selected: true, waiting: 2, select: selectMain, clear } };
    const handles = new Map<string, string>();
    const { sections, actions } = nativeHistoryProjection(port, handles);
    const state = { documentId: "test", ownerEpoch: "epoch", ownerGeneration: 1, revision: 1, family: "history" as const,
      updateSequence: 1, privacyGeneration: 0, appearance: "light" as const, accentHex: "#112233", foregroundHex: "#112233",
      title: "Chats", open: true, enabled: true, backEnabled: false, sections };
    const event = { ...state, action: "row" as const, interactionGeneration: 1, sequence: 1 };
    expect(validNativeDrawerProjection(state)).toBe(true);
    const pin = sections[0]!.rows[0]!;
    expect(pin).toMatchObject({ label: "One", selected: true, trailing: "2" });
    expect(pin.deleteActionId).toBeUndefined();
    expect(pin.clearMainActionId).toMatch(/^clear-/);
    const choice = { ...event, rowId: pin.clearMainActionId };
    expect(nativeDrawerChoiceAllowed(choice, state)).toBe(true);
    expect(nativeDrawerChoiceAllowed({ ...choice, text: "override" }, state)).toBe(false);
    expect(nativeDrawerChoiceAllowed(choice, { ...state, sections: nativeHistoryProjection({ ...port, pending: "pinned" }, handles).sections })).toBe(false);
    expect(validNativeDrawerProjection({ ...state, sections: [{ id: "pinned", rows: [{ ...pin, deleteActionId: "delete" }] }] })).toBe(false);
    await actions.rows.get(pin.clearMainActionId!)?.(choice);
    expect(clear).toHaveBeenCalledWith("pinned");
    expect(port.remove).not.toHaveBeenCalled();
    expect(nativeHistoryProjection({ ...port, conversations: [] }).sections[0]!.rows[0]!.clearMainActionId).toBeUndefined();
    const conflict = [...port.conversations, { ...port.conversations[0]!, id: "another-main" }];
    expect(nativeHistoryProjection({ ...port, conversations: conflict }).sections[0]!.rows[0]!.clearMainActionId).toBeUndefined();
    const legacy = sections.flatMap(section => section.rows).find(row => row !== pin && row.label === "One");
    expect(legacy).toBeDefined();
    expect(legacy?.deleteActionId).toBeUndefined();
    expect(legacy?.renameActionId).toBeUndefined();
    await actions.rows.get(pin.id)?.({ ...event, rowId: pin.id });
    expect(selectMain).toHaveBeenCalledOnce();
    expect(nativeHistoryProjection({ ...port, conversations: [] }).sections[0].rows[0].id).toBe(pin.id);
    expect(sections.flatMap(section => section.rows).filter(row => row.historyTopic)).toHaveLength(0);
    const puppy = nativeHistoryProjection({ ...port, surface: "puppy" });
    expect(puppy.sections.flatMap(section => section.rows).some(row => row.id === pin.id || row.historyTopic?.actionId)).toBe(false);
    expect(sections.flatMap(section => section.rows).some(row => row.label === "To-do List")).toBe(false);
  });
  it("keeps native row handles opaque and delegates normalized edits to the existing owner", async () => {
    const rename = vi.fn(), select = vi.fn(), remove = vi.fn(), create = vi.fn();
    const { sections, actions } = nativeHistoryProjection({ owner: "synthetic-owner", vaultEpoch: 1, ready: true, open: true,
      surface: "one", conversations, selected: "conv_1", pending: null, loading: false,
      create, select, rename, remove, setOpen: vi.fn() });
    expect(JSON.stringify(sections)).not.toContain("conv_1");
    const row = sections.flatMap(section => section.rows).find(row => row.selected)!;
    const choice = { documentId: "public", ownerEpoch: "opaque", ownerGeneration: 1, revision: 1, family: "history" as const,
      updateSequence: 1, privacyGeneration: 0, sequence: 1, interactionGeneration: 1, action: "row" as const };
    await actions.rows.get(row.id)?.({ ...choice, rowId: row.id });
    await actions.rows.get(row.renameActionId!)?.({ ...choice, rowId: row.renameActionId, text: "  Public   title  " });
    await actions.rows.get(row.deleteActionId!)?.({ ...choice, rowId: row.deleteActionId });
    expect(select).toHaveBeenCalledWith("conv_1");
    expect(rename).toHaveBeenCalledWith("conv_1", "Public title");
    expect(remove).toHaveBeenCalledWith("conv_1");
    await actions.rows.get(row.renameActionId!)?.({ ...choice, text: " " });
    expect(rename).toHaveBeenCalledTimes(1);
  });
  it.each([
    { mode: "mobile" as const, collapsed: false },
    { mode: "desktop" as const, collapsed: false },
    { mode: "desktop" as const, collapsed: true },
  ])("allows only local creation while $mode history is locked (collapsed=$collapsed)", layout => {
    const create = vi.fn();
    const select = vi.fn();
    const props = { ...layout, conversations, activeConversationId: "conv_1", disabled: true,
      onCreateNew: create, onSelectConversation: select, onRenameConversation: vi.fn(), onDeleteConversation: vi.fn() };
    const view = render(<AgentHistorySidebar {...props} />);
    expect(screen.getByRole("button", { name: "Create new chat" })).toBeDisabled();
    view.rerender(<AgentHistorySidebar {...props} createNewDisabled={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Create new chat" }));
    expect(create).toHaveBeenCalledOnce();
    const history = screen.getByRole("button", { name: /^What needs a reply today/ });
    expect(history).toBeDisabled();
    fireEvent.click(history);
    expect(select).not.toHaveBeenCalled();
    view.rerender(<AgentHistorySidebar {...props} createNewDisabled />);
    expect(screen.getByRole("button", { name: "Create new chat" })).toBeDisabled();
  });

  it("places Drive activity above chats on One and hides it on Puppy", () => {
    const activity = <div data-testid="drive-activity">Drive sharing update</div>;
    const first = renderSidebar({ driveActivity: activity });
    const row = screen.getByTestId("drive-activity");
    const today = screen.getByRole("list", { name: "Today conversations" });
    expect(row.compareDocumentPosition(today) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    first.unmount();
    renderSidebar({ driveActivity: activity, surface: "puppy" });
    expect(screen.queryByTestId("drive-activity")).toBeNull();
  });

  it("pins only Get the app and Connectors below the scrollable chat list", () => {
    const onGetApp = vi.fn();
    const onOpenConnectors = vi.fn();
    renderSidebar({ onGetApp, onOpenConnectors, getAppOpen: false });
    const connectors = screen.getByRole("button", { name: "Open Connectors" });
    const getApp = screen.getByRole("button", { name: "Get the app" });
    expect(screen.queryByRole("button", { name: "Open To-do List" })).not.toBeInTheDocument();
    expect(connectors).toHaveClass("min-h-11");
    const footer = connectors.closest("[data-agent-history-footer]");
    expect(footer).toHaveClass("shrink-0", "border-t");
    expect(footer?.contains(getApp)).toBe(true);
    expect(getApp.compareDocumentPosition(connectors) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText("Agent chat history").lastElementChild).toHaveAttribute("data-agent-history-search-controls");
    expect(footer?.contains(screen.getByRole("searchbox", { name: "Search chats" }))).toBe(false);

    expect(getApp).toHaveAttribute("aria-haspopup", "dialog");
    expect(getApp).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(getApp);
    expect(onGetApp).toHaveBeenCalledWith(getApp);
    // Connectors keeps its own action, handed the trigger for focus return.
    fireEvent.click(connectors);
    expect(onOpenConnectors).toHaveBeenCalledWith(connectors);
  });

  it("omits Get the app where it is not offered, such as inside the installed app", () => {
    renderSidebar();
    expect(screen.queryByRole("button", { name: "Get the app" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Connectors" })).toBeInTheDocument();
  });

  it("reads ADK epoch-second times, so a chat from minutes ago is Today with its age", () => {
    // Regression: the list sends `last_message_at` as epoch seconds. Parsing
    // it as a date string gave NaN, so every chat grouped as "Older" and no
    // row showed its time.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-29T12:30:00.000Z"));
    try {
      const seconds = (Date.now() - 19 * 60_000) / 1000;
      render(
        <AgentHistorySidebar
          conversations={[{ ...conversations[0], created_at: null, updated_at: seconds, last_message_at: seconds }]}
          activeConversationId="conv_1"
          mode="desktop"
          onCreateNew={vi.fn()}
          onSelectConversation={vi.fn()}
          onRenameConversation={vi.fn()}
          onDeleteConversation={vi.fn()}
        />,
      );
      const today = screen.getByRole("list", { name: "Today conversations" });
      expect(within(today).getByText("19m")).toBeInTheDocument();
      expect(screen.queryByRole("list", { name: "Older conversations" })).not.toBeInTheDocument();
      // Desktop reveals the age and the actions control together on hover or
      // focus (founder direction, 2026-09-29), and holds them while the menu is open.
      const age = within(today).getByText("19m");
      const actions = within(today).getByRole("button", { name: "Open actions for What needs a reply today?" });
      // Keep both widths reserved so hover, focus, and an open menu do not
      // shift the title while the controls appear.
      for (const element of [age, actions.parentElement!]) {
        expect(element).toHaveClass("opacity-0");
        expect(element).toHaveClass("group-hover:opacity-100");
        expect(element).toHaveClass("group-focus-within:opacity-100");
        expect(element).toHaveClass("agent-history-reveal");
        expect(element).toHaveClass("motion-reduce:transition-none");
      }
      expect(actions.parentElement).toHaveClass("w-8", "shrink-0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a row's age and actions visible on touch", () => {
    const seconds = (Date.now() - 5 * 60_000) / 1000;
    renderSidebar({
      conversations: [{ ...conversations[0], last_message_at: seconds, updated_at: seconds }],
    });
    expect(screen.getByText("5m")).not.toHaveClass("opacity-0");
    const actions = screen.getByRole("button", { name: "Open actions for What needs a reply today?" });
    expect(actions.parentElement).not.toHaveClass("opacity-0");
    expect(actions.parentElement!.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(actions).toHaveClass("h-11", "w-11");
  });

  it("skips unchanged names even on form submit and sends a real edit once", async () => {
    const rename = vi.fn();
    renderSidebar({ onRenameConversation: rename });
    fireEvent.keyDown(screen.getByRole("button", { name: "Open actions for What needs a reply today?" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByRole("textbox", { name: "Rename chat" });
    const save = screen.getByRole("button", { name: "Save chat name" });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: " What  needs a reply today? " } });
    expect(save).toBeDisabled();
    fireEvent.submit(input.closest("form")!);
    expect(rename).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "  New  title " } });
    expect(save).toBeEnabled();
    await act(async () => { fireEvent.click(save); });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith("conv_1", "New title");
  });

  it("keeps the row menu on the shared transient tier, above the phone drawer", async () => {
    // A literal z-[560] once put this menu under the drawer's sheet tier
    // (712), so on phones it opened invisibly behind the drawer.
    renderSidebar();
    fireEvent.keyDown(screen.getByRole("button", { name: "Open actions for What needs a reply today?" }), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(menu.className).toContain("z-(--z-transient)");
    expect(menu.className).not.toMatch(/z-\[\d+\]/);
    expect(within(menu).getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  });

  it("groups chats quietly by last activity", () => {
    const older = new Date();
    older.setDate(older.getDate() - 15);
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    render(<AgentHistorySidebar
      conversations={[
        conversations[0],
        { ...conversations[0], id: "conv_2", title: "Yesterday", last_message_at: yesterday.toISOString() },
        { ...conversations[0], id: "conv_3", title: "Two weeks ago", last_message_at: older.toISOString() },
      ]}
      activeConversationId="conv_1"
      mode="mobile"
      onCreateNew={vi.fn()}
      onSelectConversation={vi.fn()}
      onRenameConversation={vi.fn()}
      onDeleteConversation={vi.fn()}
    />);
    expect(within(screen.getByRole("list", { name: "Today conversations" })).getByText("What needs a reply today?")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Yesterday conversations" })).getByText("Yesterday")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Last 30 days conversations" })).getByText("Two weeks ago")).toBeInTheDocument();
  });

  it("shows deletion progress in place of the menu while the request is pending", () => {
    const { rerender } = render(<AgentHistorySidebar
      conversations={conversations}
      activeConversationId={null}
      actionPendingId="conv_1"
      mode="desktop"
      onCreateNew={vi.fn()}
      onSelectConversation={vi.fn()}
      onRenameConversation={vi.fn()}
      onDeleteConversation={vi.fn()}
    />);
    expect(screen.getByRole("status", { name: "Deleting What needs a reply today?" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open actions for/ })).not.toBeInTheDocument();
    rerender(<AgentHistorySidebar
      conversations={conversations}
      activeConversationId={null}
      mode="desktop"
      onCreateNew={vi.fn()}
      onSelectConversation={vi.fn()}
      onRenameConversation={vi.fn()}
      onDeleteConversation={vi.fn()}
    />);
    expect(screen.getByRole("button", { name: /Open actions for/ })).toBeInTheDocument();
  });

  it("closes confirmation immediately while deletion continues asynchronously", async () => {
    const onDeleteConversation = vi.fn(() => new Promise<void>(() => undefined));
    render(<AgentHistorySidebar
      conversations={conversations}
      activeConversationId="conv_1"
      mode="mobile"
      onCreateNew={vi.fn()}
      onSelectConversation={vi.fn()}
      onRenameConversation={vi.fn()}
      onDeleteConversation={onDeleteConversation}
    />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Open actions for What needs a reply today?" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDeleteConversation).toHaveBeenCalledWith("conv_1");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("uses the compact Chats drawer in mobile mode and omits desktop collapse controls", () => {
    renderSidebar();

    const sidebar = screen.getByLabelText("Agent chat history");
    expect(sidebar).toHaveClass("bg-[color:var(--one-chat-sidebar)]");
    expect(sidebar).toHaveAttribute("data-agent-history-sidebar", "drawer");
    expect(screen.getByRole("heading", { name: "Chats" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create new chat" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close chat history" })).toBeInTheDocument();
    const close = screen.getByRole("button", { name: "Close chat history" });
    const heading = screen.getByRole("heading", { name: "Chats" });
    expect(close.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(close).toHaveClass("rounded-full", "size-11");
    const age = screen.getByText("now");
    expect(age.tagName).toBe("TIME");
    expect(age).toHaveAttribute("datetime", conversations[0].last_message_at);
    expect(screen.getByRole("searchbox", { name: "Search chats" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Collapse chat history" })).not.toBeInTheDocument();
  });

  it("uses consumer-safe labels for stored conversation titles", () => {
    render(
      <AgentHistorySidebar
        conversations={[{ ...conversations[0], title: "summarize my pkm" }]}
        activeConversationId="conv_1"
        mode="mobile"
        onClose={vi.fn()}
        onToggleCollapsed={vi.fn()}
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    expect(screen.getByText("Summarize my personal details")).toBeInTheDocument();
    expect(screen.queryByText(/pkm/i)).not.toBeInTheDocument();
  });

  it("renders the persistent desktop column with search first and New chat beside it", () => {
    render(
      <AgentHistorySidebar
        conversations={conversations}
        activeConversationId="conv_1"
        mode="desktop"
        onToggleCollapsed={vi.fn()}
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    const sidebar = screen.getByLabelText("Agent chat history");
    expect(sidebar).toHaveAttribute("data-collapsed", "false");
    expect(sidebar).toHaveAttribute("data-agent-history-sidebar", "persistent");
    const search = screen.getByRole("searchbox", { name: "Search chats" });
    const newChat = screen.getByRole("button", { name: "Create new chat" });
    expect(search.compareDocumentPosition(newChat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The header's menu control shows and hides the column; no second toggle,
    // and no keyboard hint for a shortcut nothing handles.
    expect(screen.queryByRole("button", { name: "Collapse chat history" })).not.toBeInTheDocument();
    expect(screen.queryByText("⌘N")).not.toBeInTheDocument();
    expect(screen.getByText("What needs a reply today?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^What needs a reply today/i })).toHaveAttribute("aria-current", "page");
  });

  it("renders collapsed rail in desktop mode with expand control and compact icons", () => {
    render(
      <AgentHistorySidebar
        conversations={conversations}
        activeConversationId="conv_1"
        collapsed
        mode="desktop"
        onToggleCollapsed={vi.fn()}
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    const sidebar = screen.getByLabelText("Agent chat history");
    expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect(screen.getByRole("button", { name: "Expand chat history" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create new chat" })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search chats" })).not.toBeInTheDocument();
  });

  it("keeps focused rows stable while refreshing and waits for a settled list before showing empty", () => {
    const main = { ...conversations[0], id: "main", is_main_chat: true, title: "Main" };
    const props = { activeConversationId: "main", pinnedOneConversationId: "main", onSelectOneStream: vi.fn(),
      onSelectConversation: vi.fn(), onCreateNew: vi.fn(), onRenameConversation: vi.fn(), onDeleteConversation: vi.fn() };
    const view = render(<AgentHistorySidebar {...props} conversations={[]} loading />);
    expect(screen.getByRole("status", { name: "Loading chats" })).toBeInTheDocument();
    view.rerender(<AgentHistorySidebar {...props} conversations={[main]} loading />);
    expect(screen.queryByText("No chats yet")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading chats" })).toBeInTheDocument();
    view.rerender(<AgentHistorySidebar {...props} conversations={[main, ...conversations]} loading />);
    expect(screen.getByText(conversations[0].title!)).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading chats" })).not.toBeInTheDocument();
    expect(screen.queryByText("No chats yet")).not.toBeInTheDocument();
    view.rerender(<AgentHistorySidebar {...props} conversations={[main]} loading={false} />);
    expect(screen.getByText("No chats yet")).toBeInTheDocument();
  });

  it("renders friendly empty state when there are no conversations", () => {
    render(
      <AgentHistorySidebar
        conversations={[]}
        activeConversationId={null}
        mode="desktop"
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    expect(screen.getByText("No chats yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start new chat" })).toBeInTheDocument();
  });

  it("highlights the active chat with a quiet neutral fill and omits repetitive row icons", () => {
    render(
      <AgentHistorySidebar
        conversations={conversations}
        activeConversationId="conv_1"
        mode="desktop"
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    const activeItem = screen.getByRole("listitem");
    expect(activeItem).toHaveClass("bg-[color:var(--one-chat-row-active)]");
    expect(activeItem).toHaveClass("text-foreground");
    expect(activeItem).not.toHaveClass("bg-[color:var(--app-accent)]");

    // In expanded mode, the button directly displays the title without a leading icon
    const chatButton = screen.getByRole("button", { name: /^What needs a reply today/i });
    expect(chatButton.querySelector("svg")).toBeNull();
  });

  it("pins One as the primary stream above New chat and Search without a 3D character image", () => {
    const onSelectOneStream = vi.fn();
    render(
      <AgentHistorySidebar
        conversations={[
          {
            id: "conv_one",
            is_main_chat: true,
            title: "Home",
            status: "active",
            message_count: 4,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            last_message_at: new Date().toISOString(),
          },
          ...conversations,
          { ...conversations[0], id: "secondary", title: "  oNe " },
          { ...conversations[0], id: "legacy", title: "One", is_main_chat: null },
        ]}
        activeConversationId="conv_one"
        pinnedOneConversationId="conv_one"
        oneStreamActive
        pendingOneActionCount={2}
        onSelectOneStream={onSelectOneStream}
        mode="mobile"
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    const pinnedOne = screen.getByTestId("agent-history-pinned-one");
    expect(pinnedOne).toHaveAttribute("aria-current", "page");
    expect(pinnedOne.querySelector("img")).toBeNull();
    expect(within(pinnedOne).getByTestId("hussh-wordmark-svg")).toBeInTheDocument();
    expect(within(pinnedOne).getByText("Main chat")).toBeInTheDocument();
    expect(within(pinnedOne).queryByText(/primary stream/i)).toBeNull();
    expect(screen.getByTestId("agent-history-pinned-one-badge")).toHaveTextContent("2");
    // Mobile drawer header already titles the view "Chats"; do not repeat the word
    // as a second uppercase section label directly below the pinned One row.
    expect(screen.getAllByText(/^Chats$/i)).toHaveLength(1);
    expect(document.querySelector("[data-agent-history-chats-label]")).toBeNull();

    const newChat = screen.getByRole("button", { name: "Create new chat" });
    const search = screen.getByRole("searchbox", { name: "Search chats" });
    const todayList = screen.getByRole("list", { name: "Today conversations" });
    expect(pinnedOne.compareDocumentPosition(newChat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pinnedOne.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(todayList.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(todayList).getByText("One")).toBeInTheDocument();
    expect(within(todayList).getByText("ONe")).toBeInTheDocument();
    expect(within(todayList).getByRole("button", { name: "Open actions for ONe" })).toBeEnabled();
    expect(within(todayList).queryByRole("button", { name: "Open actions for One" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open actions for Main chat" })).toBeNull();
    expect(within(todayList).getByText("What needs a reply today?")).toBeInTheDocument();

    const rowActions = within(todayList).getByRole("button", { name: "Open actions for What needs a reply today?" });
    const actionPill = rowActions.querySelector("[data-agent-history-row-action-pill]");
    expect(actionPill).not.toBeNull();
    expect(actionPill).toHaveClass("rounded-[8px]", "size-8");

    fireEvent.click(pinnedOne);
    expect(onSelectOneStream).toHaveBeenCalledOnce();
  });
});


describe("shared content search presentation", () => {
  it("renders a message-only match, delegates its locator and keeps loading distinct from empty", () => {
    const hit = { conversation: conversations[0], messageId: "old-message", excerpt: "A synthetic orchard detail", createdAt: null };
    const select = vi.fn();
    const search = { query: "orchard", results: [hit], pending: true, error: false, incomplete: false,
      hasMore: false, limited: false, setQuery: vi.fn(), more: vi.fn(), retry: vi.fn() };
    const view = renderSidebar({ search, onSelectSearchResult: select,
      pinnedOneConversationId: "main-chat", onSelectOneStream: vi.fn() });
    expect(screen.getByTestId("agent-history-pinned-one")).toHaveTextContent("Main chat");
    expect(screen.getByText("orchard").tagName).toBe("MARK");
    fireEvent.click(screen.getByRole("button", { name: /synthetic orchard/ }));
    expect(select).toHaveBeenCalledWith(hit);
    expect(screen.getByRole("status")).toHaveTextContent("Searching messages");
    expect(screen.queryByText("No matches found")).toBeNull();
    view.rerender(<AgentHistorySidebar conversations={conversations} activeConversationId={null}
      search={{ ...search, pending: false, results: [], error: true }} onCreateNew={vi.fn()}
      onSelectConversation={vi.fn()} onRenameConversation={vi.fn()} onDeleteConversation={vi.fn()} />);
    expect(screen.queryByText("No matches found")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(search.retry).toHaveBeenCalledOnce();
  });

  it("binds the identical content match and bounded query to native actions", async () => {
    const hit = { conversation: conversations[0], messageId: "old-message", excerpt: "A synthetic orchard detail", createdAt: null };
    const select = vi.fn(), setQuery = vi.fn();
    const search = { query: "orchard", results: [hit], pending: false, error: false, incomplete: false,
      hasMore: false, limited: false, setQuery, more: vi.fn(), retry: vi.fn() };
    const projection = nativeHistoryProjection({ owner: "owner", vaultEpoch: 1, ready: true, open: true,
      surface: "one", conversations, selected: null, pending: null, loading: false,
      search, selectSearchResult: select,
      pinnedOne: { id: "main-chat", selected: true, waiting: 0, select: vi.fn() },
      create: vi.fn(), select: vi.fn(), rename: vi.fn(), remove: vi.fn(), setOpen: vi.fn() });
    expect(projection.sections.find(section => section.id === "pinned")?.rows[0]).toMatchObject({ id: "one-stream", label: "One", detail: "Main chat" });
    const row = projection.sections.find(section => section.id === "search-results")!.rows[0];
    await projection.actions.rows.get(row.id)?.({} as never);
    expect(select).toHaveBeenCalledWith(hit);
    await projection.actions.rows.get("history-query")?.({ text: "new query" } as never);
    expect(setQuery).toHaveBeenCalledWith("new query");
    expect(projection.historySearch).toEqual({ id: "history-query", query: "orchard", pending: false });
    const state = { documentId: "test", ownerEpoch: "epoch", ownerGeneration: 1, revision: 1, family: "history" as const,
      updateSequence: 2, privacyGeneration: 0, appearance: "light" as const, accentHex: "#112233", foregroundHex: "#112233",
      title: "Chats", open: true, enabled: true, backEnabled: false, sections: projection.sections,
      historySearch: projection.historySearch };
    expect(validNativeDrawerProjection(state)).toBe(true);
    expect(validNativeDrawerProjection({ ...state, historySearch: { ...state.historySearch!, query: "" } })).toBe(true);
    const event = { ...state, action: "row" as const, rowId: "history-query", text: "orchard", sequence: 1, interactionGeneration: 1 };
    expect(nativeDrawerChoiceAllowed(event, state)).toBe(true);
    expect(nativeDrawerChoiceAllowed({ ...event, text: "x".repeat(129) }, state)).toBe(false);
    expect(nativeDrawerChoiceAllowed({ ...event, updateSequence: 1 }, state)).toBe(false);
    expect(nativeDrawerChoiceAllowed(event, { ...state, enabled: false })).toBe(false);
  });

  it("keeps native New chat enabled independently when createDisabled is false", () => {
    const create = vi.fn();
    const projection = nativeHistoryProjection({
      owner: "owner",
      vaultEpoch: 1,
      ready: true,
      disabled: true,
      createDisabled: false,
      open: true,
      surface: "one",
      conversations,
      selected: conversations[0].id,
      pending: null,
      loading: false,
      create,
      select: vi.fn(),
      rename: vi.fn(),
      remove: vi.fn(),
      setOpen: vi.fn(),
    });
    const newRow = projection.sections.find((section) => section.id === "create")?.rows[0];
    expect(newRow).toMatchObject({ id: "new", symbol: "square.and.pencil", enabled: true });
    projection.actions.rows.get("new")?.({} as never);
    expect(create).toHaveBeenCalledOnce();
  });
});


describe("memory-only history search lifecycle", () => {
  afterEach(() => { vi.useRealTimers(); publishValidatedAuthSessionOwner(null); });
  it("keeps the latest query when an aborted older request finishes last, and clears on invalidation", async () => {
    vi.useFakeTimers(); publishValidatedAuthSessionOwner("search-owner");
    const old = Promise.withResolvers<{ results: never[]; nextCursor: null; incomplete: boolean }>();
    const hit = { conversation: conversations[0], messageId: "message", excerpt: "orchard", createdAt: null };
    vi.mocked(searchAgentChatHistory).mockReset().mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ results: [hit], nextCursor: null, incomplete: false });
    const hook = renderHook(() => useChatHistorySearch({ owner: "search-owner", epoch: snapshotVaultSessionEpoch(),
      enabled: true, open: true, token: () => "synthetic-owner-token", vaultKey: "0f".repeat(32) }));
    act(() => hook.result.current.setQuery("old query"));
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    act(() => hook.result.current.setQuery("orchard"));
    expect(hook.result.current.pending).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(hook.result.current.results).toEqual([hit]);
    await act(async () => { old.resolve({ results: [], nextCursor: null, incomplete: false }); await Promise.resolve(); });
    expect(hook.result.current.results).toEqual([hit]);
    act(() => window.dispatchEvent(new CustomEvent(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, { detail: { userId: "search-owner" } })));
    expect(hook.result.current.results).toEqual([]);
    hook.unmount();
  });
  it("keeps visible matches while replacing stale titles for the same query", async () => {
    vi.useFakeTimers(); publishValidatedAuthSessionOwner("search-owner");
    const old = { conversation: { ...conversations[0], title: "Day Brief Reminders" },
      messageId: null, excerpt: "", createdAt: null };
    const updated = { ...old, conversation: { ...old.conversation, title: "Day Brief Preferences" } };
    const refreshed = Promise.withResolvers<{ results: (typeof updated)[]; nextCursor: null; incomplete: boolean }>();
    vi.mocked(searchAgentChatHistory).mockReset()
      .mockResolvedValueOnce({ results: [old], nextCursor: null, incomplete: false })
      .mockReturnValueOnce(refreshed.promise);
    const hook = renderHook(() => useChatHistorySearch({ owner: "search-owner", epoch: snapshotVaultSessionEpoch(),
      enabled: true, open: true, token: () => "synthetic-owner-token", vaultKey: "0f".repeat(32) }));
    act(() => hook.result.current.setQuery("day brief"));
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    act(() => dispatchAgentChatTitlesChanged("search-owner"));
    expect(hook.result.current.results).toEqual([old]);
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    await act(async () => { refreshed.resolve({ results: [updated], nextCursor: null, incomplete: false }); });
    expect(hook.result.current.query).toBe("day brief");
    expect(hook.result.current.results).toEqual([updated]);
    hook.unmount();
  });
  it("follows empty scan pages and rejects private results after an owner change", async () => {
    vi.useFakeTimers(); publishValidatedAuthSessionOwner("search-owner");
    const tail = Promise.withResolvers<{ results: never[]; nextCursor: null; incomplete: boolean }>();
    vi.mocked(searchAgentChatHistory).mockReset().mockResolvedValueOnce({ results: [], nextCursor: "continued", incomplete: false })
      .mockReturnValueOnce(tail.promise);
    const hook = renderHook(() => useChatHistorySearch({ owner: "search-owner", epoch: snapshotVaultSessionEpoch(),
      enabled: true, open: true, token: () => "synthetic-owner-token", vaultKey: "0f".repeat(32) }));
    act(() => hook.result.current.setQuery("private query"));
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(searchAgentChatHistory).toHaveBeenCalledTimes(2);
    expect(hook.result.current.pending).toBe(true);
    act(() => publishValidatedAuthSessionOwner("another-owner"));
    expect(hook.result.current.query).toBe("");
    expect(hook.result.current.results).toEqual([]);
    await act(async () => { tail.resolve({ results: [], nextCursor: null, incomplete: false }); await Promise.resolve(); });
    expect(hook.result.current.results).toEqual([]);
    hook.unmount();
  });
});


describe("predecessor search compatibility", () => {
  afterEach(() => { vi.useRealTimers(); publishValidatedAuthSessionOwner(null); });
  it("retains existing title search only for an unsupported endpoint, never an authorization failure", async () => {
    vi.useFakeTimers(); publishValidatedAuthSessionOwner("search-owner");
    const hit = { conversation: conversations[0], messageId: null, excerpt: "", createdAt: null };
    let loadedTitles = [hit];
    const titleMatches = vi.fn(() => loadedTitles);
    vi.mocked(searchAgentChatHistory).mockReset().mockRejectedValueOnce(new AgentChatSearchUnavailableError());
    const hook = renderHook(() => useChatHistorySearch({ owner: "search-owner", epoch: snapshotVaultSessionEpoch(),
      enabled: true, open: true, token: () => "synthetic-owner-token", vaultKey: "0f".repeat(32), titleMatches }));
    act(() => hook.result.current.setQuery("reply"));
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(hook.result.current.titleOnly).toBe(true);
    expect(hook.result.current.results).toEqual([hit]);
    loadedTitles = [];
    hook.rerender();
    expect(hook.result.current.results).toEqual([]);
    loadedTitles = [hit];
    hook.rerender();
    expect(hook.result.current.results).toEqual([hit]);
    act(() => hook.result.current.setQuery("different"));
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(searchAgentChatHistory).toHaveBeenCalledTimes(1);
    expect(titleMatches).toHaveBeenLastCalledWith("different");
    act(() => window.dispatchEvent(new CustomEvent(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, { detail: { userId: "search-owner" } })));
    vi.mocked(searchAgentChatHistory).mockRejectedValueOnce(new Error("authorization refused"));
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(hook.result.current.titleOnly).not.toBe(true);
    expect(hook.result.current.error).toBe(true);
    expect(hook.result.current.results).toEqual([]);
    hook.unmount();
  });
});

describe("Puppy chats sidebar visual parity", () => {
  it("renders a pinned Puppy One + On-device card with horizontal gutter symmetry across mobile drawer and desktop sidebar", () => {
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <AgentHistorySidebar
        conversations={conversations}
        activeConversationId="conv_1"
        mode="mobile"
        surface="puppy"
        onClose={onClose}
        onCreateNew={onCreate}
        onSelectConversation={onSelect}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    const pinned = screen.getByTestId("agent-history-pinned-puppy");
    expect(pinned).toHaveTextContent("Puppy One");
    expect(pinned).toHaveTextContent("On-device");
    const subtitle = screen.getByTestId("agent-history-puppy-subtitle");
    expect(subtitle).toHaveTextContent("Chats stay on your device.");
    expect(subtitle.closest("[data-agent-history-controls]")).toHaveClass(
      "px-[var(--page-inline-gutter-standard)]",
    );

    fireEvent.click(pinned);
    expect(onSelect).toHaveBeenCalledWith("conv_1");
    expect(onClose).toHaveBeenCalledOnce();

    view.rerender(
      <AgentHistorySidebar
        conversations={[]}
        activeConversationId={null}
        mode="desktop"
        surface="puppy"
        onCreateNew={onCreate}
        onSelectConversation={onSelect}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );
    expect(screen.getByTestId("agent-history-pinned-puppy")).toHaveTextContent("On-device");
    expect(screen.getByTestId("agent-history-puppy-subtitle")).toHaveTextContent(
      "Chats stay on your device.",
    );
    fireEvent.click(screen.getByTestId("agent-history-pinned-puppy"));
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("restores the Main chat 3-dot Clear chat menu with Clear main chat confirmation", async () => {
    const onClearMainChat = vi.fn();
    const onDelete = vi.fn();
    render(
      <AgentHistorySidebar
        conversations={[
          {
            id: "conv_main",
            title: "One",
            is_main_chat: true,
            status: "active",
            message_count: 4,
            updated_at: new Date().toISOString(),
          },
          {
            id: "conv_other",
            title: "Trip planning",
            is_main_chat: false,
            status: "active",
            message_count: 2,
            updated_at: new Date().toISOString(),
          },
        ]}
        activeConversationId="conv_main"
        pinnedOneConversationId="conv_main"
        oneStreamActive
        mode="mobile"
        surface="one"
        onSelectOneStream={vi.fn()}
        onClearMainChat={onClearMainChat}
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={onDelete}
      />,
    );

    const menuTrigger = screen.getByTestId("agent-history-pinned-one-menu");
    fireEvent.keyDown(menuTrigger, { key: "Enter" });
    const clearItem = await screen.findByTestId("agent-history-clear-main-chat");
    expect(clearItem).toHaveTextContent("Clear chat");
    fireEvent.click(clearItem);

    expect(await screen.findByText("Clear main chat?")).toBeVisible();
    expect(screen.getByText(/Your saved Memory and other chats stay untouched/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear chat" }));
    expect(onClearMainChat).toHaveBeenCalledWith("conv_main");
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("displays totalFocusedCount beyond a capped 19-row focused page in the mobile Chats badge", () => {
    const nineteenFocused = Array.from({ length: 19 }, (_, idx) => ({
      id: `conv_${idx + 1}`,
      title: `Chat ${idx + 1}`,
      is_main_chat: false,
      status: "active",
      message_count: 2,
      updated_at: new Date().toISOString(),
    }));
    render(
      <AgentHistorySidebar
        conversations={[
          {
            id: "conv_main",
            title: "One",
            is_main_chat: true,
            status: "active",
            message_count: 4,
            updated_at: new Date().toISOString(),
          },
          ...nineteenFocused,
        ]}
        totalFocusedCount={20}
        activeConversationId="conv_main"
        pinnedOneConversationId="conv_main"
        oneStreamActive
        mode="mobile"
        surface="one"
        onSelectOneStream={vi.fn()}
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    expect(screen.getByTestId("agent-history-chat-count")).toHaveTextContent("20");
    expect(screen.getByText("Other chats")).toBeInTheDocument();
  });

  it("strips raw markdown from chat search excerpts across web and native projections and dedups to one best hit per chat", async () => {
    const rawExcerpt = "Saved **ZQXTEST27** for [Jaipur](https://example.com) and `aisle seat`";
    const hit = { conversation: conversations[0], messageId: "m-1", excerpt: rawExcerpt, createdAt: null };
    const search = {
      query: "ZQXTEST27",
      results: [hit],
      pending: false,
      error: false,
      incomplete: false,
      hasMore: false,
      limited: false,
      setQuery: vi.fn(),
      more: vi.fn(),
      retry: vi.fn(),
    };
    renderSidebar({ search, onSelectSearchResult: vi.fn() });
    expect(stripSearchExcerptMarkdown(rawExcerpt)).toBe("Saved ZQXTEST27 for Jaipur and aisle seat");
    expect(screen.getByText("ZQXTEST27").tagName).toBe("MARK");
    expect(screen.queryByText(/\*\*ZQXTEST27\*\*/)).toBeNull();

    const projection = nativeHistoryProjection({
      owner: "owner",
      vaultEpoch: 1,
      ready: true,
      open: true,
      surface: "one",
      conversations,
      selected: null,
      pending: null,
      loading: false,
      search,
      selectSearchResult: vi.fn(),
      create: vi.fn(),
      select: vi.fn(),
      rename: vi.fn(),
      remove: vi.fn(),
      setOpen: vi.fn(),
    });
    expect(projection.sections.find((section) => section.id === "search-results")?.rows[0]?.label).toBe(
      "Saved ZQXTEST27 for Jaipur and aisle seat",
    );

    vi.useFakeTimers();
    try {
      publishValidatedAuthSessionOwner("dedup-owner");
      const firstChat = conversations[0];
      const secondChat = { ...conversations[0], id: "conv_2", title: "Jaipur trip" };
      vi.mocked(searchAgentChatHistory)
        .mockReset()
        .mockResolvedValueOnce({
          results: [
            { conversation: firstChat, messageId: "m-1", excerpt: "First **ZQXTEST27** match", createdAt: null },
            { conversation: firstChat, messageId: "m-2", excerpt: "Second ZQXTEST27 match in same chat", createdAt: null },
          ],
          nextCursor: "page-2",
          incomplete: false,
        })
        .mockResolvedValueOnce({
          results: [
            { conversation: firstChat, messageId: "m-3", excerpt: "Duplicate chat on page 2", createdAt: null },
          ],
          nextCursor: "page-3",
          incomplete: false,
        })
        .mockResolvedValueOnce({
          results: [
            { conversation: secondChat, messageId: "m-4", excerpt: "Match in second chat", createdAt: null },
          ],
          nextCursor: null,
          incomplete: false,
        });
      const hook = renderHook(() =>
        useChatHistorySearch({
          owner: "dedup-owner",
          epoch: snapshotVaultSessionEpoch(),
          enabled: true,
          open: true,
          token: () => "synthetic-owner-token",
          vaultKey: "0f".repeat(32),
        }),
      );
      act(() => hook.result.current.setQuery("ZQXTEST27"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(hook.result.current.results).toHaveLength(1);
      expect(hook.result.current.results[0]?.messageId).toBe("m-1");

      act(() => hook.result.current.more());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(hook.result.current.results.map((row) => row.conversation.id)).toEqual(["conv_1", "conv_2"]);
      hook.unmount();
    } finally {
      publishValidatedAuthSessionOwner(null);
      vi.useRealTimers();
    }
  });

  it("keeps the full prompt title without markdown markers", () => {
    const label = displayConversationLabel({
      ...conversations[0],
      title: "**Remember** that my cousin AaravZqx lives in Jaipur near Hawa Mahal Palace",
    });
    expect(label).toBe(
      "Remember that my cousin AaravZqx lives in Jaipur near Hawa Mahal Palace",
    );
  });

  it("shows unified cloud, Puppy, and desktop-only local chats with execution and storage labels", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const selectOrigin = vi.fn();
    const renameCloud = vi.fn();
    const deleteCloud = vi.fn();
    const unifiedRows: AgentChatConversation[] = [
      { ...conversations[0], id: "cloud_1", title: "Cloud thread", chat_origin: "cloud" },
      { ...conversations[0], id: "puppy_1", title: "Puppy thread", chat_origin: "puppy" },
      { ...conversations[0], id: "local_1", title: "Local thread", chat_origin: "local" },
    ];

    try {
      // Off desktop (web/iOS/Android): local chats never appear.
      Reflect.deleteProperty(window, "__HUSHH_DESKTOP__");
      const webView = renderSidebar({
        conversations: unifiedRows,
        activeConversationId: "cloud_1",
        showOriginLabels: true,
        onSelectConversationOrigin: selectOrigin,
        onRenameConversation: renameCloud,
        onDeleteConversation: deleteCloud,
      });
      expect(screen.getByText("Cloud thread")).toBeInTheDocument();
      expect(screen.getByText("Puppy thread")).toBeInTheDocument();
      expect(screen.queryByText("Local thread")).toBeNull();
      expect(screen.getByText("Cloud")).toBeInTheDocument();
      expect(screen.getByText("Paired computer")).toBeInTheDocument();
      expect(screen.queryByText("This computer")).toBeNull();
      webView.unmount();

      // On the owning desktop computer: all three appear in one list with clear labels.
      Object.assign(window, { __HUSHH_DESKTOP__: {} });
      renderSidebar({
        conversations: unifiedRows,
        activeConversationId: "cloud_1",
        showOriginLabels: true,
        onSelectConversationOrigin: selectOrigin,
        onRenameConversation: renameCloud,
        onDeleteConversation: deleteCloud,
      });

      const localRow = screen.getByRole("button", { name: /^Local thread/ });
      expect(within(localRow).getByText("This computer")).toBeInTheDocument();
      expect(within(localRow).getByText("Saved on this computer")).toBeInTheDocument();
      const puppyRow = screen.getByRole("button", { name: /^Puppy thread/ });
      expect(within(puppyRow).getByText("Paired computer")).toBeInTheDocument();
      expect(within(puppyRow).getByText("Saved in cloud")).toBeInTheDocument();
      const cloudRow = screen.getByRole("button", { name: /^Cloud thread/ });
      expect(within(cloudRow).getByText("Cloud")).toBeInTheDocument();
      expect(within(cloudRow).getByText("Saved in cloud")).toBeInTheDocument();

      // Only the owned cloud row exposes rename/delete actions.
      expect(screen.getByRole("button", { name: "Open actions for Cloud thread" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Open actions for Puppy thread" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Open actions for Local thread" })).toBeNull();

      // Selecting local/Puppy routes through origin callback without hitting cloud fetch or edit handlers.
      fireEvent.click(localRow);
      expect(selectOrigin).toHaveBeenCalledWith("local_1", "local");
      fireEvent.click(puppyRow);
      expect(selectOrigin).toHaveBeenCalledWith("puppy_1", "puppy");
      expect(renameCloud).not.toHaveBeenCalled();
      expect(deleteCloud).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, "__HUSHH_DESKTOP__");
      fetchSpy.mockRestore();
    }
  });

  it("uses Chats heading without contradictory subtitle on unified Puppy surface and routes cross-origin clicks", () => {
    const selectOrigin = vi.fn();
    const unifiedRows: AgentChatConversation[] = [
      { ...conversations[0], id: "cloud_1", title: "Cloud thread", chat_origin: "cloud" },
      { ...conversations[0], id: "puppy_1", title: "Puppy thread", chat_origin: "puppy" },
    ];
    const view = renderSidebar({
      conversations: unifiedRows,
      activeConversationId: "puppy_1",
      mode: "mobile",
      surface: "puppy",
      showOriginLabels: true,
      onSelectConversationOrigin: selectOrigin,
    });

    expect(screen.getByRole("heading", { name: "Chats" })).toBeInTheDocument();
    expect(screen.queryByText("Puppy chats")).toBeNull();
    expect(screen.queryByTestId("agent-history-puppy-subtitle")).toBeNull();
    expect(screen.queryByText("Chats stay on your device.")).toBeNull();

    // Tapping cloud row switches cleanly via origin callback.
    fireEvent.click(screen.getByRole("button", { name: /^Cloud thread/ }));
    expect(selectOrigin).toHaveBeenLastCalledWith("cloud_1", "cloud");

    // Tapping pinned Puppy routes to Puppy row, never cloud_1.
    fireEvent.click(screen.getByTestId("agent-history-pinned-puppy"));
    expect(selectOrigin).toHaveBeenLastCalledWith("puppy_1", "puppy");

    // Desktop unified Puppy view also uses Chats without contradictory subtitle.
    view.rerender(
      <AgentHistorySidebar
        conversations={unifiedRows}
        activeConversationId={null}
        mode="desktop"
        surface="puppy"
        showOriginLabels
        onSelectConversationOrigin={selectOrigin}
        onCreateNew={vi.fn()}
        onSelectConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );
    expect(screen.queryByText("Puppy chats")).toBeNull();
    expect(screen.queryByText("Chats stay on your device.")).toBeNull();
    expect(screen.getByText("Chats")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("agent-history-pinned-puppy"));
    expect(selectOrigin).toHaveBeenLastCalledWith("puppy_1", "puppy");
  });

  it("wraps origin labels with flex spacing and no middot separator", () => {
    renderSidebar({
      conversations: [{ ...conversations[0], id: "local_1", title: "Local chat", chat_origin: "local" }],
      ownedOrigin: "local",
      showOriginLabels: true,
    });
    const originRow = document.querySelector<HTMLElement>("[data-agent-history-row-origin='local']");
    expect(originRow).not.toBeNull();
    expect(originRow).toHaveClass("flex", "flex-wrap", "gap-x-2", "gap-y-0.5");
    expect(originRow?.textContent).not.toContain("·");
    expect(originRow?.textContent).not.toContain("...");
    expect(within(originRow!).getByText("This computer")).toBeInTheDocument();
    expect(within(originRow!).getByText("Saved on this computer")).toBeInTheDocument();
  });

  it("shows a compact Local chats locked notice with an Unlock button on desktop", () => {
    const onUnlock = vi.fn();
    renderSidebar({
      conversations: [{ ...conversations[0], id: "cloud_1", title: "Cloud chat", chat_origin: "cloud" }],
      showOriginLabels: true,
      localChatsLocked: true,
      onUnlockLocalChats: onUnlock,
    });
    const notice = screen.getByTestId("agent-history-local-locked");
    expect(notice).toHaveTextContent("Local chats locked");
    fireEvent.click(screen.getByTestId("agent-history-unlock-local"));
    expect(onUnlock).toHaveBeenCalledOnce();
  });

  it("projects unified cloud and Puppy rows with origin labels on native history and excludes local rows off desktop", async () => {
    const selectOrigin = vi.fn();
    const rename = vi.fn();
    const remove = vi.fn();
    Reflect.deleteProperty(window, "__HUSHH_DESKTOP__");
    const unifiedRows: AgentChatConversation[] = [
      { ...conversations[0], id: "cloud_1", title: "Cloud thread", chat_origin: "cloud" },
      { ...conversations[0], id: "puppy_1", title: "Puppy thread", chat_origin: "puppy" },
      { ...conversations[0], id: "local_1", title: "Local thread", chat_origin: "local" },
    ];
    const { sections, actions } = nativeHistoryProjection({
      owner: "owner",
      vaultEpoch: 1,
      ready: true,
      open: true,
      surface: "one",
      conversations: unifiedRows,
      showOriginLabels: true,
      selectOrigin,
      selected: "cloud_1",
      pending: null,
      loading: false,
      create: vi.fn(),
      select: vi.fn(),
      rename,
      remove,
      setOpen: vi.fn(),
    });
    const rows = sections.filter(section => section.id.startsWith("group-")).flatMap(section => section.rows);
    expect(rows.map(row => row.label)).toEqual(["Cloud thread", "Puppy thread"]);
    const cloudRow = rows.find(row => row.label === "Cloud thread")!;
    const puppyRow = rows.find(row => row.label === "Puppy thread")!;
    expect(cloudRow.detail).toContain("Cloud, Saved in cloud");
    expect(puppyRow.detail).toContain("Paired computer, Saved in cloud");
    expect(cloudRow.renameActionId).toBeDefined();
    expect(cloudRow.deleteActionId).toBeDefined();
    expect(puppyRow.renameActionId).toBeUndefined();
    expect(puppyRow.deleteActionId).toBeUndefined();
    const choice = {
      documentId: "public", ownerEpoch: "opaque", ownerGeneration: 1, revision: 1,
      family: "history" as const, updateSequence: 1, privacyGeneration: 0,
      sequence: 1, interactionGeneration: 1, action: "row" as const,
    };
    await actions.rows.get(puppyRow.id)?.({ ...choice, rowId: puppyRow.id });
    expect(selectOrigin).toHaveBeenCalledWith("puppy_1", "puppy");
  });

  it("cancels inline rename on Escape without closing the drawer, resets on drawer close, and supports double-click and blur save", async () => {
    const rename = vi.fn().mockResolvedValue(undefined);
    const outerKeyDown = vi.fn();
    const untitled: AgentChatConversation = {
      ...conversations[0],
      id: "conv_untitled",
      title: "New chat",
    };
    const { rerender } = render(
      <div onKeyDown={outerKeyDown}>
        <AgentHistorySidebar
          conversations={[untitled]}
          activeConversationId="conv_untitled"
          drawerOpen
          mode="mobile"
          onCreateNew={vi.fn()}
          onSelectConversation={vi.fn()}
          onRenameConversation={rename}
          onDeleteConversation={vi.fn()}
        />
      </div>,
    );

    // Double-clicking an editable untitled row enters rename with empty input + placeholder.
    fireEvent.doubleClick(screen.getByRole("button", { name: /^New chat/ }));
    const input = await screen.findByRole("textbox", { name: "Rename chat" });
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "Chat name");

    // Escape cancels rename and stops propagation so the parent drawer stays open.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Rename chat" })).toBeNull();

    // Blur commits a valid edited title cleanly.
    fireEvent.doubleClick(screen.getByRole("button", { name: /^New chat/ }));
    const secondInput = await screen.findByRole("textbox", { name: "Rename chat" });
    fireEvent.change(secondInput, { target: { value: "Trip to Tokyo" } });
    await act(async () => {
      fireEvent.blur(secondInput);
    });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith("conv_untitled", "Trip to Tokyo");

    // Closing the drawer clears active rename state so reopening never traps the row in edit mode.
    fireEvent.doubleClick(screen.getByRole("button", { name: /^New chat/ }));
    expect(await screen.findByRole("textbox", { name: "Rename chat" })).toBeInTheDocument();
    rerender(
      <div onKeyDown={outerKeyDown}>
        <AgentHistorySidebar
          conversations={[untitled]}
          activeConversationId="conv_untitled"
          drawerOpen={false}
          mode="mobile"
          onCreateNew={vi.fn()}
          onSelectConversation={vi.fn()}
          onRenameConversation={rename}
          onDeleteConversation={vi.fn()}
        />
      </div>,
    );
    rerender(
      <div onKeyDown={outerKeyDown}>
        <AgentHistorySidebar
          conversations={[untitled]}
          activeConversationId="conv_untitled"
          drawerOpen
          mode="mobile"
          onCreateNew={vi.fn()}
          onSelectConversation={vi.fn()}
          onRenameConversation={rename}
          onDeleteConversation={vi.fn()}
        />
      </div>,
    );
    expect(screen.queryByRole("textbox", { name: "Rename chat" })).toBeNull();
  });

  it("hides Cloud and Saved in cloud labels on One chat rows when showOriginLabels is omitted while preserving origin routing", () => {
    const selectOrigin = vi.fn();
    renderSidebar({
      conversations: [
        { ...conversations[0], id: "cloud_only", title: "Portfolio Review", chat_origin: "cloud" },
      ],
      activeConversationId: "cloud_only",
      onSelectConversationOrigin: selectOrigin,
    });
    expect(screen.getByText("Portfolio Review")).toBeInTheDocument();
    expect(screen.queryByText("Cloud")).toBeNull();
    expect(screen.queryByText("Saved in cloud")).toBeNull();
    expect(document.querySelector("[data-agent-history-row-origin]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Portfolio Review/ }));
    expect(selectOrigin).toHaveBeenCalledWith("cloud_only", "cloud");
  });

  it("cancels Safari/iOS pointerDown+blur without committing, deduplicates in-flight submits, and preserves input on failure", async () => {
    const deferred = Promise.withResolvers<void>();
    const rename = vi
      .fn()
      .mockReturnValueOnce(deferred.promise)
      .mockRejectedValueOnce(new Error("CHAT_RENAME_FAILED"));
    renderSidebar({
      conversations: [{ ...conversations[0], id: "conv_ios", title: "New chat" }],
      activeConversationId: "conv_ios",
      onRenameConversation: rename,
    });

    // Safari/iOS Cancel tap: pointerDown on Cancel, then input blur with null relatedTarget, then click.
    fireEvent.doubleClick(screen.getByRole("button", { name: /^New chat/ }));
    const input = await screen.findByRole("textbox", { name: "Rename chat" });
    fireEvent.change(input, { target: { value: "Should Not Save" } });
    const cancelBtn = screen.getByRole("button", { name: "Cancel rename" });
    fireEvent.pointerDown(cancelBtn);
    fireEvent.blur(input, { relatedTarget: null });
    fireEvent.click(cancelBtn);
    expect(rename).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Rename chat" })).toBeNull();

    // Concurrent submit + blur while rename is in flight calls onRenameConversation once.
    fireEvent.doubleClick(screen.getByRole("button", { name: /^New chat/ }));
    const editInput = await screen.findByRole("textbox", { name: "Rename chat" });
    fireEvent.change(editInput, { target: { value: "Q4 Portfolio" } });
    const form = editInput.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.blur(editInput, { relatedTarget: null });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(editInput).toBeDisabled();
    await act(async () => {
      deferred.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("textbox", { name: "Rename chat" })).toBeNull();

    // Failed rename preserves typed input so the user can retry without retyping.
    fireEvent.doubleClick(screen.getByRole("button", { name: /^New chat/ }));
    const retryInput = await screen.findByRole("textbox", { name: "Rename chat" });
    fireEvent.change(retryInput, { target: { value: "Tax Prep 2026" } });
    await act(async () => {
      fireEvent.submit(retryInput.closest("form")!);
      await Promise.resolve();
    });
    expect(rename).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("textbox", { name: "Rename chat" })).toHaveValue("Tax Prep 2026");
  });
});
