import { beforeEach, expect, it, vi } from "vitest";
import {
  directoryMatchNote,
  directoryPersonLabel,
  directoryRequestTargets,
  recallLearnedDirectoryPerson,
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

const learned = (id: string, userId: string, displayName: string, query = displayName) =>
  rememberDirectoryPerson(id, { query, userId, displayName, relationship: "none" });

it("keeps both people when two share a first name, in either order", () => {
  for (const order of [["a", "b"], ["b", "a"]]) {
    const id = nextOwner();
    const names: Record<string, string> = { a: "Robin Vale", b: "Robin Shaw" };
    for (const userId of order) learned(id, userId, names[userId]!, "robin");
    expect(recallLearnedDirectoryPerson(id, "Robin")).toBeNull();
    expect(recallLearnedDirectoryPerson(id, "robin vale")?.userId).toBe("a");
    expect(recallLearnedDirectoryPerson(id, "robin shaw")?.userId).toBe("b");
  }
});

it("keeps two people with the same full name apart", () => {
  const id = nextOwner();
  learned(id, "a", "Robin Vale");
  learned(id, "b", "Robin Vale");
  expect(recallLearnedDirectoryPerson(id, "Robin Vale")).toBeNull();
});

it.each([["Nali", "Nalia"], ["Nali", "Nalia Shore"], ["Mari", "Maria Lee"]])(
  "asks whether %s means %s, one letter away, and never recalls it as the same person",
  async (said, displayName) => {
    const id = nextOwner();
    learned(id, "a", displayName);
    expect(recallLearnedDirectoryPerson(id, said)).toBeNull();
    directory.mockResolvedValue({ items: [person("a", displayName)] });
    const found = await resolveUnconnectedLocationPeople(id, [said]);
    expect(found.people[0]?.status).toBe("similar_name_needs_clarification");
    expect(directoryRequestTargets(found.onHussh, [])).toMatchObject({
      connect: [],
      choose: [{ userId: "a" }],
    });
  },
);

it("offers a request at once only for one certain person, and otherwise after a choice", async () => {
  directory.mockResolvedValue({ items: [person("a", "Robin Vale"), person("b", "Robin Shaw")] });
  const { onHussh } = await resolveUnconnectedLocationPeople(nextOwner(), ["Robin"]);
  expect(directoryRequestTargets(onHussh, []).connect).toEqual([]);
  expect(directoryRequestTargets(onHussh, []).choose.map((match) => match.userId)).toEqual(["a", "b"]);
  expect(directoryRequestTargets(onHussh, ["b"])).toMatchObject({ connect: [{ userId: "b" }], choose: [] });
  // One of the two alone is still not certain.
  expect(directoryRequestTargets(onHussh.slice(1), []).connect).toEqual([]);

  directory.mockResolvedValue({ items: [person("c", "Robbie Ray")] });
  const certain = await resolveUnconnectedLocationPeople(nextOwner(), ["robb"]);
  expect(directoryRequestTargets(certain.onHussh, []).connect).toHaveLength(1);
});

it("looks again for a remembered first name, so a second person with it is found", async () => {
  const id = nextOwner();
  learned(id, "a", "Robin Vale", "robin");
  directory.mockResolvedValue({ items: [person("a", "Robin Vale"), person("b", "Robin Shaw")] });
  const found = await resolveUnconnectedLocationPeople(id, ["Robin"]);
  expect(directory).toHaveBeenCalled();
  expect(found.people[0]?.status).toBe("ambiguous");
  expect(directoryRequestTargets(found.onHussh, []).connect).toEqual([]);
});

it("offers nobody when the search fails after the owner chose the other person", async () => {
  const id = nextOwner();
  directory.mockResolvedValue({ items: [person("a", "Robin Vale")] });
  await resolveUnconnectedLocationPeople(id, ["Robin Vale"]);
  directory.mockResolvedValue({ items: [person("a", "Robin Vale"), person("b", "Robin Vale")] });
  const both = await resolveUnconnectedLocationPeople(id, ["Robin Vale"]);
  expect(directoryRequestTargets(both.onHussh, ["b"]).connect.map((match) => match.userId)).toEqual(["b"]);
  directory.mockRejectedValue(Object.assign(new Error("unavailable"), { status: 503 }));
  for (const said of ["Robin Vale", "Robin"]) {
    const down = await resolveUnconnectedLocationPeople(id, [said]);
    expect(down).toMatchObject({ onHussh: [], notOnHussh: [], unchecked: [said] });
    expect(directoryRequestTargets(down.onHussh, ["b"])).toEqual({ connect: [], choose: [] });
  }
});

it.each([["Alexandor", "Alexander"], ["Alexandor", "Alexander Reed"], ["Katherine", "Catherine"]])(
  "asks whether %s means %s, even when that spelling was remembered before",
  async (said, displayName) => {
    const id = nextOwner();
    learned(id, "a", displayName, said.toLowerCase());
    directory.mockResolvedValue({ items: [person("a", displayName)] });
    const found = await resolveUnconnectedLocationPeople(id, [said]);
    expect(found.people[0]?.status).toBe("similar_name_needs_clarification");
    expect(directoryRequestTargets(found.onHussh, []).connect).toEqual([]);
    // Nor does the old memory answer for them when the search is down.
    directory.mockRejectedValue(new Error("synthetic timeout"));
    const down = await resolveUnconnectedLocationPeople(id, [said]);
    expect(down).toMatchObject({ onHussh: [], unchecked: [said] });
  },
);

it("tells two people with one display name apart, and adds nothing when names differ", async () => {
  directory.mockResolvedValue({
    items: [
      { ...person("a", "Robin Vale"), maskedEmail: "r***@one.example" },
      { ...person("b", "Robin Vale"), maskedEmail: "v***@two.example" },
      { ...person("c", "Robin Shaw"), maskedEmail: "s***@two.example" },
    ],
  });
  const { onHussh } = await resolveUnconnectedLocationPeople(nextOwner(), ["Robin"]);
  expect(onHussh.map(directoryPersonLabel)).toEqual([
    "Robin Vale (r***@one.example)", "Robin Vale (v***@two.example)", "Robin Shaw",
  ]);
  directory.mockResolvedValue({ items: [person("a", "Robin Vale"), person("b", "Robin Vale")] });
  const bare = await resolveUnconnectedLocationPeople(nextOwner(), ["Robin"]);
  expect(new Set(bare.onHussh.map(directoryPersonLabel)).size).toBe(2);
});

it("keeps the names it could not check when other names were found", async () => {
  directory.mockImplementation(async ({ query }: { query: string }) => {
    if (/bela/i.test(query)) throw new Error("synthetic timeout");
    return { items: /robb/i.test(query) ? [person("a", "Robbie Ray")] : [] };
  });
  const found = await resolveUnconnectedLocationPeople(nextOwner(), ["robb", "Bela", "Cato"]);
  expect(found.onHussh.map((match) => match.userId)).toEqual(["a"]);
  expect(found.unchecked).toEqual(["Bela"]);
  expect(found.notOnHussh).toEqual(["Cato"]);
});
