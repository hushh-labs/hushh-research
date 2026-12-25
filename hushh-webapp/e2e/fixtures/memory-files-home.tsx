import { createRoot } from "react-dom/client";
import { SettingsGroup, SettingsRow } from "../../components/app-ui/settings-ui";
import { TopBarRouteAccessoryHost } from "../../components/app-ui/top-bar-route-accessory";
import { MemoryPagesPanel } from "../../components/files/memory-pages-panel";
import { MemoryFilesHome } from "../../components/profile/memory-files-home";
import { PkmSettingsShell } from "../../components/profile/pkm-settings-shell";
import { Toaster } from "../../components/ui/sonner";
import { askToSaveMemory, showMemorySaved } from "../../lib/agent/memory-save-receipt";
import { emptyMemoryV2 } from "../../lib/pkm/memory-v2";
import { PkmDomainResourceService } from "../../lib/pkm/pkm-domain-resource";
import { FilesService } from "../../lib/files/service";
import { storedDomain } from "./memory-files-home-ports";
import { publishValidatedAuthSessionPrincipal } from "../../lib/auth/session-owner";

publishValidatedAuthSessionPrincipal({ firebaseUid: "synthetic-owner", ownerId: "synthetic-owner", accountGeneration: 0 });

// Synthetic More content: the real More is the existing Memory panel, covered
// by its own suites. This keeps the same grouped-row grammar.
function SyntheticMore() {
  return (
    <div className="space-y-5" data-testid="synthetic-more">
      <SettingsGroup title="Wiki" separatorInset>
        <SettingsRow title="Personal wiki" description="3 pages" chevron onClick={() => {}} />
      </SettingsGroup>
      <SettingsGroup title="Categories" separatorInset>
        <SettingsRow title="Identity" description="2 memories · Ask first" chevron onClick={() => {}} />
        <SettingsRow title="Wallet" description="12 memories" chevron onClick={() => {}} />
      </SettingsGroup>
      <SettingsGroup title="Memory earnings" separatorInset>
        <SettingsRow title="View payments and earnings" description="Track payouts and balance from shared memory" chevron onClick={() => {}} />
      </SettingsGroup>
    </div>
  );
}

const before = emptyMemoryV2();
const after = before.replace("## Facts", "## Facts\n\n- Likes masala chai with no sugar\n- Prefers aisle seats on long flights\n- Works best in the morning and keeps Friday afternoons free for reading");
Object.assign(window, {
  showSavedNote: () => showMemorySaved({ getSession: () => null, previousMarkdown: before, markdown: after }),
  showSaveQuestion: () => askToSaveMemory({ previousMarkdown: before, markdown: after,
    answer: (save) => { document.body.dataset.lastAnswer = String(save); } }),
});

// The real panel, older-notes search and source lookup, over synthetic stored memory.
Object.assign(PkmDomainResourceService, { getStaleFirst: async () => ({ data: storedDomain() }) });
Object.assign(FilesService, { wikiOverview: async () => ({ pages: [], candidateReceipts: [] }) });
const showPages = new URLSearchParams(window.location.search).has("pages");

function Fixture() {
  return (
    <div data-app-inline-measure="bottom-chrome">
      <header data-testid="fixture-top-bar" className="mx-auto flex h-14 w-full max-w-[var(--app-shell-agent)] items-center gap-3 px-4">
        <span className="flex-1 text-lg font-semibold">Memory</span>
        <TopBarRouteAccessoryHost />
        <span aria-hidden className="size-10 rounded-full bg-[color:var(--app-neutral-fill)]" />
      </header>
      <div data-app-scroll-root="true" style={{ position: "relative", height: "calc(100dvh - 3.5rem)", overflowY: "auto" }}>
        <PkmSettingsShell title="Memory" titleRole="agent" titleVisuallyHidden shellWidth="agent">
          {showPages ? <MemoryPagesPanel ownerId="synthetic-owner" />
            : <MemoryFilesHome ownerId="synthetic-owner" more={<SyntheticMore />} />}
        </PkmSettingsShell>
      </div>
      <Toaster />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
