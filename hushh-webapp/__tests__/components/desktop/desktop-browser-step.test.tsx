/** Guards that the app waits for the browser, can stop waiting, and always reads the result afterwards. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DesktopBrowserStep } from "@/components/desktop/desktop-browser-step";

const finishInBrowser = vi.fn();
const cancel = vi.fn();
const onFinished = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  window.__HUSHH_DESKTOP__ = { account: { finishInBrowser, cancel } as never };
  render(<DesktopBrowserStep task={{ kind: "phone" }} label="Verify" onFinished={onFinished} />);
});
afterEach(() => { delete window.__HUSHH_DESKTOP__; });

it("waits, then reads the result", async () => {
  let comeBack!: (done: boolean) => void;
  finishInBrowser.mockReturnValue(new Promise((resolve) => { comeBack = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  expect(finishInBrowser).toHaveBeenCalledWith({ kind: "phone" });
  expect(screen.getByRole("button", { name: "Waiting for your browser" })).toBeDisabled();
  expect(onFinished).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(cancel).toHaveBeenCalledOnce();
  comeBack(false);
  await waitFor(() => expect(onFinished).toHaveBeenCalledExactlyOnceWith(false));
  expect(await screen.findByRole("button", { name: "Verify" })).toBeEnabled();
});

it("says in the app's own words why the browser didn't open", async () => {
  finishInBrowser.mockRejectedValue(
    new Error("Error invoking remote method 'x': Error: One can’t be reached."),
  );
  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  expect((await screen.findByRole("alert")).textContent).toBe("One can’t be reached.");
  expect(onFinished).not.toHaveBeenCalled();
});
