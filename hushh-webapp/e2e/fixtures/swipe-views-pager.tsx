import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { SwipeViews } from "@hushh/morphy/ui/swipe-views";

/**
 * The shipping pager with real Embla, laid out the way pages lay it out: a
 * centred column inside the app scroll root, no positioned ancestor, and a
 * notice that can leave from above it. `window.__pager` records what the page
 * was told and when.
 */
type Report = { kind: "change" | "commit"; value: string; at: number };
declare global { interface Window { __pager: Report[] } }

const OPTIONS = [
  { value: "first", label: "First" },
  { value: "second", label: "Second" },
  { value: "third", label: "Third" },
];
const params = new URLSearchParams(location.search);
const panelGap = Number(params.get("gap") ?? 0);
const noticePlace = params.get("notice");
const optimistic = params.get("select") === "optimistic";
const fullHeight = params.get("column") === "full";
window.__pager = [];

function Notice({ onClose }: { onClose: () => void }) {
  return (
    <div data-testid="notice" style={{ height: 160 }}>
      <button type="button" onClick={onClose}>Close notice</button>
    </div>
  );
}

function Page() {
  const [value, setValue] = useState("first");
  const [notice, setNotice] = useState(Boolean(noticePlace));
  const close = () => setNotice(false);
  useEffect(() => {
    const reopen = () => setNotice(true);
    window.addEventListener("fixture:open-notice", reopen);
    return () => window.removeEventListener("fixture:open-notice", reopen);
  }, []);
  return (
    <div style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
      {notice && noticePlace === "outside" ? <Notice onClose={close} /> : null}
      <main data-app-scroll-root="true" style={{ position: "relative", flex: "1 1 0", minHeight: 0, overflowY: "auto" }}>
        <div style={{ maxWidth: 816, margin: "0 auto", ...(fullHeight ? { minHeight: "100%" } : null) }}>
          {notice && noticePlace === "inside" ? <Notice onClose={close} /> : null}
          <SwipeViews
            options={OPTIONS}
            tabSetId="fixture"
            activeValue={value}
            viewportMinHeight="fill"
            heightMode="active"
            panelGap={panelGap}
            holdHeightDuringTransition={false}
            onSelectionChange={(next) => {
              window.__pager.push({ kind: "change", value: next, at: performance.now() });
              if (optimistic) setValue(next);
            }}
            onSelectionCommit={(next) => {
              window.__pager.push({ kind: "commit", value: next, at: performance.now() });
              setValue(next);
            }}
          >
            {OPTIONS.map((option) => (
              <div key={option.value} data-testid={`pane-${option.value}`} style={{ padding: 16 }}>{option.label} pane</div>
            ))}
          </SwipeViews>
        </div>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
