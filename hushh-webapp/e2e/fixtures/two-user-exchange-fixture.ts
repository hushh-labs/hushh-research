// Browser-only offline contract fixture. No application network or browser state files.
import { Activity, createElement as h, useRef, useState, type PointerEvent } from "react";
import { createRoot } from "react-dom/client";

const panes = ["chat", "dashboard", "connect", "feed"] as const;
const names = ["One", "Dashboard", "Connect", "Feed"];
type Action = "ask" | "approve" | "decline" | "revoke" | "read";
type Reply = { state: string; answer?: string };
declare global {
  interface Window {
    relay: (action: Action) => Promise<Reply>;
  }
}
const role = document.body.dataset.role;
const fault = document.body.dataset.fault;
const button = (name: string, onClick: () => void) => h("button", { onClick }, name);

function Exchange() {
  const [reply, setReply] = useState<Reply>({ state: "idle" });
  const send = async (action: Action) => setReply(await window.relay(action));
  return h("section", { "aria-label": "Exchange" },
    button("Check delivery", () => send("read")),
    role === "B" && button("Request work summary", () => send("ask")),
    role === "A" && reply.state === "pending" && button("Decline", () => send("decline")),
    role === "A" && reply.state === "pending" && button("Approve work summary", () => send("approve")),
    role === "A" && reply.state === "approved" && button("Revoke", () => send("revoke")),
    h("output", { "data-exchange": true }, reply.state),
    h("article", null, reply.answer),
  );
}

function Catalog() {
  const [enabled, setEnabled] = useState(false);
  const [visible, setVisible] = useState(false);
  const cached = useRef<boolean | null>(null);
  return h("section", { "aria-label": "Scope" },
    h("button", { role: "switch", "aria-checked": enabled, onClick() {
      setEnabled(!enabled);
      if (!(fault === "stale" && enabled)) cached.current = null;
    } }, "Work summary"),
    button("Discover", () => { cached.current ??= enabled; setVisible(cached.current); }),
    h("output", { "data-catalog": true }, visible ? "Work summary" : "Private"),
  );
}

function PrivateDeck({ lock }: { lock: () => void }) {
  const [active, setActive] = useState(0);
  return h("main", null,
    h("div", { "data-app-top-bar": true },
      h("div", { "data-testid": "app-top-shell-layout" },
        h("div", { className: "app-top-shell-frame" },
          h("header", { "data-testid": "top-app-bar-header" },
            h("div", { "data-testid": "top-app-bar-row" },
              h("div", { "data-testid": "top-app-bar-breadcrumb-row" }, names[active])))))),
    ...panes.map((pane, index) =>
      h(Activity, { key: pane, mode: active === index ? "visible" : "hidden", children:
        h("section", { "data-retained-tab-pane": pane },
          h("div", { "data-app-scroll-root": true },
            h("div", { "data-app-shell-content": true },
              index === 0 ? h("textarea", { "aria-label": "Private draft" }) : names[index]))) })),
    role === "A" && h(Catalog),
    h(Exchange),
    button("Lock vault", lock),
    h("nav", {
      className: "kai-bottom-nav-pill", role: "radiogroup", "aria-label": "Route navigation",
      onPointerDown(e: PointerEvent<HTMLElement>) {
        e.currentTarget.dataset.start = String(e.clientX);
        if (e.pointerType === "touch") e.currentTarget.setPointerCapture(e.pointerId);
      },
      onPointerUp(e: PointerEvent<HTMLElement>) {
        if (e.pointerType !== "touch") return;
        const rect = e.currentTarget.getBoundingClientRect();
        const index = Math.floor(((e.clientX - rect.left) / rect.width) * panes.length);
        if (Math.abs(e.clientX - Number(e.currentTarget.dataset.start)) > 10 && panes[index]) setActive(index);
      },
    }, ...names.map((name, index) => h("button", {
      key: name, role: "radio", "aria-checked": active === index,
      onClick: () => setActive(index),
    }, name))),
  );
}

function App() {
  const [locked, setLocked] = useState(true);
  if (locked) return button("Unlock vault", () => setLocked(false));
  return h(PrivateDeck, { lock() {
    const draft = document.querySelector("textarea")?.value;
    if (draft && fault === "storage") window.sessionStorage.setItem("fault", draft);
    setLocked(true);
  } });
}

createRoot(document.getElementById("root")!).render(h(App));
