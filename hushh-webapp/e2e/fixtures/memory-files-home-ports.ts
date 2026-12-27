// Infrastructure ports for the Memory Files home layout rehearsal. Synthetic
// pages only: no vault, network, or real memory.
import { useSyncExternalStore } from "react";
import { serializeMemoryV2, type MemoryV2Page } from "../../lib/pkm/memory-v2";
import { MEMORY_V3_SLOT, reconcileMemoryV3 } from "../../lib/pkm/memory-v3";

export const usePathname = () => "/one/pkm";
export const useSearchParams = () => new URLSearchParams();
export const useRouter = () => ({
  push(href: string) { document.body.dataset.lastPush = href; },
  replace() {}, prefetch() {}, back() {},
});

const vault = {
  vaultKey: "synthetic-key",
  vaultOwnerToken: "synthetic-token",
  getVaultKey: () => "synthetic-key",
  getVaultOwnerToken: () => "synthetic-token",
};
export const useVault = () => vault;
const auth = { userId: "synthetic-owner", user: null, loading: false };
export const useAuth = () => auth;
export const memorySession = {
  userId: auth.userId,
  vaultKey: vault.vaultKey,
  vaultOwnerToken: vault.vaultOwnerToken,
};
export const useMemoryFormat = () => "v2" as const;

const page = (slug: string, folder: MemoryV2Page["folder"], body: string, updated: string): MemoryV2Page =>
  ({ slug, folder, updated, owner: false, title: /^# (.+)$/m.exec(body)?.[1] ?? slug, body }) as MemoryV2Page;

let pages: MemoryV2Page[] = [
  page("memory", null, "# memory\n\n" + "- Synthetic fact that keeps the file realistic.\n".repeat(120), "2026-12-23"),
  page("identity", null, "# identity\n\n- Name: Synthetic Owner\n", "2026-12-22"),
  page("soul", null, "# soul.md\n\n## Persona\n\n## Operating Principles\n", "2026-12-19"),
  page("style", null, "# style\n\n- Tone: Direct\n", "2026-12-24"),
  page("career", "career", "# Career\n\n- Synthetic role.\n", "2026-12-22"),
  page("a-very-long-synthetic-page-name-that-should-truncate-cleanly-on-a-phone", "preferences", "# Long\n\n- x\n", "2026-12-20"),
];

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useMemoryPages = () => ({ pages: useSyncExternalStore(subscribe, () => pages), loading: false, failed: false, retry() {} });

// Stands in for the encrypted memory domain. The classic field holds notes from before pages.
let index: unknown = null;
const slot = () => ({ markdown: serializeMemoryV2(pages) });
export const storedDomain = () => ({ _memory_v2: slot(), [MEMORY_V3_SLOT]: index,
  markdown: "# memory.md\n\n- Has two cats, Miso and Pepper\n- Learned to sail in Goa\n- Allergic to walnuts\n" });

/** Stands in for the model: writes the uploaded file up as one linked page. */
export const ownerChatMemory = () => ({
  async applyOwnerInstruction({ text, fileName }: { text: string; fileName?: string }) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const before = slot().markdown;
    pages = [...pages, page("garden-plan", "projects",
      "# Garden plan\n\n- Growing vegetables on the balcony this spring\n- Tomatoes go in after March 15\n- Budget is tracked in [[career]]\n", "2026-12-24")];
    index = await reconcileMemoryV3({ previous: index, previousMarkdown: before, markdown: slot().markdown, source: "import",
      upload: { name: fileName!, text } });
    listeners.forEach((listener) => listener());
    return { ok: true, changedPages: ["garden-plan"], restoredPages: [] };
  },
});
