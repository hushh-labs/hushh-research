// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vitest";

import { ignoreTapBehindChatBars } from "@/components/agent/one-header-pill-geometry";

const bar = (rect: Partial<DOMRect>) => ({ getBoundingClientRect: () => rect as DOMRect });

function chat(press: () => void, centered = true, messageBar = bar({ top: 0, height: 0 })) {
  const view = render(
    <section data-one-chat-split-section="true">
      <div className="agent-chat-header" data-one-centered-header={centered ? "true" : undefined}>
        <div data-agent-chat-identity-pill="true" />
      </div>
      <div data-one-transcript-viewport="true" onClickCapture={(event) => ignoreTapBehindChatBars(event, messageBar)}>
        <button onClick={press}>Decline</button>
        {createPortal(<button onClick={press}>In a dialog</button>, document.body)}
      </div>
    </section>,
  );
  vi.spyOn(view.container.querySelector("[data-agent-chat-identity-pill]")!, "getBoundingClientRect")
    .mockReturnValue({ bottom: 121 } as DOMRect);
}

it("ignores a tap on a button hidden behind the header, and only that", () => {
  const press = vi.fn();
  chat(press);
  const decline = screen.getByRole("button", { name: "Decline" });
  fireEvent.click(decline, { clientY: 60, detail: 1 });
  expect(press).not.toHaveBeenCalled();
  fireEvent.click(decline, { clientY: 121, detail: 1 });
  expect(press).toHaveBeenCalledTimes(1);
  // Return or Space on a focused button.
  fireEvent.click(decline, { clientY: 0, detail: 0 });
  expect(press).toHaveBeenCalledTimes(2);
  // A dialog opened from the chat covers the header.
  fireEvent.click(screen.getByRole("button", { name: "In a dialog" }), { clientY: 60, detail: 1 });
  expect(press).toHaveBeenCalledTimes(3);
});

it("leaves the compact header alone", () => {
  const press = vi.fn();
  chat(press, false);
  fireEvent.click(screen.getByRole("button", { name: "Decline" }), { clientY: 60, detail: 1 });
  expect(press).toHaveBeenCalledTimes(1);
});

it("ignores a tap on a button hidden behind or below the message bar", () => {
  const press = vi.fn();
  chat(press, true, bar({ top: 734, height: 48 }));
  const decline = screen.getByRole("button", { name: "Decline" });
  fireEvent.click(decline, { clientY: 734, detail: 1 });
  fireEvent.click(decline, { clientY: 830, detail: 1 });
  expect(press).not.toHaveBeenCalled();
  fireEvent.click(decline, { clientY: 733, detail: 1 });
  expect(press).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "In a dialog" }), { clientY: 800, detail: 1 });
  expect(press).toHaveBeenCalledTimes(2);
});
