import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const pdf = vi.hoisted(() => ({ GlobalWorkerOptions: { workerSrc: "" }, getDocument: vi.fn() }));
vi.mock("pdfjs-dist", () => pdf);

import { FilesMediaPreviewSheet } from "@/components/files/files-media-preview-sheet";

it("gives the PDF reader its worker, without which no PDF can be shown", async () => {
  // As the real reader does: it refuses every file until it knows where its worker is.
  pdf.getDocument.mockImplementation(() => {
    if (!pdf.GlobalWorkerOptions.workerSrc) throw new Error('No "GlobalWorkerOptions.workerSrc" specified.');
    return { promise: Promise.resolve({ numPages: 3, getPage: () => new Promise(() => undefined) }), destroy: vi.fn() };
  });
  render(<FilesMediaPreviewSheet target={{ entry: { name: "Plan.pdf", mimeType: "application/pdf" }, bytes: new Uint8Array([1]), kind: "pdf" }} onClose={vi.fn()} />);
  await waitFor(() => expect(pdf.getDocument).toHaveBeenCalled());
  expect(await screen.findByText("Page 1 / 3")).toBeVisible();
  expect(screen.queryByText(/Could not render PDF/)).toBeNull();
});

it("makes a wide page fit a narrow screen without squeezing it, zooms in wider, and closes", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(354);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never);
  // As the real one: it can only be stopped as itself.
  const task = { stopped: 0, promise: Promise.resolve(), cancel() { this.stopped += 1; } };
  const getViewport = ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale });
  pdf.getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getViewport, render: () => task }) }), destroy: vi.fn() });
  const view = render(<FilesMediaPreviewSheet target={{ entry: { name: "Plan.pdf", mimeType: "application/pdf" }, bytes: new Uint8Array([1]), kind: "pdf" }} onClose={vi.fn()} />);
  const page = await screen.findByTestId("files-pdf-canvas");
  await waitFor(() => expect([page.style.width, page.style.height]).toEqual(["330px", "440px"]));
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  await waitFor(() => expect(page.style.width).toBe("390px"));
  view.unmount();
  expect(task.stopped).toBe(2);
  vi.restoreAllMocks();
});

// As the real reader: the document it gives has no way to free itself.
it.each(["is open", "still loads"])("frees the PDF when the preview closes while it %s", async (when) => {
  const loaded = Promise.withResolvers<unknown>();
  const destroy = vi.fn(async () => undefined);
  pdf.getDocument.mockClear().mockReturnValue({ promise: loaded.promise, destroy });
  const view = render(<FilesMediaPreviewSheet target={{ entry: { name: "Plan.pdf", mimeType: "application/pdf" }, bytes: new Uint8Array([1]), kind: "pdf" }} onClose={vi.fn()} />);
  await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledOnce());
  if (when === "is open") {
    loaded.resolve({ numPages: 3, getPage: () => new Promise(() => undefined) });
    expect(await screen.findByText("Page 1 / 3")).toBeVisible();
  }
  expect(destroy).not.toHaveBeenCalled();
  view.unmount();
  expect(destroy).toHaveBeenCalledOnce();
});
