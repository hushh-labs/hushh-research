import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("One setup hub terminal action contract", () => {
  it("always finishes root setup through the required vault boundary", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );
    const a2uiStep = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/value-first-a2ui-onboarding.tsx",
      ),
      "utf8",
    );

    expect(a2uiStep).toContain('voiceActionId: "setup.hub_continue"');
    expect(source).toContain("FinanceSetupDraftService.finalizeForVault");
    expect(
      source.lastIndexOf("FinanceSetupDraftService.finalizeForVault"),
    ).toBeLessThan(source.indexOf("const completion = acknowledgeOneSetupExit"));
  });

  it("uses the canonical A2UI commitment footer and preserves root prerequisites", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );
    const a2uiStep = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/value-first-a2ui-onboarding.tsx",
      ),
      "utf8",
    );

    expect(a2uiStep).toContain('testId: "one-setup-master-ack"');
    expect(a2uiStep).toContain("ready: canFinish");
    expect(source).toContain(
      "cloudComplete && phoneVerified && runtimeChoiceComplete",
    );
    expect(source).toContain("hasReadyRuntimeChoice({");
  });

  it("leaves fixed-chrome clearance to the shared app scroll root", () => {
    const styles = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/one-setup-hub.module.css",
      ),
      "utf8",
    );

    expect(styles).not.toContain(".setupShell");
    expect(styles).not.toContain("--app-bottom-inset");
  });

  it("keeps phone and custom AI guardrails visible and keeps tile status styling intact", () => {
    const a2uiStep = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/value-first-a2ui-onboarding.tsx",
      ),
      "utf8",
    );
    const tile = readFileSync(join(process.cwd(), "components/onboarding/setup/capability-setup-tile.tsx"), "utf8");

    expect(a2uiStep).toContain('intent: "onboarding.verify_phone"');
    expect(a2uiStep).toContain('title: "Finish your AI key"');
    expect(tile).toContain('statusTone === "required"');
    expect(tile).toContain("bg-[var(--app-accent-tint)]");
    expect(tile).toContain('aria-current={isCurrent ? "step" : undefined}');
  });

  it("uses the canonical setup icon geometry instead of a setup-specific icon map", () => {
    const tile = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/capability-setup-tile.tsx",
      ),
      "utf8",
    );
    const icon = readFileSync(
      join(process.cwd(), "components/app-ui/agent-section-icon.tsx"),
      "utf8",
    );

    expect(tile).toContain("AgentSectionIcon");
    expect(tile).toContain('size="setup"');
    expect(icon).toContain("setup: {");
    expect(icon).toContain('glyphSurface: "h-9 w-9 rounded-[10px]"');
    expect(icon).toContain('glyph: "h-[22px] w-[22px]"');
  });

  it("keeps the checklist without a redundant progress bar", () => {
    const source = readFileSync(join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"), "utf8");
    expect(source).not.toContain('role="progressbar"');
    expect(source).toContain("setupPrerequisitesComplete");
  });

  it("renders frame-1 immediately without a skeleton and gates the finish action on prerequisites", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );

    expect(source).toContain('runtimeChoiceState === "loading"');
    expect(source).toContain("cloudComplete && phoneVerified && runtimeChoiceComplete");
    expect(source).not.toContain("<Skeleton");
    expect(source).toContain("<ValueFirstA2uiOnboarding");
  });

  it("spends the accent only on a finish that can actually go through", () => {
    const hub = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );
    const footer = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-completion-footer.tsx",
      ),
      "utf8",
    );

    // The master action is gated on the same mandatory AI access choice and
    // must LOOK gated. `disabled:opacity-40/50` over the accent still
    // reads as the blue primary action, which is what made a blocked finish
    // look tappable and then swallow the tap.
    expect(footer).toContain(
      "const isBlockedFilledAction = disabled && !busy && !isQuietSetupAction",
    );
    expect(footer).toContain("disabled:!bg-muted/60");
    // ...and a visible edge with it. `muted` is the page surface in the light
    // theme, so the fill alone leaves no control on screen.
    expect(footer).toContain("disabled:!border-border");
    expect(footer).toContain(
      "aria-disabled={isBlockedTappableAction || undefined}",
    );
    expect(hub).not.toContain("disabled:opacity-40");

    // ...but "looks gated" must not mean "eats the tap". The master action
    // stay tappable while blocked and answer with a toast, because that is the
    // moment someone is asking. The permanent supporting line and the phone
    // `title` tooltip that used to carry the reason are gone -- the tooltip
    // never rendered on touch anyway, which is the only place that action ships.
    expect(footer).toContain("blocked?: boolean");
    expect(footer).toMatch(
      /const isBlockedTappableAction =\s+blocked && !disabled && !busy && !isQuietSetupAction/,
    );
    // One block, not a stacked description -- the two-line toast ceiling.
    expect(hub).toContain('toast.info("Finish your agent setup."');
    expect(hub).not.toContain('description: "Pick how One gets its AI');
    expect(hub).not.toContain(
      "title={\n                !runtimeChoiceComplete",
    );
    expect(hub).not.toContain(
      '? "Choose your AI first."\n                    : "Set up the rest later."',
    );

    // The header summary still names it on both layouts, so the blocker is
    // legible before the tap as well as after it.
    expect(hub).toContain('"Finish your agent setup."');
  });

  it("keeps the mandatory-step language out of system nouns", () => {
    const hub = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );

    // "vault" is an implementation noun. It stays in the code (services,
    // props, test ids) and out of anything a person reads. Every phrase below
    // was rendered on this hub or spoken back by the setup guide.
    const retiredCopy = [
      "Your vault is required to finish setup.",
      "Your vault is required. You can add more capabilities any time.",
      "Your private vault gives One end-to-end encryption.",
      "Your private vault is not ready yet.",
      "Set up private vault",
      "Set up your private vault",
      "Continue to set up your private vault.",
      "Choose an AI access option before continuing.",
      "We could not protect your setup.",
    ];
    for (const phrase of retiredCopy) {
      expect(hub).not.toContain(phrase);
    }

    expect(hub).toContain("This password keeps your private information locked. Only you can open it.");
    expect(hub).toContain("Not even we can read it.");
    // "Add" was the wrong verb for a list of things you SET UP, and the line
    // is the last thing read before "Finish setup".
    expect(hub).not.toContain('"Set up the rest later."');
    expect(hub).not.toContain('"Add the rest any time."');
  });

  it("keeps the quiet Morphy action legible on hover and while disabled", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-completion-footer.tsx",
      ),
      "utf8",
    );

    expect(source).toContain('size = "prominent"');
    expect(source).toContain('size={size}');
    expect(source).toContain("disabled={disabled}");
    expect(source).toContain("aria-disabled={isBlockedTappableAction || undefined}");
  });

  it("prevents KYC setup settlement while its server preference is saving", () => {
    const emailSetup = readFileSync(
      join(
        process.cwd(),
        "app/one/setup/email/email-onboarding-setup-client.tsx",
      ),
      "utf8",
    );
    const coordinator = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-capability-coordinator.tsx",
      ),
      "utf8",
    );

    expect(emailSetup).toContain("pending={saving}");
    expect(emailSetup).toContain("settlementBlocked: saving");
    expect(coordinator).toContain("if (pending) return");
    expect(coordinator).toContain("disabled={pending}");
    expect(coordinator).toMatch(
      /enabled:\s*enabled && routeReady && !settlementBlocked && !isAlreadyComplete/,
    );
  });

  it("never sends the master exit back onto a setup surface", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );

    // completionTarget must drop a `return_to` that resolves to a setup route
    // (e.g. ?return_to=/one/setup). Otherwise Skip/Finish replace()s the hub
    // with itself and looks like a no-op (regression #4630).
    expect(source).toContain("isOneSetupSurfaceRoute(path) ? null : raw");
  });

  it("keeps the master action inside the in-flow A2UI footer on mobile and desktop", () => {
    const hub = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );
    const a2uiStep = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/value-first-a2ui-onboarding.tsx",
      ),
      "utf8",
    );

    expect(hub).not.toContain('data-testid="one-setup-master-ack-mobile"');
    expect(hub).not.toContain('<div className="hidden sm:block">');
    expect(a2uiStep).toContain('testId: "one-setup-master-ack"');
  });

  it("does not reserve header space for a duplicate mobile action", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );

    expect(source).not.toContain(
      '<div className="flex flex-wrap items-start gap-3">',
    );
    expect(source).not.toContain('<div className="min-w-[8rem] flex-1">');
    expect(source).not.toContain('<div className="min-w-0 flex-1">');
    expect(source).not.toContain("basis-[8rem]");
  });

  it("requires vault completion after master setup acknowledgement", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );

    expect(source).toContain("setVaultInvitationOpen(true);");
    expect(source).toContain(
      "const completeSetupAfterVault = useCallback(async ()",
    );
    const masterHandler = source.slice(source.indexOf("const handleMasterAck"));
    expect(masterHandler).not.toContain("acknowledgeOneSetupExit");
    expect(source).toContain("title={VAULT_CREATE_TITLE}");
    expect(source).not.toContain("I’ll do this later");
    expect(source).not.toContain("one-setup-vault-invitation-later");
    expect(source).toContain("<VaultUnlockDialog");
    expect(source).toContain("dismissible={false}");
    expect(source).toContain("PreVaultSensitiveDraftService.finalizeForVault");
    expect(source).toContain("PostUnlockSyncService.run");
    expect(source).toContain("onSuccess={() => undefined}");
  });

  it("keeps the vault boundary after the optional memory import step", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/setup/one-setup-hub.tsx"),
      "utf8",
    );

    // The hub used to replace its whole body with an invitation screen whose
    // only control opened this dialog -- a full screen and an extra tap in
    // front of the last step. Finish setup now opens the lock step itself.
    const masterAckStart = source.indexOf("const handleMasterAck");
    const masterHandler = source.slice(
      masterAckStart,
      source.indexOf("useLocalOnboardingActionHandler", masterAckStart),
    );
    expect(masterHandler).toContain("setVaultDialogOpen(true);");
    expect(source).not.toContain("showVaultInvitation");
    expect(source).not.toContain('data-testid="one-setup-vault-invitation"');
    expect(source).not.toContain("A private place for what matters");
    expect(source).not.toContain(
      'data-testid="one-setup-vault-invitation-open"',
    );

    // ...and the promise that screen carried moves onto the step that needs it.
    const vaultFlow = readFileSync(
      join(process.cwd(), "components/vault/vault-flow.tsx"),
      "utf8",
    );
    expect(vaultFlow).toContain(
      'description="This password keeps your private information locked. Only you can open it."',
    );
    // The recovery key says why it matters, keeps the cannot-show-again warning,
    // and never suggests a photo (cloud photo libraries are not a safe place).
    expect(vaultFlow).toContain("If you lose your password, this key is the only way back in.");
    expect(vaultFlow).toContain("We can’t show it again.");
    expect(vaultFlow.toLowerCase()).not.toContain("photo");
    expect(vaultFlow).not.toContain("<Alert data-vault-recovery-warning");
  });

  it("keeps AI access one tap from the hub instead of behind a prologue", () => {
    const page = readFileSync(
      join(
        process.cwd(),
        "components/connections/gemini-runtime-configuration-page.tsx",
      ),
      "utf8",
    );
    const gate = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/capability-cinematic-intro.tsx",
      ),
      "utf8",
    );

    // AI access is the one step that blocks finishing setup. A prologue with
    // its own Continue button in front of a two-option choice is pure friction.
    expect(page).not.toContain("CapabilityCinematicIntroGate");
    expect(gate).not.toContain('"connections"');
    // Saving either choice requires a separate, enabled Continue action.
    expect(page).not.toContain("void finishSetupAndGoHome();");
    expect(page).toContain("disabled={!canContinue || finishing}");
    expect(page).toContain("returnToSetupHub();");
  });

  it("names the recommended AI option so the default is not worked out by elimination", () => {
    const card = readFileSync(
      join(
        process.cwd(),
        "components/connections/gemini-runtime-settings-card.tsx",
      ),
      "utf8",
    );

    const cloudChoice = readFileSync(join(process.cwd(), "components/connections/cloud-ai-choice.tsx"), "utf8");
    expect(cloudChoice).toContain('<Badge variant="outline">Recommended</Badge>');
    expect(card).toContain("title={defaultLabel}");
    expect(card).toContain("Use existing cloud");
    expect(card).not.toContain("Use Hussh AI");
    expect(card).not.toContain("Azure AI key");
    expect(cloudChoice).toContain("Azure AI ·");
    expect(cloudChoice).toContain("Vertex AI ·");
    const keyChoice = readFileSync(
      join(process.cwd(), "components/connections/gemini-key-choice.tsx"), "utf8",
    );
    expect(card).toContain("GeminiKeyChoice");
    expect(keyChoice).toContain('title="Gemini"');
    expect(card).toContain('title="OpenAI"');
    // System nouns and vendor plumbing stay out of the two rows a person reads.
    expect(card).not.toContain("Hussh managed Gemini");
    expect(card).not.toContain("Use my Gemini access");
    expect(card).not.toContain(
      "It stays only in this session until your private vault is ready.",
    );
  });

  it("does not retain the retired mailbox KYC setup route", () => {
    const vaultFreeSetupSurfaces = [
      "app/one/setup/location/location-onboarding-setup-client.tsx",
    ];

    for (const relativePath of vaultFreeSetupSurfaces) {
      const source = readFileSync(join(process.cwd(), relativePath), "utf8");
      expect(source).not.toContain("VaultUnlockDialog");
      expect(source).not.toContain("CapabilityVaultPrerequisite");
    }

    const emailSetupSource = readFileSync(
      join(
        process.cwd(),
        "app/one/setup/email/email-onboarding-setup-client.tsx",
      ),
      "utf8",
    );
    expect(emailSetupSource).toContain("CapabilityVaultPrerequisite");
    // The retired mailbox workflow page stays retired. /one/kyc is a thin route to the personal Mail KYC flow.
    const kycPage = readFileSync(join(process.cwd(), "app/one/kyc/page.tsx"), "utf8");
    expect(kycPage.split("\n").length).toBeLessThan(20);
    expect(kycPage).toContain("kyc-page-client");
    const kycClient = readFileSync(join(process.cwd(), "app/one/kyc/kyc-page-client.tsx"), "utf8");
    expect(kycClient).toContain("CapabilityVaultPrerequisite");
    expect(kycClient).toContain('<GmailReceiptsPage surface="kyc" />');
    expect(kycClient).not.toMatch(/one-kyc-service|OneKycService|one\/email\/|mailbox/i);

    const existingVaultOnlySurfaces = [
      "app/one/setup/kai/page.tsx",
      "app/one/setup/connected-systems/connected-systems-onboarding-setup-client.tsx",
    ];
    for (const relativePath of existingVaultOnlySurfaces) {
      const source = readFileSync(join(process.cwd(), relativePath), "utf8");
      expect(source).toContain("allowVaultCreation={false}");
    }
  });
});

