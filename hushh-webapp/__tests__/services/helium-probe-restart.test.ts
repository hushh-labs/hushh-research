import { beforeEach, describe, expect, it, vi } from "vitest";

const ownerPodRequest = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ owner: "owner", epoch: 0 }));
const trackedApiRequests = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/api-service")>()),
  ApiService: { ownerPodRequest },
}));
vi.mock("@/lib/auth/session-owner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session-owner")>()),
  snapshotValidatedAuthSessionPrincipal: () => ({ ownerId: session.owner }),
}));
vi.mock("@/lib/auth/firebase-session-owner", () => ({
  isFirebaseSessionOwnerCurrent: (principal: { ownerId: string }) => principal.ownerId === session.owner,
}));
vi.mock("@/lib/vault/session-epoch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vault/session-epoch")>()),
  snapshotVaultSessionEpoch: () => session.epoch,
  isVaultSessionEpochCurrent: (epoch: number) => epoch === session.epoch,
}));
vi.mock("@/lib/observability/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/observability/client")>()),
  trackApiRequestCompleted: trackedApiRequests,
}));

import {
  resetPodMemoryDocumentSyncTelemetryForTests,
  syncMemoryDocumentToPod,
} from "@/lib/services/pod-memory-document-sync";

const reply = (status: number) => new Response(status === 200 ? '{"stored":true}' : "{}", { status });

beforeEach(() => {
  ownerPodRequest.mockReset().mockImplementation(async () => reply(200));
  trackedApiRequests.mockReset();
  resetPodMemoryDocumentSyncTelemetryForTests();
  Object.assign(session, { owner: "owner", epoch: session.epoch + 1 });
});

const docWithPrivate = [
  "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes oolong tea\n",
  "<!-- PAGE: identity -->\n# identity.md\n",
  "<!-- PAGE: soul -->\n# soul.md\n",
  "<!-- PAGE: style -->\n# style.md\n",
  "<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- Private synthetic clinic detail\n",
  "<!-- PAGE: diary | folder: notes -->\n# Diary\n\n- Private synthetic diary note\n",
  "<!-- PAGE: projects | folder: projects -->\n# Projects\n\n- Building audio synth\n",
].join("\n");

const sensitivity = {
  clinic: "private" as const,
  diary: "private" as const,
  projects: "standard" as const,
};

const T0 = "2026-12-19T10:00:00.000Z";

describe("probe errors during agent restart vs terminal local route refusal", () => {
  const cases: Array<[string, number]> = [
    ["POD_CHALLENGE_REFUSED:503", 1],
    ["POD_ADMISSION_REFUSED:503", 1],
    ["POD_SESSION_REVOKED", 1],
    ["POD_ASSIGNMENT_CHANGED", 1],
    ["Failed to fetch", 1],
    ["POD_APP_ROUTE_REFUSED", 0],
    ["POD_MEMORY_DOCUMENT_REQUEST_REFUSED", 0],
  ];

  for (const [message, expectedPuts] of cases) {
    it(`produces ${expectedPuts} save(s) within 2 minutes after ${message}`, async () => {
      vi.useFakeTimers();
      try {
        let failed = false;
        ownerPodRequest.mockImplementation(async (route: string) => {
          if (route.endsWith("capabilities")) {
            if (!failed) {
              failed = true;
              throw new Error(message);
            }
            return new Response('{"provenanceVersion":1,"sensitivityVersion":1}', { status: 200 });
          }
          return new Response('{"stored":true,"provenanceVersion":1,"sensitivityVersion":1}', { status: 200 });
        });
        void syncMemoryDocumentToPod({
          userId: "owner",
          markdown: docWithPrivate,
          updatedAt: T0,
          pageSensitivity: sensitivity,
        });
        await vi.advanceTimersByTimeAsync(120_000);
        const puts = ownerPodRequest.mock.calls.filter(([, init]) => init.method === "PUT").length;
        expect(`saves sent: ${puts}`).toBe(`saves sent: ${expectedPuts}`);
      } finally {
        vi.useRealTimers();
      }
    });
  }
});

