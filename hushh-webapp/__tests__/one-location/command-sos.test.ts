import { expect, it } from "vitest";
import { SosOperationGate } from "@/lib/one-location/command-sos";

it("holds one owner's SOS operation until it finishes and isolates a new owner", () => {
  const gate = new SosOperationGate();
  const old = gate.begin("owner-a")!;
  expect(gate.begin("owner-a")).toBeNull();
  const next = gate.begin("owner-b")!;
  expect(gate.finish("owner-a", old)).toBe(false);
  expect(gate.begin("owner-b")).toBeNull();
  expect(gate.finish("owner-b", next)).toBe(true);
  expect(gate.begin("owner-b")).not.toBeNull();
});
