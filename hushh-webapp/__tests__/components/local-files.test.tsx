// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { LocalFiles } from "@/components/local-one/local-files";
import type { LocalAgentBridge } from "@/lib/desktop/agent";
import type { LocalItem } from "@/lib/desktop/library";

const item = (changes: Partial<LocalItem>): LocalItem => ({
  id: "a",
  kind: "file",
  name: "lease.txt",
  folderId: null,
  updatedAt: 1_800_000_000_000,
  size: 1_200,
  mimeType: "text/plain",
  readable: true,
  ...changes,
});

let items: LocalItem[];
const library = {
  list: vi.fn(async () => items),
  add: vi.fn(async () => items[0]),
  createFolder: vi.fn(async () => items[0]),
  readWords: vi.fn(async () => "Deposit"),
  move: vi.fn(async () => {}),
  trash: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  search: vi.fn(async () => [{ item: items[1], excerpt: "Due March 3" }]),
};
const onAttach = vi.fn();
const nothing = () => {};

async function show() {
  render(
    <LocalFiles
      agent={{} as LocalAgentBridge}
      onAsk={nothing}
      onAttach={onAttach}
      onFiles={nothing}
      filesTab="files"
      onTasks={nothing}
      drafts={{}}
      onDrafts={nothing}
    />,
  );
  await screen.findByText("Home");
}

async function choose(name: string, action: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${name}` }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: action }));
}

beforeEach(() => {
  vi.clearAllMocks();
  items = [
    item({ id: "home", kind: "folder", name: "Home", readable: false }),
    item({ folderId: "home" }),
    item({ id: "b", name: "note.txt" }),
    item({ id: "c", name: "old.txt", trashedAt: 1 }),
  ];
  Object.assign(window, { __HUSHH_DESKTOP__: { library } });
});

describe("files on this computer", () => {
  it("opens a folder and goes back up", async () => {
    await show();
    expect(screen.queryByText("lease.txt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(screen.getByText("lease.txt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Up one level" }));
    expect(screen.getByText("note.txt")).toBeTruthy();
  });

  it("adds a file to the open folder, with the words One can read", async () => {
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    const file = new File(["Pay the rent"], "rent.txt", { type: "text/plain" });
    // jsdom has neither.
    Object.assign(file, {
      arrayBuffer: async () => new TextEncoder().encode("Pay the rent").buffer,
      text: async () => "Pay the rent",
    });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [file] } });
    await waitFor(() =>
      expect(library.add).toHaveBeenCalledWith(
        expect.objectContaining({ name: "rent.txt", words: "Pay the rent", folderId: "home" }),
      ),
    );
  });

  it("moves a file, hands one to the chat, and searches inside", async () => {
    await show();
    await choose("note.txt", "Move");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Home" }));
    await waitFor(() => expect(library.move).toHaveBeenCalledWith("b", "home"));
    await choose("note.txt", "Ask One");
    await waitFor(() => expect(onAttach).toHaveBeenCalledWith({ name: "note.txt", text: "Deposit", cut: false }));
    fireEvent.change(screen.getByLabelText("Search files"), { target: { value: "deposit" } });
    expect(await screen.findByText("Due March 3")).toBeTruthy();
  });

  it("deletes for good only from the trash, after a question", async () => {
    await show();
    fireEvent.keyDown(screen.getByRole("button", { name: "Files options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Trash" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await choose("old.txt", "Delete forever");
    expect(library.remove).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Delete forever" }));
    await waitFor(() => expect(library.remove).toHaveBeenCalledWith("c"));
  });
});
