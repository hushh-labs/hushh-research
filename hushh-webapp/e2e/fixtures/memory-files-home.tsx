import { createRoot } from "react-dom/client";
import { SettingsGroup, SettingsRow } from "../../components/app-ui/settings-ui";
import { TopBarRouteAccessoryHost } from "../../components/app-ui/top-bar-route-accessory";
import { MemoryFilesHome } from "../../components/profile/memory-files-home";
import { PkmSettingsShell } from "../../components/profile/pkm-settings-shell";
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
          <MemoryFilesHome ownerId="synthetic-owner" more={<SyntheticMore />} />
        </PkmSettingsShell>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
