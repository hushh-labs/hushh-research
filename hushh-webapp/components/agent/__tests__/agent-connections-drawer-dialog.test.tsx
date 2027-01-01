import { useRef, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentConnectionsDrawer } from "@/components/agent/agent-connections-drawer";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useBackLayer } from "@/lib/navigation/back-layers";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("next/navigation", () => ({ usePathname: () => "/one" }));

function Detail() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>View Drive update</button>
    <Sheet modal open={open} onOpenChange={setOpen}>
      <SheetContent side="left" data-chat-detail-pane className="profile-pane-sheet"><SheetTitle>Drive sharing</SheetTitle></SheetContent>
    </Sheet>
  </>;
}

function Harness({ renderer = "web" }: { renderer?: "web" | "preparing" | "native" | "blocked" }) {
  const [open, setOpen] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return <AgentConnectionsDrawer open={open} onOpenChange={setOpen} mode="chats"
    externalModalOpen={false} chats={<Detail />} connections={null} triggerRef={triggerRef} historyRenderer={renderer} />;
}

describe("chat drawer dialog layering", () => {
  const animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getAnimations");
  beforeEach(() => { Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] }); });
  afterEach(() => {
    if (animationDescriptor) Object.defineProperty(Element.prototype, "getAnimations", animationDescriptor);
    else Reflect.deleteProperty(Element.prototype, "getAnimations");
  });
  it("never mounts an interactive web History during native preparation, admission or uncertain retirement", () => {
    const view = render(<Harness renderer="preparing" />);
    for (const renderer of ["preparing", "native", "blocked"] as const) {
      view.rerender(<Harness renderer={renderer} />);
      expect(screen.queryByRole("button", { name: "View Drive update" })).toBeNull();
    }
    view.rerender(<Harness renderer="web" />);
    expect(screen.getByRole("button", { name: "View Drive update" })).toBeVisible();
  });
  it.each([false, true])("admits early keyboard navigation before entry autofocus (reverse=%s)", async (shiftKey) => {
    const close = vi.fn();
    const trigger = { current: null };
    render(<AgentConnectionsDrawer open onOpenChange={close} mode="chats"
      triggerRef={trigger} externalModalOpen={false}
      chats={<><button>First history action</button><button>Last history action</button></>} connections={null} />);
    const first = screen.getByRole("button", { name: "First history action" });
    const last = screen.getByRole("button", { name: "Last history action" });
    // JSDOM has no layout; admit just these real DOM controls as rendered.
    for (const button of [first, last]) Object.defineProperty(button, "offsetParent", { configurable: true, value: document.body });
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, { key: "Tab", shiftKey })).toBe(false);
    expect(shiftKey ? last : first).toHaveFocus();
    const intercepted = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    intercepted.preventDefault();
    document.body.dispatchEvent(intercepted);
    expect(shiftKey ? last : first).toHaveFocus();
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
  });
  it("keeps the mobile chat drawer open when Escape closes a Drive detail", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "View Drive update" }));
    const detail = await screen.findByRole("dialog", { name: "Drive sharing" });
    fireEvent.keyDown(detail, { key: "Escape" });
    await waitFor(() => expect(detail).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Agent chat history" })).toBeVisible();
  });
  it("preserves connector state across the separate modal and History navigation", async () => {
    const dismiss = vi.fn();
    function Journey({ external = false }: { external?: boolean }) {
      const [mode, setMode] = useState<"chats" | "connections">("chats");
      const trigger = useRef<HTMLButtonElement>(null);
      useBackLayer("/one", mode === "connections" ? 2 : 0, () => { setMode("chats"); return true; });
      return <AgentConnectionsDrawer open onOpenChange={dismiss} mode={mode} triggerRef={trigger} externalModalOpen={external}
        chats={<button onClick={() => setMode("connections")}>Open connectors</button>}
        connections={<><input aria-label="Synthetic connector draft" /><button onClick={() => setMode("chats")}>Back to chats</button></>} />;
    }
    const view = render(<Journey />);
    const history = await screen.findByRole("dialog", { name: "Agent chat history" });
    fireEvent.click(screen.getByRole("button", { name: "Open connectors" }));
    expect(screen.getByRole("dialog", { name: "Connectors", exact: true })).not.toBe(history);
    expect(screen.queryByRole("dialog", { name: "Agent chat history" })).toBeNull();
    const field = screen.getByRole("textbox", { name: "Synthetic connector draft" });
    fireEvent.change(field, { target: { value: "public draft" } });
    fireEvent.keyDown(screen.getByRole("button", { name: "Drag down to close" }), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Agent chat history" })).toBeVisible();
    expect(dismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open connectors" }));
    expect(screen.getByRole("textbox", { name: "Synthetic connector draft" })).toBe(field);
    expect(field).toHaveValue("public draft");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    view.rerender(<Journey external />);
    fireEvent.keyDown(document.body, { key: "Escape" });
    view.rerender(<Journey />);
    expect(screen.getByRole("dialog", { name: "Connectors", exact: true })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Synthetic connector draft" })).toHaveValue("public draft");
    expect(dismiss).not.toHaveBeenCalled();
  });
  it("refuses delayed web focus restoration after native presentation takes ownership", async () => {
    function Journey({ renderer }: { renderer: "web" | "blocked" }) {
      const trigger = useRef<HTMLButtonElement>(null);
      return <><button ref={trigger}>History trigger</button><AgentConnectionsDrawer open mode="connections"
        onOpenChange={vi.fn()} triggerRef={trigger} externalModalOpen={false} historyRenderer={renderer}
        chats={null} connections={<input aria-label="Synthetic connector draft" />} /></>;
    }
    const view = render(<Journey renderer="web" />);
    await screen.findByRole("dialog", { name: "Connectors", exact: true });
    const trigger = screen.getByRole("button", { name: "History trigger", hidden: true });
    const focus = vi.spyOn(trigger, "focus");
    view.rerender(<Journey renderer="blocked" />);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(screen.queryByRole("dialog", { name: "Connectors", exact: true })).toBeNull();
    expect(focus).not.toHaveBeenCalled();
  });

  it("never auto-focuses search input on drawer open even when search precedes New chat in DOM order", async () => {
    const trigger = { current: null };
    render(
      <AgentConnectionsDrawer
        open
        onOpenChange={vi.fn()}
        mode="chats"
        triggerRef={trigger}
        externalModalOpen={false}
        chats={
          <div data-agent-history-search-controls>
            <input type="search" aria-label="Search chats" />
            <button type="button" data-chat-new-button>
              New chat
            </button>
          </div>
        }
        connections={null}
      />,
    );
    const searchInput = await screen.findByRole("searchbox", { name: "Search chats" });
    const newChatButton = screen.getByRole("button", { name: "New chat" });
    await waitFor(() => expect(newChatButton).toHaveFocus());
    expect(searchInput).not.toHaveFocus();
  });

  it("prioritizes Connectors, then New chat, then Close, then Controls, and falls back to the non-editable dialog panel without focusing search", async () => {
    const trigger = { current: null };

    // 1. Connectors wins over New chat and Search.
    const view1 = render(
      <AgentConnectionsDrawer
        open
        onOpenChange={vi.fn()}
        mode="chats"
        triggerRef={trigger}
        externalModalOpen={false}
        chats={
          <>
            <span data-agent-history-close>
              <button type="button">Close history</button>
            </span>
            <input type="search" aria-label="Search chats" />
            <button type="button" data-chat-new-button>
              New chat
            </button>
            <button type="button" data-chat-connectors-button>
              Open Connectors
            </button>
          </>
        }
        connections={null}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open Connectors" })).toHaveFocus(),
    );
    view1.unmount();

    // 2. When Connectors and New chat are absent/disabled, Close button wins over Search.
    const view2 = render(
      <AgentConnectionsDrawer
        open
        onOpenChange={vi.fn()}
        mode="chats"
        triggerRef={trigger}
        externalModalOpen={false}
        chats={
          <>
            <input type="search" aria-label="Search chats" />
            <button type="button" data-chat-new-button disabled>
              New chat
            </button>
            <span data-agent-history-close>
              <button type="button">Close history</button>
            </span>
          </>
        }
        connections={null}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close history" })).toHaveFocus(),
    );
    expect(screen.getByRole("searchbox", { name: "Search chats" })).not.toHaveFocus();
    view2.unmount();

    // 3. When only an editable search input is enabled, focus falls back to the non-editable dialog panel so mobile keyboards stay closed and Escape still dismisses.
    const onOpenChange = vi.fn();
    render(
      <AgentConnectionsDrawer
        open
        onOpenChange={onOpenChange}
        mode="chats"
        triggerRef={trigger}
        externalModalOpen={false}
        chats={<input type="search" aria-label="Search chats" />}
        connections={null}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Agent chat history" });
    const searchInput = screen.getByRole("searchbox", { name: "Search chats" });
    await waitFor(() => expect(dialog).toHaveFocus());
    expect(searchInput).not.toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("closes the chat history drawer on Escape even when focus remains on a non-trigger workspace control (e.g. while streaming)", async () => {
    const close = vi.fn();
    const trigger = { current: null };
    render(
      <>
        <button type="button">Starting up status control</button>
        <AgentConnectionsDrawer
          open
          onOpenChange={close}
          mode="chats"
          triggerRef={trigger}
          externalModalOpen={false}
          chats={<button type="button">New chat</button>}
          connections={null}
        />
      </>,
    );
    await screen.findByRole("dialog", { name: "Agent chat history" });
    const workspaceControl = screen.getByRole("button", { name: "Starting up status control" });
    workspaceControl.focus();
    expect(workspaceControl).toHaveFocus();

    // Negative control: defaultPrevented Escape must not dismiss the drawer.
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    workspaceControl.dispatchEvent(prevented);
    expect(close).not.toHaveBeenCalled();

    // Unhandled Escape from the workspace control closes the drawer.
    fireEvent.keyDown(workspaceControl, { key: "Escape" });
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("unifies the left history drawer onto RetainedSidePane while preserving data-agent-history and keyboard-inset contracts", async () => {
    const trigger = { current: null };
    const view = render(
      <AgentConnectionsDrawer
        open
        onOpenChange={vi.fn()}
        mode="chats"
        triggerRef={trigger}
        externalModalOpen={false}
        chats={<button type="button">New chat</button>}
        connections={null}
      />,
    );
    const panel = await screen.findByRole("dialog", { name: "Agent chat history" });
    const scrim = document.querySelector<HTMLElement>("[data-agent-history-scrim]");
    expect(scrim).not.toBeNull();
    expect(scrim).toHaveAttribute("data-retained-side-pane-scrim", "");
    expect(scrim).toHaveAttribute("data-state", "open");
    expect(panel).toHaveAttribute("data-agent-history-drawer", "");
    expect(panel).toHaveAttribute("data-retained-side-pane", "left");
    expect(panel).toHaveAttribute("data-app-side-pane", "");
    expect(panel).toHaveAttribute("data-side-pane-side", "left");
    expect(panel).toHaveAttribute("data-native-panel-group", "history");
    expect(panel).toHaveAttribute("data-state", "open");
    expect(panel).toHaveAttribute("aria-hidden", "false");
    expect(panel.style.getPropertyValue("--kb-height")).toBe("");

    view.rerender(
      <AgentConnectionsDrawer
        open={false}
        onOpenChange={vi.fn()}
        mode="chats"
        triggerRef={trigger}
        externalModalOpen={false}
        chats={<button type="button">New chat</button>}
        connections={null}
      />,
    );
    expect(panel).toHaveAttribute("data-state", "closed");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel).toHaveAttribute("inert", "");
    expect(panel.style.getPropertyValue("--kb-height")).toBe("0px");
  });
});