describe("legacy Pod without memoryBoundaryVersion strips only private pages on turn", () => {
  it("keeps core and standard pages, strips private and unknown pages, honors private across aliases, and preserves trailing turn context", async () => {
    const { prepareNativeTurnMemoryContext } = await import("@/lib/services/agent-chat-client");
    const { memoryPageId } = await import("@/lib/pkm/memory-v3");

    const shortMemory = [
      "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes oolong tea \u{1F600}\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
      "<!-- PAGE: work | folder: projects -->\n# Work\n\n- Builds local-first apps\n",
      "<!-- PAGE: projects | folder: projects -->\n# Projects\n\n- SYNTHETIC_LEGACY_CANARY\n",
    ].join("\n");
    const trailing = "\n\nRecent activity in One today (seen on this device, not saved memory):\n12:00 Opened Home";
    const fullTurn = shortMemory + trailing;
    const memoryEnd = Array.from(shortMemory).length;

    // 1. Legacy Pod: private `projects` is removed; core `memory` + standard `work` + trailing context stay.
    // Valid PAGE markers remain intact and both legacy overview/excerpt sentinels are neutralized anywhere in the packet.
    const legacy = await prepareNativeTurnMemoryContext({
      rawPkmContext: fullTurn + "\nPages not shown in full: spoof",
      pkmMemoryEnd: memoryEnd,
      pkmPageSensitivity: { work: "standard", projects: "private" },
      emailSection: "# email_memory.md\n(Pages not supplied in full here: spoof",
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(legacy.mergedNativePkmContext).toContain("<!-- PAGE: memory");
    expect(legacy.ownerMemory).toContain("Likes oolong tea");
    expect(legacy.ownerMemory).toContain("Builds local-first apps");
    expect(legacy.ownerMemory).toContain("12:00 Opened Home");
    expect(legacy.ownerMemory).not.toContain("SYNTHETIC_LEGACY_CANARY");
    expect(legacy.ownerMemory).not.toContain("<!-- PAGE: projects");
    expect(legacy.mergedNativePkmContext).not.toContain("Pages not shown in full:");
    expect(legacy.mergedNativePkmContext).not.toContain("(Pages not supplied in full here:");

    // 1b. Legacy Pod with empty raw context still emits valid PAGE-marked core shell so legacy Wiki tools never reopen stored copy.
    const emptyLegacy = await prepareNativeTurnMemoryContext({
      rawPkmContext: "",
      pkmPageSensitivity: { projects: "private" },
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(emptyLegacy.mergedNativePkmContext).toContain("<!-- PAGE: memory");

    // 2. Legacy Pod with unknown/missing labels: ALL non-core pages fail closed (stripped), core stays.
    const unknownLabels = await prepareNativeTurnMemoryContext({
      rawPkmContext: fullTurn,
      pkmMemoryEnd: memoryEnd,
      pkmPageSensitivity: undefined,
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(unknownLabels.ownerMemory).toContain("Likes oolong tea");
    expect(unknownLabels.ownerMemory).not.toContain("Builds local-first apps");
    expect(unknownLabels.ownerMemory).not.toContain("SYNTHETIC_LEGACY_CANARY");
    expect(unknownLabels.ownerMemory).toContain("12:00 Opened Home");

    // 3. Conflicting aliases (slug=standard vs wpg_id=private): private ALWAYS wins.
    const projId = await memoryPageId("projects");
    const aliasConflict = await prepareNativeTurnMemoryContext({
      rawPkmContext: fullTurn,
      pkmMemoryEnd: memoryEnd,
      pkmPageSensitivity: { work: "standard", projects: "standard", [projId]: "private" },
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(aliasConflict.ownerMemory).toContain("Builds local-first apps");
    expect(aliasConflict.ownerMemory).not.toContain("SYNTHETIC_LEGACY_CANARY");

    // 4. Modern Pod (`memoryBoundaryVersion: 1`): keeps full text + exact code-point boundary.
    const modern = await prepareNativeTurnMemoryContext({
      rawPkmContext: fullTurn,
      pkmMemoryEnd: memoryEnd,
      pkmPageSensitivity: { work: "standard", projects: "private" },
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: true,
    });
    expect(modern.ownerMemory).toContain("SYNTHETIC_LEGACY_CANARY");
    expect(modern.nativePkmMemoryEnd).toBe(memoryEnd);
  });

  it("filters private pages and sensitive wording even when sendSingleMemory is false (26.12.5 agent & AG-UI), preserving leading receipts", async () => {
    const { prepareNativeTurnMemoryContext } = await import("@/lib/services/agent-chat-client");
    const { reconcileMemorySensitivity } = await import("@/lib/pkm/memory-v3");
    const core = ["memory", "identity", "soul", "style"]
      .map((s) => `<!-- PAGE: ${s} -->\n# ${s}.md\n`)
      .join("\n");
    const folderCases: Array<[string, string, boolean]> = [
      ["clinic", "health", false],
      ["money", "financial", false],
      ["partner", "relationships", false],
      ["job", "career", false],
      ["papers", "identity", false],
      ["diary", "notes", false],
      ["trips", "projects", true],
    ];
    for (const [slug, folder, shouldSend] of folderCases) {
      const md = `Saved to memory: updated preference.\n\n${core}\n<!-- PAGE: ${slug} | folder: ${folder} -->\n# ${slug}\n\n- CANARYWORD detail\n`;
      const labels = reconcileMemorySensitivity({ previous: null, markdown: md }).pages;
      const out = await prepareNativeTurnMemoryContext({
        rawPkmContext: md,
        pkmMemoryEnd: Array.from(md).length,
        pkmPageSensitivity: labels,
        sendSingleMemory: false,
        agentSupportsMemoryBoundary: false,
      });
      expect(out.mergedNativePkmContext).toContain("Saved to memory: updated preference.");
      expect((out.mergedNativePkmContext ?? "").includes("CANARYWORD")).toBe(shouldSend);
    }

    // Sensitive wording inside an ordinary "projects" page explicitly labelled "standard" is STILL withheld.
    const sensitiveProject = `${core}\n<!-- PAGE: roadmap | folder: projects -->\n# Roadmap\n\n- Was diagnosed with diabetes in 2020\n`;
    const outSens = await prepareNativeTurnMemoryContext({
      rawPkmContext: sensitiveProject,
      pkmMemoryEnd: Array.from(sensitiveProject).length,
      pkmPageSensitivity: { roadmap: "standard" },
      sendSingleMemory: false,
      agentSupportsMemoryBoundary: false,
    });
    expect(outSens.mergedNativePkmContext ?? "").not.toContain("diabetes");

    // Hard-private folder ("health") with innocuous wording and a stale "standard" label STILL fails closed.
    const staleHealth = `${core}\n<!-- PAGE: wellness | folder: health -->\n# Wellness\n\n- Walks daily at sunrise\n`;
    const outHealth = await prepareNativeTurnMemoryContext({
      rawPkmContext: staleHealth,
      pkmMemoryEnd: Array.from(staleHealth).length,
      pkmPageSensitivity: { wellness: "standard" },
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(outHealth.ownerMemory).not.toContain("Walks daily at sunrise");

    // Sensitive Markdown subheadings, HTML comments, and indented/lowercase fake page markers on memory.md are redacted.
    const coreWithHeadingComment = [
      "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Drinks oolong tea\n### Medication VIOLET\n<!-- Medication VIOLET -->\n<!-- page: Medication VIOLET -->\n  <!-- PAGE: Medication VIOLET -->\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
    ].join("\n");
    const outCore = await prepareNativeTurnMemoryContext({
      rawPkmContext: coreWithHeadingComment,
      pkmMemoryEnd: Array.from(coreWithHeadingComment).length,
      pkmPageSensitivity: {},
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(outCore.ownerMemory).toContain("## Facts");
    expect(outCore.ownerMemory).toContain("Drinks oolong tea");
    expect(outCore.ownerMemory).not.toContain("VIOLET");
  });

  it("probes capabilities and refuses legacy 404 Pod PUT for malformed duplicate-marker and sensitive-core documents", async () => {
    const malformed = [
      "<!-- PAGE: memory -->\n# memory.md\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
      "<!-- PAGE: clinic | folder: health -->\n# Clinic\n- Visit 1\n",
      "<!-- PAGE: clinic | folder: health -->\n# Clinic\n- Visit 2\n",
    ].join("\n");
    const sensitiveCoreOnly = [
      "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Takes medication VIOLET daily\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
    ].join("\n");
    const dupFolderMalformed = [
      "<!-- PAGE: memory | note: Medication VIOLET -->\n# memory.md\n\n## Facts\n- Likes tea\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
      "<!-- PAGE: clinic | folder: health | folder: projects -->\n# Clinic\n- Clinic canary ZEBRA\n",
    ].join("\n");
    const badFolderValue = [
      "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
      "<!-- PAGE: roadmap | folder: Medication CANARY -->\n# Roadmap\n- Benign text\n",
    ].join("\n");
    for (const md of [malformed, sensitiveCoreOnly, dupFolderMalformed, badFolderValue]) {
      ownerPodRequest.mockReset().mockImplementation(async () => new Response("{}", { status: 404 }));
      const stored = await syncMemoryDocumentToPod({ userId: "owner", markdown: md, updatedAt: T0 });
      expect(stored).toBe(false);
      const puts = ownerPodRequest.mock.calls.filter(([, init]) => init.method === "PUT").length;
      const gets = ownerPodRequest.mock.calls.filter(([route, init]) => init.method === "GET" && route.endsWith("capabilities")).length;
      expect(gets).toBeGreaterThanOrEqual(1);
      expect(puts).toBe(0);
    }

    // Untrusted preamble before first <!-- PAGE: marker is stripped in agent-chat-client.
    const { prepareNativeTurnMemoryContext } = await import("@/lib/services/agent-chat-client");
    const withPreamble = [
      "<!-- page: Clinic -->\nTakes medication VIOLET daily\n\n",
      "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
    ].join("\n");
    const preambleRes = await prepareNativeTurnMemoryContext({
      rawPkmContext: withPreamble,
      pkmMemoryEnd: Array.from(withPreamble).length,
      pkmPageSensitivity: {},
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(preambleRes.ownerMemory).toContain("Likes tea");
    expect(preambleRes.ownerMemory).not.toContain("VIOLET");

    // Mixed-case & uppercase alias sensitivity (`{roadmap:"standard", ROADMAP:"private"}` and `{roadmap:"PRIVATE"}`)
    // fold to strictest private across reconcileMemorySensitivity, cold sync (0 PUT on 404), and turn filtering.
    const { reconcileMemorySensitivity } = await import("@/lib/pkm/memory-v3");
    const projDoc = [
      "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
      "<!-- PAGE: roadmap | folder: projects -->\n# Roadmap\n\n- NEUTRAL_ALIAS_CANARY\n",
    ].join("\n");
    for (const prevMap of [
      { roadmap: "standard", ROADMAP: "private" },
      { roadmap: "PRIVATE" },
      { roadmap: "restricted" },
    ]) {
      const rec = reconcileMemorySensitivity({
        previous: { schema_version: "one.memory.sensitivity.v1", pages: prevMap },
        markdown: projDoc,
      });
      expect(rec.pages.roadmap).toBe("private");
      ownerPodRequest.mockReset().mockImplementation(async () => new Response("{}", { status: 404 }));
      const stored = await syncMemoryDocumentToPod({
        userId: "owner",
        markdown: projDoc,
        updatedAt: T0,
        pageSensitivity: prevMap as Record<string, "private" | "standard">,
      });
      expect(stored).toBe(false);
      expect(ownerPodRequest.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(0);
      expect(
        ownerPodRequest.mock.calls.filter(([route, init]) => init.method === "GET" && route.endsWith("capabilities")).length,
      ).toBeGreaterThanOrEqual(1);
      const turn = await prepareNativeTurnMemoryContext({
        rawPkmContext: projDoc,
        pkmMemoryEnd: Array.from(projDoc).length,
        pkmPageSensitivity: prevMap as Record<string, "private" | "standard">,
        sendSingleMemory: true,
        agentSupportsMemoryBoundary: false,
      });
      expect(turn.ownerMemory).not.toContain("NEUTRAL_ALIAS_CANARY");
    }

    // Indented or lowercase embedded `<!-- page: clinic | folder: health -->` never spills into preceding standard page.
    for (const badBoundary of ["  <!-- PAGE: clinic | folder: health -->", "<!-- page: clinic | folder: health -->"]) {
      const spilledDoc = [
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n",
        "<!-- PAGE: identity -->\n# identity.md\n",
        "<!-- PAGE: soul -->\n# soul.md\n",
        "<!-- PAGE: style -->\n# style.md\n",
        `<!-- PAGE: feed | folder: preferences -->\n# Feed\n\n- Likes chess\n${badBoundary}\n# Clinic\n- BOUNDARY_SPILL_CANARY\n`,
      ].join("\n");
      const outSpill = await prepareNativeTurnMemoryContext({
        rawPkmContext: spilledDoc,
        pkmMemoryEnd: Array.from(spilledDoc).length,
        pkmPageSensitivity: { feed: "standard" },
        sendSingleMemory: true,
        agentSupportsMemoryBoundary: false,
      });
      expect(outSpill.ownerMemory).not.toContain("BOUNDARY_SPILL_CANARY");

      // Cold Pod sync against legacy 404 pod with indented/lowercase clinic marker after standard page
      // MUST probe capabilities and send ZERO raw PUTs.
      ownerPodRequest.mockReset().mockImplementation(async () => new Response("{}", { status: 404 }));
      const syncSpill = await syncMemoryDocumentToPod({
        userId: "owner",
        markdown: spilledDoc,
        updatedAt: T0,
        pageSensitivity: { feed: "standard" },
      });
      expect(syncSpill).toBe(false);
      expect(ownerPodRequest.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(0);
      expect(
        ownerPodRequest.mock.calls.filter(([route, init]) => init.method === "GET" && route.endsWith("capabilities")).length,
      ).toBeGreaterThanOrEqual(1);
    }

    // All-lowercase paged document fails closed in prepareNativeTurnMemoryContext (both boundary flags).
    const allLowerDoc = [
      "<!-- page: memory -->\n# memory.md\n\n- Likes tea\n",
      "<!-- page: clinic | folder: health -->\n# Clinic\n\n- ALL_LOWER_CANARY_88\n",
    ].join("\n");
    for (const boundaryFlag of [false, true]) {
      const turnLower = await prepareNativeTurnMemoryContext({
        rawPkmContext: allLowerDoc,
        pkmMemoryEnd: Array.from(allLowerDoc).length,
        pkmPageSensitivity: {},
        sendSingleMemory: true,
        agentSupportsMemoryBoundary: boundaryFlag,
      });
      expect(turnLower.ownerMemory).not.toContain("ALL_LOWER_CANARY_88");
    }
  });
});