describe("One setup hub reaches hosting settings cleanly without interrogating new users", () => {
  const a2uiSource = () =>
    readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/value-first-a2ui-onboarding.tsx",
      ),
      "utf8",
    );
  const surfaceSource = () =>
    readFileSync(
      join(process.cwd(), "lib/onboarding/value-first-a2ui-surfaces.ts"),
      "utf8",
    );

  it("exposes a quiet Hosting settings link aimed at the canonical cloud setup route", () => {
    const src = a2uiSource();
    expect(src).toContain('data-testid="one-setup-hosting-settings-link"');
    expect(src).toContain("buildOneSetupCloudRoute(returnTo)");
    expect(src).toContain('data-voice-control-id="one_setup_tile_cloud"');
    expect(src).toContain("Hosting settings");
  });

  it("keeps zero internal jargon and zero em/en dashes across the onboarding A2UI copy", () => {
    const combined = `${a2uiSource()}\n${surfaceSource()}`;
    expect(combined).not.toMatch(/[—–]/);
    for (const banned of [
      "Choose your AI",
      "Choose where Agent One works for you",
      "Advanced hosting",
      "Personal World Model",
      "PKM",
      "PCHP",
      "Puppy One",
      "agent home",
    ]) {
      expect(combined).not.toContain(banned);
    }
  });
});
