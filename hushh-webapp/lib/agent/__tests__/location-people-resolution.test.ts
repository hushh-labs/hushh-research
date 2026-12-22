import { beforeEach, expect, it, vi } from "vitest";
import {
  directoryMatchNote,
  rememberDirectoryPerson,
  resolveUnconnectedLocationPeople,
  uncheckedPeopleNote,
} from "../location-people-resolution";

const directory = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getFirebaseIdToken: async () => "synthetic" },
}));
vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: { searchDirectory: directory },
}));
vi.mock("@/lib/cache/cache-sync-service", () => ({ CacheSyncService: {} }));

const person = (userId: string, displayName: string) => ({
  userId, displayName, relationship: "none",
});
let owner = 0;
const nextOwner = () => `owner-${(owner += 1)}`;

beforeEach(() => {
  directory.mockReset();
  window.sessionStorage.clear();
});

it("finds a start-of-name match and reports the person as on Hussh, not connected", async () => {
  directory.mockResolvedValue({ items: [person("a", "Robbie Ray")] });
  const found = await resolveUnconnectedLocationPeople(nextOwner(), ["robb"]);
  expect(found.people).toEqual([
    expect.objectContaining({ name: "Robb", status: "discoverable_unconnected" }),
  ]);
  expect(found.onHussh).toEqual([
    expect.objectContaining({ displayName: "Robbie Ray", relationship: "none" }),
  ]);
  expect(directory).toHaveBeenLastCalledWith(
    expect.objectContaining({ nameOnly: true, typedSearch: true, limit: 8 }),
  );
});

it("returns every person with the same name and remembers none of them", async () => {
  directory.mockResolvedValue({ items: [person("a", "Robin Lee"), person("b", "Robin Shaw")] });
  const id = nextOwner();
  const found = await resolveUnconnectedLocationPeople(id, ["Robin"]);
  expect(found.people[0]).toMatchObject({ status: "ambiguous" });
  expect(found.onHussh.map((match) => match.userId)).toEqual(["a", "b"]);
  expect(directoryMatchNote(found.onHussh, "")).toContain("Robin Lee and Robin Shaw");
  await resolveUnconnectedLocationPeople(id, ["Robin"]);
  expect(directory).toHaveBeenCalledTimes(2);
});

it("asks about a similar spelling instead of claiming it is the person", async () => {
  directory.mockResolvedValue({ items: [person("a", "Nolia")] });
  const found = await resolveUnconnectedLocationPeople(nextOwner(), ["Nalia"]);
  expect(found.people[0]).toMatchObject({ status: "similar_name_needs_clarification" });
  expect(directoryMatchNote(found.onHussh, " now")).toBe(
    "Did you mean Nolia when you said Nalia?",
  );
});

it("keeps a failed search apart from a search that found nobody", async () => {
  directory.mockRejectedValue(new Error("synthetic timeout"));
  const failed = await resolveUnconnectedLocationPeople(nextOwner(), ["Nali"]);
  expect(failed).toMatchObject({ onHussh: [], notOnHussh: [], unchecked: ["Nali"] });
  expect(uncheckedPeopleNote(failed.unchecked)).toContain("couldn’t check Hussh for Nali");

  directory.mockReset();
  directory.mockResolvedValue({ items: [] });
  const empty = await resolveUnconnectedLocationPeople(nextOwner(), ["Nali"]);
  expect(empty).toMatchObject({ onHussh: [], notOnHussh: ["Nali"], unchecked: [] });
});

it("never recalls the first of two remembered people who share a name", async () => {
  const id = nextOwner();
  for (const [userId, displayName] of [["a", "Asha Robin Lee"], ["b", "Bela Robin Shaw"]] as const) {
    rememberDirectoryPerson(id, { query: displayName, userId, displayName, relationship: "none" });
  }
  directory.mockResolvedValue({ items: [person("a", "Asha Robin Lee"), person("b", "Bela Robin Shaw")] });
  const found = await resolveUnconnectedLocationPeople(id, ["robin"]);
  expect(found.people[0]).toMatchObject({ status: "ambiguous" });
});
