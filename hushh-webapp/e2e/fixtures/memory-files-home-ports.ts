// Infrastructure ports for the Memory Files home layout rehearsal. Synthetic
// pages only: no vault, network, or real memory.
import type { MemoryV2Page } from "../../lib/pkm/memory-v2";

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
export const useMemoryFormat = () => "v2" as const;

const page = (slug: string, folder: MemoryV2Page["folder"], body: string, updated: string): MemoryV2Page =>
  ({ slug, folder, updated, owner: false, title: slug, body }) as MemoryV2Page;

const PAGES: MemoryV2Page[] = [
  page("memory", null, "# memory\n\n" + "- Synthetic fact that keeps the file realistic.\n".repeat(120), "2026-12-23"),
  page("identity", null, "# identity\n\n- Name: Synthetic Owner\n", "2026-12-22"),
  page("soul", null, "# soul\n\n- Be brief.\n", "2026-12-19"),
  page("style", null, "# style\n\n- Tone: Direct\n", "2026-12-24"),
  page("career", "career", "# Career\n\n- Synthetic role.\n", "2026-12-22"),
  page("a-very-long-synthetic-page-name-that-should-truncate-cleanly-on-a-phone", "preferences", "# Long\n\n- x\n", "2026-12-20"),
];

export const useMemoryPages = () => ({ pages: PAGES, loading: false, failed: false, retry() {} });
