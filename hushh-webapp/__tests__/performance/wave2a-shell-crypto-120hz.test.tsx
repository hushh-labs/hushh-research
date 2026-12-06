// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let oneChatBubbleRenders = 0;

vi.mock("@/components/agent/chat-message-styles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/agent/chat-message-styles")>();
  return {
    ...actual,
    OneChatBubble: (props: React.ComponentProps<typeof actual.OneChatBubble>) => {
      oneChatBubbleRenders += 1;
      return actual.OneChatBubble(props);
    },
  };
});

import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import type { AgentMessage } from "@/components/agent/workspace/agent-message-transforms";
import {
  deleteEncryptedOwnerUiRecords,
  ENCRYPTED_OWNER_UI_DB_NAME,
  readEncryptedOwnerUiRecord,
  writeEncryptedOwnerUiRecord,
} from "@/lib/storage/encrypted-owner-ui-cache";

type StoredRow = {
  recordKey: string;
  ownerId: string;
  namespace: string;
  updatedAt: number;
  ivB64: string;
  ciphertextB64: string;
};

function createMockIndexedDb() {
  const rows = new Map<string, StoredRow>();
  let openCalls = 0;
  let closeCalls = 0;
  let putCalls = 0;
  let getCalls = 0;
  let forceNextTxInvalidState = false;

  const factory = {
    open(name: string, _version?: number) {
      expect(name).toBe(ENCRYPTED_OWNER_UI_DB_NAME);
      openCalls += 1;
      let closed = false;

      const db = {
        objectStoreNames: {
          contains: () => true,
        },
        onversionchange: null as null | (() => void),
        onclose: null as null | (() => void),
        close() {
          closed = true;
          closeCalls += 1;
          db.onclose?.();
        },
        transaction(_storeName: string, _mode?: IDBTransactionMode) {
          if (closed || forceNextTxInvalidState) {
            forceNextTxInvalidState = false;
            const err = new Error("The database connection is closing.");
            err.name = "InvalidStateError";
            throw err;
          }
          const tx = {
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as Error | null,
            objectStore() {
              return {
                get(key: string) {
                  getCalls += 1;
                  const req = {
                    result: rows.get(key),
                    error: null,
                    onsuccess: null as null | (() => void),
                    onerror: null as null | (() => void),
                  };
                  queueMicrotask(() => {
                    req.onsuccess?.();
                    queueMicrotask(() => tx.oncomplete?.());
                  });
                  return req;
                },
                put(value: StoredRow) {
                  putCalls += 1;
                  rows.set(value.recordKey, value);
                  queueMicrotask(() => tx.oncomplete?.());
                },
                delete(key: string) {
                  rows.delete(key);
                },
                clear() {
                  rows.clear();
                  queueMicrotask(() => tx.oncomplete?.());
                },
                openCursor() {
                  const entries = [...rows.entries()];
                  let index = 0;
                  const req = {
                    result: null as null | {
                      value: StoredRow;
                      delete: () => void;
                      continue: () => void;
                    },
                    onsuccess: null as null | (() => void),
                  };
                  const step = () => {
                    if (index >= entries.length) {
                      req.result = null;
                      req.onsuccess?.();
                      queueMicrotask(() => tx.oncomplete?.());
                      return;
                    }
                    const [key, val] = entries[index++]!;
                    req.result = {
                      value: val,
                      delete: () => {
                        rows.delete(key);
                      },
                      continue: () => queueMicrotask(step),
                    };
                    req.onsuccess?.();
                  };
                  queueMicrotask(step);
                  return req;
                },
                index(_indexName: string) {
                  return {
                    openCursor(range?: { lower?: string } | string) {
                      const targetOwner =
                        typeof range === "string"
                          ? range
                          : (range as { lower?: string } | undefined)?.lower;
                      const entries = [...rows.entries()].filter(
                        ([, val]) => !targetOwner || val.ownerId === targetOwner,
                      );
                      let idx = 0;
                      const req = {
                        result: null as null | {
                          value: StoredRow;
                          delete: () => void;
                          continue: () => void;
                        },
                        onsuccess: null as null | (() => void),
                      };
                      const step = () => {
                        if (idx >= entries.length) {
                          req.result = null;
                          req.onsuccess?.();
                          queueMicrotask(() => tx.oncomplete?.());
                          return;
                        }
                        const [key, val] = entries[idx++]!;
                        req.result = {
                          value: val,
                          delete: () => {
                            rows.delete(key);
                          },
                          continue: () => queueMicrotask(step),
                        };
                        req.onsuccess?.();
                      };
                      queueMicrotask(step);
                      return req;
                    },
                  };
                },
              };
            },
          };
          return tx;
        },
      };

      const openReq = {
        result: db,
        error: null,
        onupgradeneeded: null as null | (() => void),
        onblocked: null as null | (() => void),
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
      };
      queueMicrotask(() => {
        openReq.onsuccess?.();
      });
      return openReq;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    getStats: () => ({ openCalls, closeCalls, putCalls, getCalls }),
    triggerInvalidStateOnce: () => {
      forceNextTxInvalidState = true;
    },
  };
}

describe("Wave 2A: Shell Isolation, HKDF/IDB Memoization & 120Hz Pacing", () => {
  const originalIndexedDb = globalThis.indexedDB;
  const originalKeyRange = globalThis.IDBKeyRange;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (!globalThis.IDBKeyRange) {
      globalThis.IDBKeyRange = {
        only: (lower: unknown) => ({ lower }),
      } as unknown as typeof IDBKeyRange;
    }
  });

  afterEach(() => {
    cleanup();
    globalThis.indexedDB = originalIndexedDb;
    globalThis.IDBKeyRange = originalKeyRange;
  });

  it("memoizes HKDF CryptoKey derivation and reuses one IndexedDB connection across 10 write+read cycles while clearing cleanly on delete", async () => {
    const mockIdb = createMockIndexedDb();
    globalThis.indexedDB = mockIdb.factory;

    const deriveKeySpy = vi.spyOn(crypto.subtle, "deriveKey");
    const vaultKey = "ab".repeat(32);
    const ownerId = "owner-wave2a-perf";

    for (let i = 0; i < 10; i += 1) {
      await writeEncryptedOwnerUiRecord({
        ownerId,
        vaultKey,
        namespace: "chat-history:v1",
        value: { turn: i, summary: `Turn ${i}` },
      });
      const restored = await readEncryptedOwnerUiRecord<{ turn: number; summary: string }>({
        ownerId,
        vaultKey,
        namespace: "chat-history:v1",
      });
      expect(restored?.value).toEqual({ turn: i, summary: `Turn ${i}` });
    }

    expect(deriveKeySpy).toHaveBeenCalledTimes(1);
    expect(mockIdb.getStats().openCalls).toBe(1);
    expect(mockIdb.getStats().closeCalls).toBe(0);
    const putsBeforeDuplicate = mockIdb.getStats().putCalls;
    expect(putsBeforeDuplicate).toBe(10);

    // Identical serialized payload skips redundant AES-GCM encryption + IDB put
    await writeEncryptedOwnerUiRecord({
      ownerId,
      vaultKey,
      namespace: "chat-history:v1",
      value: { turn: 9, summary: "Turn 9" },
    });
    expect(mockIdb.getStats().putCalls).toBe(putsBeforeDuplicate);

    // Transparently recovers if underlying IDB connection throws InvalidStateError
    mockIdb.triggerInvalidStateOnce();
    const recoveredRead = await readEncryptedOwnerUiRecord<{ turn: number }>({
      ownerId,
      vaultKey,
      namespace: "chat-history:v1",
    });
    expect(recoveredRead?.value.turn).toBe(9);
    expect(mockIdb.getStats().openCalls).toBe(2);

    // Deleting owner records clears the memoized HKDF key cache
    await deleteEncryptedOwnerUiRecords(ownerId);
    await writeEncryptedOwnerUiRecord({
      ownerId,
      vaultKey,
      namespace: "chat-history:v1",
      value: { turn: 10, summary: "After clear" },
    });
    expect(deriveKeySpy).toHaveBeenCalledTimes(2);
  });

  it("keeps <Providers> free of top-level navigation hooks and isolates route children + context providers from shell searchParams churn", () => {
    const providersSource = readFileSync(join(process.cwd(), "app/providers.tsx"), "utf8");
    const providersFnStart = providersSource.indexOf("export function Providers(");
    expect(providersFnStart).toBeGreaterThan(0);
    const providersFnBody = providersSource.slice(providersFnStart);

    // Root Providers function must not subscribe directly to navigation/router hooks
    expect(providersFnBody).not.toContain("usePathname(");
    expect(providersFnBody).not.toContain("useSearchParams(");
    expect(providersFnBody).not.toContain("useDeepLinkReturn();");
    expect(providersFnBody).not.toContain("useAndroidBack();");

    // Domain state providers (VaultProvider, CacheProvider, WorldModelProvider) must sit above
    // the searchParams-coupled shell chrome or isolate route children via a memoized boundary
    expect(providersSource).toContain("MemoizedRouteContent");
  });

  it("prevents per-keystroke composer draft updates from re-rendering settled AgentBubble rows while preserving immediate data-prop updates", () => {
    const baseMessage: AgentMessage = {
      id: "msg-settled-1",
      role: "assistant",
      text: "Your portfolio allocation is balanced across equities and cash.",
      timestamp: "10:42 AM",
      status: "done",
    };

    oneChatBubbleRenders = 0;

    function ChatKeystrokeHarness() {
      const [draft, setDraft] = useState("");
      const [message, setMessage] = useState<AgentMessage>(baseMessage);
      const [rating, setRating] = useState<"up" | "down" | null>(null);
      const [reported, setReported] = useState(false);
      const [retryDisabled, setRetryDisabled] = useState(false);
      const [busyConsentItemId, setBusyConsentItemId] = useState<string | null>(null);
      const [pendingPhase, setPendingPhase] = useState<"thinking" | "waking" | "reconnecting">("thinking");

      return (
        <div>
          <textarea
            aria-label="Chat composer"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="button" onClick={() => setRating("up")}>
            Mutate rating
          </button>
          <button type="button" onClick={() => setReported(true)}>
            Mutate reported
          </button>
          <button type="button" onClick={() => setRetryDisabled(true)}>
            Mutate retryDisabled
          </button>
          <button type="button" onClick={() => setBusyConsentItemId("consent-1")}>
            Mutate busyConsent
          </button>
          <button type="button" onClick={() => setPendingPhase("waking")}>
            Mutate pendingPhase
          </button>
          <button
            type="button"
            onClick={() => setMessage((prev) => ({ ...prev, text: `${prev.text} Updated.` }))}
          >
            Mutate message
          </button>
          <AgentBubble
            message={message}
            animateEntrance={false}
            rating={rating}
            reported={reported}
            retryDisabled={retryDisabled}
            busyConsentItemId={busyConsentItemId}
            pendingPhase={pendingPhase}
            onRate={(next) => setRating(next)}
            onReport={async () => setReported(true)}
            onRetry={() => {}}
            onUnlockVault={() => {}}
            onConfirmFinanceAnalysis={async () => {}}
          />
        </div>
      );
    }

    render(<ChatKeystrokeHarness />);
    expect(oneChatBubbleRenders).toBe(1);

    const composer = screen.getByLabelText("Chat composer");
    for (let i = 1; i <= 25; i += 1) {
      fireEvent.change(composer, { target: { value: "x".repeat(i) } });
    }

    // Zero AgentBubble re-renders across 25 composer keystrokes!
    expect(oneChatBubbleRenders).toBe(1);

    // Every genuine data prop change still re-renders immediately
    fireEvent.click(screen.getByRole("button", { name: "Mutate rating" }));
    expect(oneChatBubbleRenders).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: "Mutate reported" }));
    expect(oneChatBubbleRenders).toBe(3);

    fireEvent.click(screen.getByRole("button", { name: "Mutate retryDisabled" }));
    expect(oneChatBubbleRenders).toBe(4);

    fireEvent.click(screen.getByRole("button", { name: "Mutate busyConsent" }));
    expect(oneChatBubbleRenders).toBe(5);

    fireEvent.click(screen.getByRole("button", { name: "Mutate pendingPhase" }));
    expect(oneChatBubbleRenders).toBe(6);

    const beforeMessageMutation = oneChatBubbleRenders;
    fireEvent.click(screen.getByRole("button", { name: "Mutate message" }));
    expect(oneChatBubbleRenders).toBeGreaterThan(beforeMessageMutation);
    expect(screen.getByText(/Updated\./)).toBeTruthy();
  });

  it("enables 120Hz ProMotion in iOS Info.plist and matching-resolution high-refresh display mode in Android MainActivity.kt", () => {
    const infoPlist = readFileSync(join(process.cwd(), "ios/App/App/Info.plist"), "utf8");
    expect(infoPlist).toMatch(
      /<key>CADisableMinimumFrameDurationOnPhone<\/key>\s*<true\/>/,
    );

    const mainActivity = readFileSync(
      join(process.cwd(), "android/app/src/main/java/com/hussh/app/MainActivity.kt"),
      "utf8",
    );
    expect(mainActivity).toContain("private fun preferHighRefreshDisplayMode()");
    expect(mainActivity).toContain("Build.VERSION.SDK_INT");
    expect(mainActivity).toContain("physicalWidth == activeMode.physicalWidth");
    expect(mainActivity).toContain("physicalHeight == activeMode.physicalHeight");
    expect(mainActivity).toContain("preferredDisplayModeId = bestMode.modeId");
    expect(
      mainActivity.match(/preferHighRefreshDisplayMode\(\)/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(3);
  });
});
