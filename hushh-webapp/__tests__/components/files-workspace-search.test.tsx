import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { files } from "../fixtures/files-workspace";
import { TopBarRouteExtensionHost } from "@/components/app-ui/top-bar-route-extension";
import { FilesWorkspace } from "@/components/files/files-workspace";

vi.mock("@/lib/pkm/use-memory-format", () => ({ useMemoryFormat: () => "v2" }));
vi.mock("@/lib/pkm/use-memory-pages", () => {
  const pages = Array.from({ length: 7 }, (_, i) => ({
    slug: "item-" + i,
    title: "Note " + i,
    folder: "notes",
    body: i === 6 ? "Blue notebook\nBlue Mango opens on Friday" : "Blue notebook\nMango recipes",
    updated: null,
    owner: false,
  }));
  return { useMemoryPages: () => ({ pages, loading: false, failed: false }) };
});

it("shows the matching line, expands the other hits and resets the limit when typing", async () => {
  render(<><TopBarRouteExtensionHost /><FilesWorkspace /></>);
  await waitFor(() => expect(files.list).toHaveBeenCalled());
  const input = await screen.findByLabelText("Search files and wiki");
  fireEvent.change(input, { target: { value: "blue mango" } });
  const results = within(await screen.findByTestId("files-wiki-search-hits"));
  const notes = () => results.getAllByRole("button", { name: /Note [0-6]/ });
  expect(notes()).toHaveLength(5);
  expect(notes()[0]).toHaveTextContent("Blue Mango opens on Friday");
  fireEvent.click(results.getByRole("button", { name: "Show all 7 matches" }));
  expect(notes()).toHaveLength(7);
  expect(results.getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
  fireEvent.change(input, { target: { value: "blue" } });
  expect(notes()).toHaveLength(5);
  expect(results.getByRole("button", { name: "Show all 7 matches" })).toHaveAttribute("aria-expanded", "false");
});
