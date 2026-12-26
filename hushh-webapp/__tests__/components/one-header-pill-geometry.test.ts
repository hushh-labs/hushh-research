import { describe, expect, it } from "vitest";

import { publishOneHeaderPillGeometry } from "@/components/agent/one-header-pill-geometry";

function stubOffsets(el: HTMLElement, box: { top: number; height: number; parent: Element | null }) {
  Object.defineProperty(el, "offsetTop", { configurable: true, get: () => box.top });
  Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => box.height });
  Object.defineProperty(el, "offsetParent", { configurable: true, get: () => box.parent });
}

function centeredHeader(): { header: HTMLElement; identity: HTMLElement; pill: HTMLElement } {
  const header = document.createElement("div");
  header.className = "agent-chat-header";
  header.dataset.oneCenteredHeader = "true";
  header.innerHTML = `
    <button></button>
    <div data-agent-chat-header-region="identity">
      <div data-agent-chat-brand-tile></div>
      <div data-agent-chat-identity-pill="true"></div>
    </div>
    <div data-agent-chat-header-region="actions"></div>`;
  const identity = header.querySelector<HTMLElement>('[data-agent-chat-header-region="identity"]')!;
  const pill = header.querySelector<HTMLElement>("[data-agent-chat-identity-pill]")!;
  return { header, identity, pill };
}

describe("publishOneHeaderPillGeometry", () => {
  it("publishes the pill's transform-free layout box relative to the header", () => {
    const { header, identity, pill } = centeredHeader();
    stubOffsets(identity, { top: 8, height: 113, parent: header });
    stubOffsets(pill, { top: 69, height: 44, parent: identity });

    publishOneHeaderPillGeometry(header);

    expect(header.style.getPropertyValue("--one-header-pill-top")).toBe("77px");
    expect(header.style.getPropertyValue("--one-header-pill-height")).toBe("44px");
  });

  it("clears the geometry when the portrait is hidden, so the dim falls back to the bar row", () => {
    const { header, identity, pill } = centeredHeader();
    stubOffsets(identity, { top: 8, height: 113, parent: header });
    stubOffsets(pill, { top: 69, height: 44, parent: identity });
    publishOneHeaderPillGeometry(header);

    // display: none (split pane open) detaches the box from layout.
    stubOffsets(identity, { top: 0, height: 0, parent: null });
    stubOffsets(pill, { top: 0, height: 0, parent: null });
    publishOneHeaderPillGeometry(header);

    expect(header.style.getPropertyValue("--one-header-pill-top")).toBe("");
    expect(header.style.getPropertyValue("--one-header-pill-height")).toBe("");
  });

  it("leaves the native compact header on the bar row", () => {
    const { header, identity, pill } = centeredHeader();
    delete header.dataset.oneCenteredHeader;
    stubOffsets(identity, { top: 0, height: 44, parent: header });
    stubOffsets(pill, { top: 4, height: 36, parent: identity });

    publishOneHeaderPillGeometry(header);

    expect(header.style.getPropertyValue("--one-header-pill-top")).toBe("");
  });
});
