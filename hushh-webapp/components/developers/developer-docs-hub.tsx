"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Cable,
  ClipboardCopy,
  Globe,
  KeyRound,
  LifeBuoy,
  LockKeyhole,
  RefreshCcw,
  ScanSearch,
  ShieldCheck,
  Workflow,
} from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { useIsMobile } from "@/hooks/use-mobile";
import { useAuth } from "@/hooks/use-auth";
import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { AuthService } from "@/lib/services/auth-service";
import { AppleIcon, GoogleIcon } from "@hushh/morphy/ui/social-icons";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import {
  buildIntegrationModes,
  buildMcpSnippets,
  buildRestSnippets,
  buildWorkspaceSnippets,
  CONSENT_FLOW_STEPS,
  DEVELOPER_ACCESS_NOTES,
  DEVELOPER_SAMPLE_PAYLOADS,
  DEVELOPER_SECTIONS,
  FAQ_ITEMS,
  MCP_PUBLIC_LINKS,
  PUBLIC_MCP_AUTHENTICATION,
  PUBLIC_SCOPE_PATTERNS,
  PUBLIC_MCP_ENVIRONMENT,
  PUBLIC_MCP_TOOLS,
  PUBLIC_TOOL_NAMES,
  REST_ENDPOINTS,
} from "@/lib/developers/content";
import {
  resolveDeveloperRuntime,
  type DeveloperRuntime,
} from "@/lib/developers/runtime";
import { ROUTES } from "@/lib/navigation/routes";
import {
  DeveloperPortalRequestError,
  createOrRotateDeveloperOAuthClient,
  enableDeveloperAccess,
  getDeveloperAccess,
  getDeveloperOAuthClient,
  getLiveDeveloperDocs,
  rotateDeveloperAccessToken,
  updateDeveloperOAuthRedirectUris,
  updateDeveloperAccessProfile,
  type DeveloperOAuthClient,
  type DeveloperPortalAccess,
  type LiveDocsResponse,
} from "@/lib/services/developer-portal-service";
import { copyToClipboard } from "@/lib/utils/clipboard";
import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { KnowledgeSectionHeader } from "@/components/app-ui/knowledge-section-header";
import { SectionHeader } from "@/components/app-ui/page-sections";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
  SurfaceInset,
} from "@/components/app-ui/surfaces";
import { AuthProviderButton } from "@/components/onboarding/AuthProviderButton";
import {
  SettingsGroup,
  SettingsRow,
  SegmentedTabs,
} from "@/components/profile/settings-ui";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldSeparator,
} from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

type ProfileDraft = {
  display_name: string;
  website_url: string;
  brand_image_url: string;
  support_url: string;
  policy_url: string;
};

const EMPTY_PROFILE_DRAFT: ProfileDraft = {
  display_name: "",
  website_url: "",
  brand_image_url: "",
  support_url: "",
  policy_url: "",
};

// Quick Start is the whole first-read path. The remaining reference material
// stays available as concise, user-opened sections instead of a wall of cards.
const DEFAULT_OPEN_SECTIONS: string[] = [];

function formatDeveloperAccessError(
  error: unknown,
  runtime: DeveloperRuntime,
  fallback: string,
) {
  if (
    error instanceof DeveloperPortalRequestError &&
    (error.code === "DEVELOPER_API_DISABLED" ||
      error.code === "DEVELOPER_API_DISABLED_IN_PRODUCTION")
  ) {
    if (runtime.environment === "local") {
      return "Developer access is turned off in this local environment. Enable developer access on the backend and refresh this page.";
    }

    if (runtime.environment === "uat") {
      return "Developer access is not enabled on the current UAT environment yet.";
    }

    return "Developer access is not enabled on this environment.";
  }

  return error instanceof Error ? error.message : fallback;
}

async function copyText(value: string, label: string) {
  try {
    const copied = await copyToClipboard(value);
    if (!copied) {
      throw new Error("clipboard_unavailable");
    }
    toast.success(`${label} copied`);
  } catch (error) {
    console.error("[developers] copy failed", error);
    toast.error(`Could not copy ${label.toLowerCase()}`);
  }
}

function scrollToSection(sectionId: string) {
  const target = document.getElementById(sectionId);
  if (!target) {
    return;
  }

  target.scrollIntoView({ behavior: "smooth", block: "start" });
  window.history.replaceState(null, "", `#${sectionId}`);
}

function addOpenSection(current: string[], sectionId: string) {
  return current.includes(sectionId) ? current : [...current, sectionId];
}

function removeOpenSection(current: string[], sectionId: string) {
  return current.filter((value) => value !== sectionId);
}

function findDeveloperSection(sectionId: string) {
  return DEVELOPER_SECTIONS.find((section) => section.id === sectionId);
}

function RuntimeValueRow({
  label,
  value,
  copyLabel,
  isMobile,
}: {
  label: string;
  value: string;
  copyLabel: string;
  isMobile: boolean;
}) {
  if (isMobile) {
    return (
      <SurfaceInset className="min-w-0 max-w-full space-y-3">
        <div className="flex items-center justify-between gap-3">
          <p className="text-one-caption font-semibold uppercase tracking-[0.18em] text-muted-foreground">
            {label}
          </p>
          <MorphyButton
            variant="none"
            effect="glass"
            size="sm"
            className="shrink-0"
            onClick={() => copyText(value, copyLabel)}
          >
            <ClipboardCopy className="size-4" />
            Copy
          </MorphyButton>
        </div>
        <div className="max-w-full min-w-0 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)]/80 bg-background/85 px-3 py-3 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-foreground break-all">
          {value}
        </div>
      </SurfaceInset>
    );
  }

  return (
    <InputGroup>
      <InputGroupAddon>
        <InputGroupText>{label}</InputGroupText>
      </InputGroupAddon>
      <InputGroupInput readOnly value={value} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton onClick={() => copyText(value, copyLabel)}>
          <ClipboardCopy className="size-4" />
          Copy
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

function CodeList({ values }: { values: readonly string[] }) {
  return (
    <div className="min-w-0 max-w-full divide-y divide-[color:var(--app-separator)]/75 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)]/80 bg-background/70">
      {values.map((value) => (
        <code
          key={value}
          className="block max-w-full min-w-0 overflow-x-auto px-3 py-2.5 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-foreground"
        >
          {value}
        </code>
      ))}
    </div>
  );
}

function PublicToolCatalog() {
  return (
    <div className="min-w-0 max-w-full divide-y divide-[color:var(--app-separator)]/75 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)]/80 bg-background/55">
      {PUBLIC_MCP_TOOLS.map((tool) => (
        <div key={tool.name} className="min-w-0 space-y-1 px-4 py-3">
          <code className="block min-w-0 break-words font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] font-semibold text-foreground">
            {tool.name}
          </code>
          <p className="text-one-body text-muted-foreground">
            {tool.summary}
          </p>
        </div>
      ))}
    </div>
  );
}

function SnippetCard({
  title,
  description,
  note,
  code,
  copyLabel,
}: {
  title: string;
  description: string;
  note?: string;
  code: string;
  copyLabel: string;
}) {
  return (
    <SurfaceInset className="min-w-0 max-w-full space-y-4">
      <div className="min-w-0 space-y-1">
        <div className="min-w-0 space-y-1">
          <h3 className="text-one-heading font-semibold text-foreground">{title}</h3>
          <p className="text-one-body text-muted-foreground">
            {description}
          </p>
          {note ? (
            <p className="text-one-caption uppercase tracking-[0.14em] text-muted-foreground/80">
              {note}
            </p>
          ) : null}
        </div>
      </div>
      <div
        data-slot="developer-code-editor"
        className="min-w-0 max-w-full w-full overflow-hidden rounded-[var(--app-card-radius-compact)] border border-black/30 bg-[#1c1d1f] shadow-sm dark:border-white/10"
      >
        <div className="flex min-h-10 [@media(max-width:767px),(any-pointer:coarse)]:min-h-11 items-center justify-between gap-2 border-b border-white/10 bg-black/15 px-3">
          <div className="flex min-w-0 items-center gap-2" aria-hidden="true">
            <span className="size-2 shrink-0 rounded-full bg-[#f92672]" />
            <span className="size-2 shrink-0 rounded-full bg-[#fd971f]" />
            <span className="size-2 shrink-0 rounded-full bg-[#a6e22e]" />
            <span className="ml-1 truncate font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] uppercase tracking-[0.14em] text-[#f8f8f2]/55">
              {title}
            </span>
          </div>
          <MorphyButton
            variant="none"
            effect="fade"
            size="sm"
            className="size-7 min-h-0 [@media(max-width:767px),(any-pointer:coarse)]:size-11 shrink-0 rounded-lg p-0 text-[#f8f8f2]/75 hover:bg-white/10 hover:text-[#f8f8f2]"
            onClick={() => copyText(code, copyLabel)}
            aria-label={`Copy ${copyLabel}`}
            title={`Copy ${copyLabel}`}
          >
            <ClipboardCopy className="size-3.5" />
          </MorphyButton>
        </div>
        <div
          data-no-route-swipe
          data-swipe-views-horizontal-scroll
          className="min-w-0 max-w-full w-full overflow-x-auto overscroll-x-contain [-webkit-overflow-scrolling:touch]"
        >
          <pre className="min-w-max whitespace-pre px-4 py-4 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-[#f8f8f2]">
            <code>{code}</code>
          </pre>
        </div>
      </div>
    </SurfaceInset>
  );
}

function DeveloperSectionShell({
  sectionId,
  header,
  children,
  mobileOpenSections,
  onMobileSectionChange,
}: {
  sectionId: string;
  header: React.ReactNode;
  children: React.ReactNode;
  mobileOpenSections: string[];
  onMobileSectionChange: (sectionId: string, isOpen: boolean) => void;
}) {
  const section = findDeveloperSection(sectionId);

  if (!section) {
    return null;
  }

  const isOpen = mobileOpenSections.includes(sectionId);

  return (
    <section id={sectionId} className="scroll-mt-24">
      <Accordion
        type="single"
        collapsible
        value={isOpen ? sectionId : ""}
        onValueChange={(value) =>
          onMobileSectionChange(sectionId, value === sectionId)
        }
        className="border-b border-[color:var(--app-separator)]/80 last:border-b-0"
      >
        <AccordionItem value={sectionId} className="border-b-0">
          <AccordionTrigger className="py-4 hover:no-underline">
            <div className="min-w-0 space-y-1 text-left">
              <p className="text-one-caption font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                {section.label}
              </p>
              <p className="text-one-heading font-semibold text-foreground">
                {section.summary}
              </p>
            </div>
          </AccordionTrigger>
          <AccordionContent className="pb-5">
            <div className="space-y-5 pt-2">
              {header}
              {children}
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  );
}

function SignedOutAccessCard({
  authLoading,
  onGoogle,
  onApple,
}: {
  authLoading: boolean;
  onGoogle: () => Promise<void>;
  onApple: () => Promise<void>;
}) {
  return (
    <SurfaceCard>
      <SurfaceCardContent className="pt-6">
        <Empty className="border-[color:var(--app-separator)]/80 bg-background/65">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <LockKeyhole className="size-5" />
            </EmptyMedia>
            <EmptyTitle>
              Optional: unlock your personal developer workspace
            </EmptyTitle>
            <EmptyDescription>
              The docs and live contract stay open to everyone on this page.
              Sign in only when you want a personal developer token, editable
              app identity, and copy-ready snippets tied to your hussh account.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <FieldGroup>
              <AuthProviderButton
                label="Continue with Google"
                icon={<GoogleIcon size={20} />}
                disabled={authLoading}
                onClick={onGoogle}
              />
              <FieldSeparator>Or</FieldSeparator>
              <AuthProviderButton
                label="Continue with Apple"
                icon={<AppleIcon size={20} />}
                disabled={authLoading}
                onClick={onApple}
              />
            </FieldGroup>
          </EmptyContent>
        </Empty>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

function AccessWorkspace({
  access,
  accessLoading,
  accessError,
  authLoading,
  runtime,
  signedInEmail,
  signedInDisplayName,
  profileDraft,
  profileSaving,
  revealedToken,
  oauthClient,
  revealedClientSecret,
  oauthRedirectUris,
  oauthSaving,
  isMobile,
  onEnable,
  onProfileDraftChange,
  onRotateKey,
  onCreateOrRotateOAuthClient,
  onOAuthRedirectUrisChange,
  onSaveOAuthRedirectUris,
  onSaveProfile,
  onSignOut,
}: {
  access: DeveloperPortalAccess | null;
  accessLoading: boolean;
  accessError: string | null;
  authLoading: boolean;
  runtime: DeveloperRuntime;
  signedInEmail?: string | null;
  signedInDisplayName?: string | null;
  profileDraft: ProfileDraft;
  profileSaving: boolean;
  revealedToken: string | null;
  oauthClient: DeveloperOAuthClient | null;
  revealedClientSecret: string | null;
  oauthRedirectUris: string;
  oauthSaving: boolean;
  isMobile: boolean;
  onEnable: () => Promise<void>;
  onProfileDraftChange: (field: keyof ProfileDraft, value: string) => void;
  onRotateKey: () => Promise<void>;
  onCreateOrRotateOAuthClient: () => Promise<void>;
  onOAuthRedirectUrisChange: (value: string) => void;
  onSaveOAuthRedirectUris: () => Promise<void>;
  onSaveProfile: () => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const [workspaceTab, setWorkspaceTab] = useState<
    "overview" | "tokens" | "profile" | "contract"
  >("overview");

  if (accessLoading) {
    return (
      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Developer workspace</SurfaceCardTitle>
          <SurfaceCardDescription>
            Loading your app identity and active token.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent className="space-y-4">
          <Skeleton className="h-24 rounded-[var(--app-card-radius-standard)]" />
          <Skeleton className="h-10 rounded-[var(--app-card-radius-compact)]" />
          <Skeleton className="h-10 rounded-[var(--app-card-radius-compact)]" />
        </SurfaceCardContent>
      </SurfaceCard>
    );
  }

  if (!access?.access_enabled) {
    return (
      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>
            Enable self-serve developer access
          </SurfaceCardTitle>
          <SurfaceCardDescription>
            One developer app and one active credential are created for your
            hussh account. Information access still requires a separate
            user-by-user decision in Access.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent className="space-y-5">
          <SurfaceInset className="space-y-2">
            <p className="text-one-caption font-semibold uppercase tracking-[0.18em] text-primary/80">
              Current hussh account
            </p>
            <p className="text-one-label font-semibold text-foreground">
              {signedInDisplayName || signedInEmail || "Signed-in user"}
            </p>
            {signedInEmail ? (
              <p className="text-one-body text-muted-foreground">
                Developer access will be created for{" "}
                <code>{signedInEmail}</code>.
              </p>
            ) : (
              <p className="text-one-body text-muted-foreground">
                Developer access will be created for the hussh account currently
                signed in on this page.
              </p>
            )}
          </SurfaceInset>
          <Empty className="border-[color:var(--app-separator)]/80 bg-background/65 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <KeyRound className="size-5" />
              </EmptyMedia>
              <EmptyTitle>
                Your developer workspace is not enabled yet
              </EmptyTitle>
              <EmptyDescription>
                Turn on access once and your app identity, developer token, and
                live setup snippets will be generated from this signed-in hussh
                account.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <MorphyButton onClick={onEnable} disabled={authLoading} fullWidth>
                Enable developer access
              </MorphyButton>
              <MorphyButton
                variant="none"
                effect="glass"
                onClick={onSignOut}
                disabled={authLoading}
                fullWidth
              >
                Switch account
              </MorphyButton>
              {accessError ? (
                <p className="text-one-body text-destructive">
                  {accessError}
                </p>
              ) : null}
            </EmptyContent>
          </Empty>
        </SurfaceCardContent>
      </SurfaceCard>
    );
  }

  return (
    <SurfaceCard>
      <SurfaceCardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <SurfaceCardTitle>Developer workspace</SurfaceCardTitle>
            <SurfaceCardDescription>
              Manage the identity people see in Access, keep one
              active credential, and copy setup snippets without leaving this
              page.
            </SurfaceCardDescription>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            <MorphyButton
              variant="none"
              effect="glass"
              size="sm"
              className="w-full sm:w-auto"
              onClick={onRotateKey}
            >
              <RefreshCcw className="size-4" />
              Rotate token
            </MorphyButton>
            <MorphyButton
              variant="none"
              effect="glass"
              size="sm"
              className="w-full sm:w-auto"
              onClick={onSignOut}
            >
              Sign out
            </MorphyButton>
          </div>
        </div>
      </SurfaceCardHeader>
      <SurfaceCardContent className="space-y-5">
        {accessError ? (
          <p className="rounded-2xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-one-body text-destructive">
            {accessError}
          </p>
        ) : null}

        <div className="space-y-5">
          <SegmentedTabs
            value={workspaceTab}
            onValueChange={(value) =>
              setWorkspaceTab(
                value as "overview" | "tokens" | "profile" | "contract",
              )
            }
            mobileColumns={2}
            options={[
              { value: "overview", label: "Overview" },
              { value: "tokens", label: "Credentials" },
              { value: "profile", label: "Profile" },
              { value: "contract", label: "Contract" },
            ]}
          />

          {workspaceTab === "overview" ? (
            <div className="min-w-0 space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-150">
              <SurfaceInset className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="min-w-0 space-y-2">
                  <p className="text-one-caption font-semibold uppercase tracking-[0.18em] text-primary/80">
                    App Identity
                  </p>
                  <h3 className="text-one-title font-semibold text-foreground">
                    {access.app?.display_name || "Hussh developer app"}
                  </h3>
                  <p className="text-one-body text-muted-foreground">
                    Agent id: <code className="font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)]">{access.app?.agent_id}</code>
                  </p>
                  <p className="text-one-body text-muted-foreground">
                    Contact mail: <code className="font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)]">{access.app?.contact_email}</code>
                  </p>
                </div>
                <div className="min-w-0 space-y-2">
                  <p className="text-one-caption font-semibold uppercase tracking-[0.18em] text-primary/80">
                    Access Model
                  </p>
                  {DEVELOPER_ACCESS_NOTES.map((note) => (
                    <p
                      key={note}
                      className="text-one-body text-muted-foreground"
                    >
                      {note}
                    </p>
                  ))}
                </div>
              </SurfaceInset>
              <div className="min-w-0 space-y-3">
                <p className="text-one-heading font-semibold text-foreground">
                  Current token
                </p>
                <RuntimeValueRow
                  label="Prefix"
                  value={access.active_token?.token_prefix || "No active token"}
                  copyLabel="Token prefix"
                  isMobile={isMobile}
                />
                {revealedToken ? (
                  <div className="rounded-2xl border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-one-body text-amber-900 dark:text-amber-200">
                    <p className="font-medium">New token revealed once</p>
                    <p className="mt-1">
                      Save this now. It will not be shown again after you leave
                      this page.
                    </p>
                    <div className="mt-3 flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center">
                      <code className="block max-w-full min-w-0 overflow-x-auto whitespace-nowrap rounded-lg bg-background/80 px-3 py-2 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)]">
                        {revealedToken}
                      </code>
                      <MorphyButton
                        variant="none"
                        effect="glass"
                        size="sm"
                        className="w-full shrink-0 sm:w-auto"
                        onClick={() =>
                          copyText(revealedToken, "Developer token")
                        }
                      >
                        <ClipboardCopy className="size-4" />
                        Copy token
                      </MorphyButton>
                    </div>
                  </div>
                ) : null}
              </div>
              <SurfaceInset className="min-w-0 space-y-3">
                <div className="space-y-1">
                  <p className="text-one-heading font-semibold text-foreground">
                    OAuth for remote connectors
                  </p>
                  <p className="text-one-body text-muted-foreground">
                    Use authorization code with S256 PKCE. OAuth signs a
                    connector in; each information request still needs its own
                    consent.
                  </p>
                </div>
                {oauthClient ? (
                  <>
                    <RuntimeValueRow
                      label="Client ID"
                      value={oauthClient.client_id}
                      copyLabel="OAuth client ID"
                      isMobile={isMobile}
                    />
                    <p className="text-one-caption text-muted-foreground">
                      Secret prefix: {oauthClient.client_secret_prefix}
                    </p>
                  </>
                ) : (
                  <p className="text-one-body text-muted-foreground">
                    Create a client before registering its callback URI.
                  </p>
                )}
                {revealedClientSecret ? (
                  <div className="rounded-[18px] border border-amber-500/20 bg-amber-500/5 p-3 text-one-body">
                    <p className="font-medium">Client secret (shown once)</p>
                    <code className="mt-2 block max-w-full min-w-0 overflow-x-auto rounded-lg bg-background/80 p-2 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)]">
                      {revealedClientSecret}
                    </code>
                    <MorphyButton
                      variant="none"
                      effect="glass"
                      size="sm"
                      className="mt-2"
                      onClick={() =>
                        copyText(revealedClientSecret, "OAuth client secret")
                      }
                    >
                      <ClipboardCopy className="size-4" /> Copy secret
                    </MorphyButton>
                  </div>
                ) : null}
                <MorphyButton
                  variant="none"
                  effect="glass"
                  size="sm"
                  onClick={onCreateOrRotateOAuthClient}
                  disabled={oauthSaving}
                >
                  <KeyRound className="size-4" />{" "}
                  {oauthClient ? "Rotate OAuth secret" : "Create OAuth client"}
                </MorphyButton>
                <div className="space-y-2">
                  <label
                    className="text-one-label font-medium"
                    htmlFor="oauth-redirect-uris"
                  >
                    Registered redirect URIs
                  </label>
                  <textarea
                    id="oauth-redirect-uris"
                    value={oauthRedirectUris}
                    onChange={(event) =>
                      onOAuthRedirectUrisChange(event.target.value)
                    }
                    placeholder="https://connector.example.com/oauth/callback"
                    rows={3}
                    className="w-full rounded-[14px] border border-border bg-background px-3 py-2 text-one-body"
                  />
                  <p className="text-one-caption text-muted-foreground">
                    One exact HTTPS URI per line. Loopback HTTP is allowed only
                    for local development.
                  </p>
                  <MorphyButton
                    variant="none"
                    effect="glass"
                    size="sm"
                    onClick={onSaveOAuthRedirectUris}
                    disabled={!oauthClient || oauthSaving}
                  >
                    Save redirect URIs
                  </MorphyButton>
                </div>
              </SurfaceInset>
            </div>
          ) : null}

          {workspaceTab === "tokens" ? (
            <div className="min-w-0 space-y-3 animate-in fade-in slide-in-from-bottom-2 duration-150">
              <p className="text-one-heading font-semibold text-foreground">
                Self-serve credentials
              </p>
              <SurfaceInset className="min-w-0 space-y-3">
                {PUBLIC_MCP_AUTHENTICATION.selfServeMethods.map((method) => (
                  <div className="space-y-1" key={method.id}>
                    <p className="text-one-label font-semibold text-foreground">
                      {method.label}
                    </p>
                    <p className="text-one-body text-muted-foreground">
                      {method.detail}
                    </p>
                  </div>
                ))}
                <RuntimeValueRow
                  label="OAuth discovery"
                  value={PUBLIC_MCP_AUTHENTICATION.discoveryUrl}
                  copyLabel="OAuth discovery URL"
                  isMobile={isMobile}
                />
                <RuntimeValueRow
                  label="Scope"
                  value={PUBLIC_MCP_AUTHENTICATION.scope}
                  copyLabel="OAuth scope"
                  isMobile={isMobile}
                />
                <p className="text-one-caption text-muted-foreground">
                  {PUBLIC_MCP_AUTHENTICATION.partnerOnlyMethod.label} is limited
                  to operations-provisioned partner integrations. It is not a
                  self-serve grant and does not issue refresh tokens.
                </p>
              </SurfaceInset>
              <RuntimeValueRow
                label="MCP URL"
                value={runtime.remoteMcpUrlTemplate.replace(
                  "<developer-token>",
                  revealedToken || "<developer-token>",
                )}
                copyLabel="Remote MCP URL"
                isMobile={isMobile}
              />
              <RuntimeValueRow
                label="Env"
                value={`${access.developer_token_env_var}=${revealedToken || "<developer-token>"}`}
                copyLabel="Developer env var"
                isMobile={isMobile}
              />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <MorphyButton
                  variant="none"
                  effect="glass"
                  size="sm"
                  className="w-full sm:w-auto"
                  onClick={onRotateKey}
                >
                  <RefreshCcw className="size-4" />
                  Rotate token
                </MorphyButton>
                <code className="font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-muted-foreground">
                  Prefix: {access.active_token?.token_prefix}
                </code>
              </div>
            </div>
          ) : null}

          {workspaceTab === "profile" ? (
            <SurfaceInset className="animate-in fade-in slide-in-from-bottom-2 duration-150">
              <FieldSet>
                <FieldGroup>
                  <Field orientation="responsive">
                    <FieldLabel htmlFor="developer-display-name">
                      Display name
                    </FieldLabel>
                    <FieldDescription>
                      This is the app identity shown to users when they review
                      requests in Access.
                    </FieldDescription>
                    <InputGroup>
                      <InputGroupInput
                        id="developer-display-name"
                        value={profileDraft.display_name}
                        onChange={(event) =>
                          onProfileDraftChange(
                            "display_name",
                            event.target.value,
                          )
                        }
                        placeholder="Your app name"
                      />
                    </InputGroup>
                  </Field>
                  <Field orientation="responsive">
                    <FieldLabel htmlFor="developer-website-url">
                      Website
                    </FieldLabel>
                    <FieldDescription>
                      Optional public site developers and users can inspect.
                    </FieldDescription>
                    <InputGroup>
                      <InputGroupInput
                        id="developer-website-url"
                        type="url"
                        value={profileDraft.website_url}
                        onChange={(event) =>
                          onProfileDraftChange(
                            "website_url",
                            event.target.value,
                          )
                        }
                        placeholder="https://example.com"
                      />
                    </InputGroup>
                  </Field>
                  <Field orientation="responsive">
                    <FieldLabel htmlFor="developer-brand-image-url">
                      Brand image URL
                    </FieldLabel>
                    <FieldDescription>
                      Optional logo or avatar shown in consent review surfaces
                      and push notifications.
                    </FieldDescription>
                    <InputGroup>
                      <InputGroupInput
                        id="developer-brand-image-url"
                        type="url"
                        value={profileDraft.brand_image_url}
                        onChange={(event) =>
                          onProfileDraftChange(
                            "brand_image_url",
                            event.target.value,
                          )
                        }
                        placeholder="https://example.com/logo.png"
                      />
                    </InputGroup>
                  </Field>
                  <Field orientation="responsive">
                    <FieldLabel htmlFor="developer-support-url">
                      Support URL
                    </FieldLabel>
                    <FieldDescription>
                      Shown in trust conversations and support follow-ups.
                    </FieldDescription>
                    <InputGroup>
                      <InputGroupInput
                        id="developer-support-url"
                        type="url"
                        value={profileDraft.support_url}
                        onChange={(event) =>
                          onProfileDraftChange(
                            "support_url",
                            event.target.value,
                          )
                        }
                        placeholder="https://example.com/support"
                      />
                    </InputGroup>
                  </Field>
                  <Field orientation="responsive">
                    <FieldLabel htmlFor="developer-policy-url">
                      Policy URL
                    </FieldLabel>
                    <FieldDescription>
                      Privacy or information policy users can review before granting
                      access.
                    </FieldDescription>
                    <InputGroup>
                      <InputGroupInput
                        id="developer-policy-url"
                        type="url"
                        value={profileDraft.policy_url}
                        onChange={(event) =>
                          onProfileDraftChange("policy_url", event.target.value)
                        }
                        placeholder="https://example.com/privacy"
                      />
                    </InputGroup>
                  </Field>
                </FieldGroup>
                <MorphyButton
                  onClick={onSaveProfile}
                  disabled={profileSaving}
                  fullWidth
                >
                  {profileSaving ? "Saving..." : "Save profile"}
                </MorphyButton>
              </FieldSet>
            </SurfaceInset>
          ) : null}

          {workspaceTab === "contract" ? (
            <div className="min-w-0 space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-150">
              <SurfaceInset className="min-w-0 space-y-3">
                <p className="text-one-heading font-semibold text-foreground">
                  Public beta tools
                </p>
                <CodeList values={PUBLIC_TOOL_NAMES} />
              </SurfaceInset>
              <SurfaceInset className="min-w-0 space-y-3">
                <p className="text-one-heading font-semibold text-foreground">
                  Dynamic scope grammar
                </p>
                <CodeList values={PUBLIC_SCOPE_PATTERNS} />
              </SurfaceInset>
            </div>
          ) : null}
        </div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

export function DeveloperDocsHub({
  initialOrigin = null,
}: {
  initialOrigin?: string | null;
}) {
  const runtime = useMemo(
    () => resolveDeveloperRuntime(initialOrigin),
    [initialOrigin],
  );
  const integrationModes = useMemo(
    () => buildIntegrationModes(runtime),
    [runtime],
  );
  const restSnippets = useMemo(() => buildRestSnippets(runtime), [runtime]);
  const mcpSnippets = useMemo(() => buildMcpSnippets(runtime), [runtime]);
  const isMobile = useIsMobile();

  const { user, userId, loading, signOut, setNativeUser, checkAuth } = useAuth();
  const [integrationTab, setIntegrationTab] = useState<
    "rest" | "remote-mcp" | "npm"
  >("remote-mcp");
  const [mobileOpenSections, setMobileOpenSections] = useState<string[]>(
    DEFAULT_OPEN_SECTIONS,
  );
  const [liveDocs, setLiveDocs] = useState<LiveDocsResponse | null>(null);
  const [liveDocsLoading, setLiveDocsLoading] = useState(true);
  const [access, setAccess] = useState<DeveloperPortalAccess | null>(null);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [profileDraft, setProfileDraft] =
    useState<ProfileDraft>(EMPTY_PROFILE_DRAFT);
  const [profileSaving, setProfileSaving] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [oauthClient, setOAuthClient] = useState<DeveloperOAuthClient | null>(
    null,
  );
  const [revealedClientSecret, setRevealedClientSecret] = useState<
    string | null
  >(null);
  const [oauthRedirectUris, setOAuthRedirectUris] = useState("");
  const [oauthSaving, setOAuthSaving] = useState(false);
  const initialHashHandledRef = useRef(false);
  const lastAccessRefreshUidRef = useRef<string | null | undefined>(undefined);
  const workspaceSnippets = useMemo(
    () => buildWorkspaceSnippets(runtime, revealedToken || "<developer-token>"),
    [revealedToken, runtime],
  );
  useEffect(() => {
    let cancelled = false;

    async function loadLiveDocs() {
      setLiveDocsLoading(true);
      try {
        const payload = await getLiveDeveloperDocs();
        if (cancelled) {
          return;
        }
        setLiveDocs(payload);
      } catch {
        if (cancelled) {
          return;
        }
      } finally {
        if (!cancelled) {
          setLiveDocsLoading(false);
        }
      }
    }

    loadLiveDocs();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!access?.app) {
      setProfileDraft(EMPTY_PROFILE_DRAFT);
      return;
    }

    setProfileDraft({
      display_name: access.app.display_name || "",
      website_url: access.app.website_url || "",
      brand_image_url: access.app.brand_image_url || "",
      support_url: access.app.support_url || "",
      policy_url: access.app.policy_url || "",
    });
  }, [access?.app]);

  useEffect(() => {
    if (initialHashHandledRef.current) {
      return;
    }

    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) {
      initialHashHandledRef.current = true;
      return;
    }

    initialHashHandledRef.current = true;
    setMobileOpenSections((current) => addOpenSection(current, hash));

    const timer = window.setTimeout(() => {
      scrollToSection(hash);
    }, 160);

    return () => window.clearTimeout(timer);
  }, []);

  const refreshAccess = useCallback(
    async (currentUser = user, ownerId = userId) => {
      if (!currentUser) {
        setAccess(null);
        setAccessError(null);
        setRevealedToken(null);
        setOAuthClient(null);
        setRevealedClientSecret(null);
        setOAuthRedirectUris("");
        return;
      }

      setAccessLoading(true);
      try {
        const idToken = await currentUser.getIdToken();
        const payload = await getDeveloperAccess(idToken, {
          userId: ownerId ?? undefined,
        });
        setAccess(payload);
        const client = payload.access_enabled
          ? await getDeveloperOAuthClient(idToken).catch(() => null)
          : null;
        setOAuthClient(client);
        setOAuthRedirectUris(client?.redirect_uris.join("\n") || "");
        setAccessError(null);
      } catch (error) {
        setAccess(null);
        setAccessError(
          formatDeveloperAccessError(
            error,
            runtime,
            "Failed to load developer access.",
          ),
        );
      } finally {
        setAccessLoading(false);
      }
    },
    [runtime, user, userId],
  );

  useEffect(() => {
    if (loading) {
      return;
    }

    // Identity plus owner: a pending sign-in, its validation and sign-out each refresh.
    const nextUid = user ? `${user.uid}:${userId ?? ""}` : null;
    if (lastAccessRefreshUidRef.current === nextUid) {
      return;
    }

    lastAccessRefreshUidRef.current = nextUid;
    void refreshAccess(user, userId);
  }, [loading, refreshAccess, user, userId]);

  async function handleProviderSignIn(provider: "google" | "apple") {
    try {
      const authResult =
        provider === "google"
          ? await AuthService.signInWithGoogle()
          : await AuthService.signInWithApple();
      setNativeUser(authResult.user);
      // The backend decides whether this is the first-account welcome.
      void ApiService.notifyFirstWelcome();
      await checkAuth();
      // Cache under the owner only once it is validated for this sign-in.
      const principal = snapshotValidatedAuthSessionPrincipal();
      await refreshAccess(
        authResult.user,
        principal?.firebaseUid === authResult.user.uid ? principal.ownerId : null,
      );
    } catch (error) {
      console.error(`[developers] ${provider} sign-in failed`, error);
    }
  }

  async function handleEnableAccess() {
    if (!user || !userId) {
      toast.error("Sign in before enabling developer access");
      return;
    }

    setAccessLoading(true);
    try {
      const idToken = await user.getIdToken();
      const payload = await enableDeveloperAccess(idToken, {
        userId,
      });
      setAccess(payload);
      setRevealedToken(payload.raw_token || null);
      setAccessError(null);
      toast.success("Developer access enabled");
    } catch (error) {
      const message = formatDeveloperAccessError(
        error,
        runtime,
        "Could not enable developer access.",
      );
      setAccessError(message);
      toast.error(message);
    } finally {
      setAccessLoading(false);
    }
  }

  async function handleRotateKey() {
    if (!user || !userId) {
      toast.error("Sign in before rotating a token");
      return;
    }

    try {
      const idToken = await user.getIdToken();
      const payload = await rotateDeveloperAccessToken(idToken, {
        userId,
      });
      setAccess(payload);
      setRevealedToken(payload.raw_token || null);
      setAccessError(null);
      toast.success("Developer token rotated");
    } catch (error) {
      const message = formatDeveloperAccessError(
        error,
        runtime,
        "Could not rotate the token.",
      );
      setAccessError(message);
      toast.error(message);
    }
  }

  async function handleCreateOrRotateOAuthClient() {
    if (!user) {
      toast.error("Sign in before creating an OAuth client");
      return;
    }
    setOAuthSaving(true);
    try {
      const payload = await createOrRotateDeveloperOAuthClient(
        await user.getIdToken(),
      );
      setOAuthClient(payload);
      setOAuthRedirectUris(payload.redirect_uris.join("\n"));
      setRevealedClientSecret(payload.raw_client_secret || null);
      setAccessError(null);
      toast.success("OAuth client secret generated");
    } catch (error) {
      const message = formatDeveloperAccessError(
        error,
        runtime,
        "Could not create the OAuth client.",
      );
      setAccessError(message);
      toast.error(message);
    } finally {
      setOAuthSaving(false);
    }
  }

  async function handleSaveOAuthRedirectUris() {
    if (!user) {
      toast.error("Sign in before saving redirect URIs");
      return;
    }
    setOAuthSaving(true);
    try {
      const redirectUris = oauthRedirectUris
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean);
      const payload = await updateDeveloperOAuthRedirectUris(
        await user.getIdToken(),
        redirectUris,
      );
      setOAuthClient(payload);
      setOAuthRedirectUris(payload.redirect_uris.join("\n"));
      setAccessError(null);
      toast.success("OAuth redirect URIs saved");
    } catch (error) {
      const message = formatDeveloperAccessError(
        error,
        runtime,
        "Could not save redirect URIs.",
      );
      setAccessError(message);
      toast.error(message);
    } finally {
      setOAuthSaving(false);
    }
  }

  async function handleSaveProfile() {
    if (!user || !userId) {
      toast.error("Sign in before updating your app profile");
      return;
    }

    setProfileSaving(true);
    try {
      const idToken = await user.getIdToken();
      const payload = await updateDeveloperAccessProfile(
        idToken,
        profileDraft,
        {
          userId,
        },
      );
      setAccess(payload);
      setAccessError(null);
      toast.success("Developer app profile updated");
    } catch (error) {
      const message = formatDeveloperAccessError(
        error,
        runtime,
        "Could not save the developer app profile.",
      );
      setAccessError(message);
      toast.error(message);
    } finally {
      setProfileSaving(false);
    }
  }

  async function handleSignOut() {
    try {
      await signOut({ redirectTo: ROUTES.DEVELOPERS });
      setAccess(null);
      setRevealedToken(null);
      setOAuthClient(null);
      setRevealedClientSecret(null);
    } catch (error) {
      console.error("[developers] sign out failed", error);
      toast.error("Could not sign out");
    }
  }

  function updateProfileDraft(field: keyof ProfileDraft, value: string) {
    setProfileDraft((current) => ({
      ...current,
      [field]: value,
    }));
  }

  function handleMobileSectionChange(sectionId: string, open: boolean) {
    setMobileOpenSections((current) =>
      open
        ? addOpenSection(current, sectionId)
        : removeOpenSection(current, sectionId),
    );
  }

  return (
    <TooltipProvider>
      <AppPageShell
        width="agent"
        data-profile-type-scale="page"
        className="relative isolate"
        nativeTest={{
          routeId: "/developers",
          marker: "native-route-developers",
          authState: user ? "authenticated" : "public",
          dataState: "loaded",
        }}
      >
        <AppPageHeaderRegion>
          <KnowledgeSectionHeader
            title="hussh Consent MCP"
            description="A five-tool, consent-first connection for agents and product experiences."
            icon={Cable}
            tone="green"
          />
        </AppPageHeaderRegion>

        <AppPageContentRegion className="mt-4 min-w-0 space-y-4">
          <div className="min-w-0 max-w-full space-y-6">
            <section
              id="start"
              className="min-w-0 max-w-full scroll-mt-24 py-5"
            >
              <div className="space-y-1">
                <h2 className="text-one-heading font-semibold text-foreground">
                  Connect in three steps
                </h2>
                <p className="max-w-3xl text-one-body text-muted-foreground">
                  Add the endpoint, keep the credential in your host’s secret
                  store, then let each person approve the scope they choose.
                </p>
              </div>
              <div className="mt-5 min-w-0 max-w-full space-y-4">
                <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 lg:grid-cols-2">
                  <SnippetCard
                    title="1. Add the endpoint"
                    description="Paste this into a host that supports Streamable HTTP MCP."
                    code={mcpSnippets.remote}
                    copyLabel="Remote MCP config"
                  />
                  <SurfaceInset className="min-w-0 max-w-full space-y-3">
                    <p className="text-one-heading font-semibold text-foreground">
                      One connection. One lifecycle.
                    </p>
                    <p className="text-one-body text-muted-foreground">
                      The endpoint always publishes the same five public tools.
                      A login identifies your app; it never substitutes for
                      consent.
                    </p>
                    <RuntimeValueRow
                      label="MCP"
                      value={PUBLIC_MCP_ENVIRONMENT.remoteUrlTemplate}
                      copyLabel="Remote MCP URL"
                      isMobile={isMobile}
                    />
                    <dl className="grid min-w-0 gap-3 border-t border-[color:var(--app-separator)]/80 pt-3">
                      <div className="min-w-0 space-y-1">
                        <dt className="text-one-caption font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                          2. Authenticate
                        </dt>
                        <dd className="text-one-body text-foreground">
                          Choose a self-serve developer token or OAuth
                          authorization code with S256 PKCE and rotating refresh
                          tokens. Both use Authorization: Bearer and scope{" "}
                          <code className="font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)]">{PUBLIC_MCP_AUTHENTICATION.scope}</code>.
                        </dd>
                      </div>
                      <div className="min-w-0 space-y-1">
                        <dt className="text-one-caption font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                          3. Request consent
                        </dt>
                        <dd className="text-one-body text-foreground">
                          Discover available scopes, request one, then poll only
                          at the returned interval.
                        </dd>
                      </div>
                    </dl>
                  </SurfaceInset>
                </div>
                <Accordion
                  type="single"
                  collapsible
                  className="border-0"
                >
                  <AccordionItem value="advanced-start" className="border-b-0">
                    <AccordionTrigger className="py-4 text-one-label font-semibold hover:no-underline">
                      Advanced: REST API and npm bridge
                    </AccordionTrigger>
                    <AccordionContent>
                      <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 pb-4 lg:grid-cols-2">
                        <SnippetCard
                          title="REST base"
                          description="Use direct HTTP only when you need manual control over discovery, consent requests, and polling."
                          code={restSnippets.base}
                          copyLabel="REST base snippet"
                        />
                        <SnippetCard
                          title="npm bridge config"
                          description="Use the npm launcher only for hosts that still require a local stdio MCP process."
                          code={mcpSnippets.npm}
                          copyLabel="npm MCP config"
                        />
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
              </div>
            </section>

            <section
              aria-labelledby="developer-reference-heading"
              className="min-w-0 max-w-full border-0"
            >
              <header className="space-y-1 px-1 py-4 sm:px-2">
                <h2
                  id="developer-reference-heading"
                  className="text-one-heading font-semibold text-foreground"
                >
                  Reference
                </h2>
                <p className="text-one-body text-muted-foreground">
                  MCP, scopes, API, access, and troubleshooting.
                </p>
              </header>
              <div className="min-w-0 max-w-full">
                <DeveloperSectionShell
                  sectionId="mcp"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="MCP"
                      title="Remote MCP first"
                      description="Use the npm bridge only when a host requires stdio."
                      icon={Cable}
                      accent="consent"
                    />
                  }
                >
                  <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
                    <div className="min-w-0 space-y-4">
                      {mcpSnippets.primaryExamples.map((example) => (
                        <SnippetCard
                          key={example.id}
                          title={example.title}
                          description={example.whenToUse}
                          note={example.secretNote}
                          code={example.code}
                          copyLabel={example.copyLabel}
                        />
                      ))}
                    </div>
                    <SurfaceCard className="min-w-0">
                      <SurfaceCardHeader>
                        <SurfaceCardTitle>Public MCP tools</SurfaceCardTitle>
                        <SurfaceCardDescription>
                          Five clear tools cover the complete consent lifecycle.
                          The names and schemas are identical for remote hosts,
                          the npm bridge, and MuleSoft.
                        </SurfaceCardDescription>
                      </SurfaceCardHeader>
                      <SurfaceCardContent className="space-y-4">
                        <div className="flex flex-wrap gap-2">
                          <MorphyButton
                            asChild
                            variant="none"
                            effect="glass"
                            size="sm"
                          >
                            <Link
                              href={MCP_PUBLIC_LINKS.npmPackageUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              npm package
                            </Link>
                          </MorphyButton>
                          <MorphyButton
                            asChild
                            variant="none"
                            effect="glass"
                            size="sm"
                          >
                            <Link
                              href={MCP_PUBLIC_LINKS.apiReferenceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              API reference
                            </Link>
                          </MorphyButton>
                          <MorphyButton
                            asChild
                            variant="none"
                            effect="glass"
                            size="sm"
                          >
                            <Link
                              href={MCP_PUBLIC_LINKS.technicalCompanionUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              Technical companion
                            </Link>
                          </MorphyButton>
                        </div>
                        <PublicToolCatalog />
                        <SurfaceInset className="min-w-0 space-y-2">
                          <p className="text-one-heading font-semibold text-foreground">
                            MuleSoft and Agentforce
                          </p>
                          <p className="text-one-body text-muted-foreground">
                            Publish the Exchange projection in MuleSoft, then
                            keep the Hussh credential in MuleSoft’s upstream
                            connection. Salesforce authenticates to MuleSoft;
                            MuleSoft authenticates to Hussh.
                          </p>
                        </SurfaceInset>
                      </SurfaceCardContent>
                    </SurfaceCard>
                  </div>
                  <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
                    {mcpSnippets.hostExamples.map((example) => (
                      <SnippetCard
                        key={example.id}
                        title={example.title}
                        description={example.whenToUse}
                        note={example.secretNote}
                        code={example.code}
                        copyLabel={example.copyLabel}
                      />
                    ))}
                  </div>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="access"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="Access"
                      title="Developer access"
                      description="Sign in only to create a token or edit your app identity."
                      icon={KeyRound}
                      accent="emerald"
                    />
                  }
                >
                  {!user ? (
                    <SignedOutAccessCard
                      authLoading={loading}
                      onGoogle={() => handleProviderSignIn("google")}
                      onApple={() => handleProviderSignIn("apple")}
                    />
                  ) : (
                    <AccessWorkspace
                      access={access}
                      accessLoading={accessLoading}
                      accessError={accessError}
                      authLoading={loading}
                      runtime={runtime}
                      signedInEmail={user.email}
                      signedInDisplayName={user.displayName}
                      profileDraft={profileDraft}
                      profileSaving={profileSaving}
                      revealedToken={revealedToken}
                      oauthClient={oauthClient}
                      revealedClientSecret={revealedClientSecret}
                      oauthRedirectUris={oauthRedirectUris}
                      oauthSaving={oauthSaving}
                      isMobile={isMobile}
                      onEnable={handleEnableAccess}
                      onProfileDraftChange={updateProfileDraft}
                      onRotateKey={handleRotateKey}
                      onCreateOrRotateOAuthClient={
                        handleCreateOrRotateOAuthClient
                      }
                      onOAuthRedirectUrisChange={setOAuthRedirectUris}
                      onSaveOAuthRedirectUris={handleSaveOAuthRedirectUris}
                      onSaveProfile={handleSaveProfile}
                      onSignOut={handleSignOut}
                    />
                  )}

                  <SurfaceCard className="min-w-0">
                    <SurfaceCardHeader>
                      <SurfaceCardTitle>
                        Copy-ready setup values
                      </SurfaceCardTitle>
                      <SurfaceCardDescription>
                        These values track the environment this page is running
                        in.
                      </SurfaceCardDescription>
                    </SurfaceCardHeader>
                    <SurfaceCardContent className="space-y-3">
                      <RuntimeValueRow
                        label="MCP URL"
                        value={workspaceSnippets.remoteUrl}
                        copyLabel="Remote MCP URL"
                        isMobile={isMobile}
                      />
                      <RuntimeValueRow
                        label="Env"
                        value={workspaceSnippets.envVar}
                        copyLabel="Developer env var"
                        isMobile={isMobile}
                      />
                      <RuntimeValueRow
                        label="Auth header"
                        value={workspaceSnippets.authHeader}
                        copyLabel="Authorization header"
                        isMobile={isMobile}
                      />
                    </SurfaceCardContent>
                  </SurfaceCard>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="overview"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="Overview"
                      title="Authentication is not consent"
                      description="A token identifies the app. The person approves each scope."
                      icon={ShieldCheck}
                      accent="emerald"
                    />
                  }
                >
                  <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
                    <SurfaceCard className="min-w-0">
                      <SurfaceCardHeader>
                        <SurfaceCardTitle>What the user sees</SurfaceCardTitle>
                      </SurfaceCardHeader>
                      <SurfaceCardContent className="space-y-3 text-one-body text-muted-foreground">
                        <p>
                          Consent prompts show your app display name, support
                          link, and policy link so the user understands who is
                          asking and why.
                        </p>
                        <p>
                          Access is always per scope. Signing in, enabling
                          developer access, or running your agent does not
                          bypass consent.
                        </p>
                      </SurfaceCardContent>
                    </SurfaceCard>
                    <SurfaceCard className="min-w-0">
                      <SurfaceCardHeader>
                        <SurfaceCardTitle>
                          What the developer gets
                        </SurfaceCardTitle>
                      </SurfaceCardHeader>
                      <SurfaceCardContent className="space-y-3 text-one-body text-muted-foreground">
                        <p>
                          One self-serve app per Hussh account, one active
                          token, and the same contract surfaced through remote
                          MCP, the API, and the npm bridge.
                        </p>
                        <p>
                          The information path is the same everywhere: discover scopes,
                          request consent, poll status, then read approved
                          scoped information.
                        </p>
                      </SurfaceCardContent>
                    </SurfaceCard>
                  </div>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="dynamic-scopes"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="Dynamic Scopes"
                      title="Discover scopes first"
                      description="Available scopes come from the person’s indexed information."
                      icon={ScanSearch}
                      accent="violet"
                      actions={
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <MorphyButton
                              variant="none"
                              effect="glass"
                              size="sm"
                            >
                              Why dynamic?
                            </MorphyButton>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-xs text-one-body">
                            Dynamic scopes let the backend publish only the
                            domains and paths the user actually has, rather than
                            pretending every user has the same information graph.
                          </TooltipContent>
                        </Tooltip>
                      }
                    />
                  }
                >
                  <SurfaceCard className="min-w-0">
                    <SurfaceCardContent className="space-y-5 pt-6">
                      <CodeList values={PUBLIC_SCOPE_PATTERNS} />
                      {liveDocsLoading ? (
                        <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
                          <Skeleton className="h-28 rounded-3xl" />
                          <Skeleton className="h-28 rounded-3xl" />
                        </div>
                      ) : liveDocs?.scopes?.length ? (
                        <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
                          {liveDocs.scopes.map((scope) => (
                            <SurfaceInset
                              key={scope.name}
                              className="min-w-0 space-y-2"
                            >
                              <p className="text-one-label font-semibold text-foreground">
                                {scope.name}
                              </p>
                              <p className="text-one-body text-muted-foreground">
                                {scope.description}
                              </p>
                            </SurfaceInset>
                          ))}
                        </div>
                      ) : null}
                      <Accordion
                        type="single"
                        collapsible
                        className="rounded-2xl border border-border/65 px-4"
                      >
                        <AccordionItem
                          value="payload-examples"
                          className="border-b-0"
                        >
                          <AccordionTrigger className="py-4 text-one-label font-semibold hover:no-underline">
                            Response examples
                          </AccordionTrigger>
                          <AccordionContent>
                            <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 pb-4 xl:grid-cols-2">
                              {DEVELOPER_SAMPLE_PAYLOADS.map((sample) => (
                                <SnippetCard
                                  key={sample.title}
                                  title={sample.title}
                                  description={sample.description}
                                  code={sample.code}
                                  copyLabel={sample.title}
                                />
                              ))}
                            </div>
                          </AccordionContent>
                        </AccordionItem>
                      </Accordion>
                    </SurfaceCardContent>
                  </SurfaceCard>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="consent-flow"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="Consent Flow"
                      title="Discover, request, approve, read"
                      description="Every read follows a person-approved scope."
                      icon={Workflow}
                      accent="amber"
                    />
                  }
                >
                  <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {CONSENT_FLOW_STEPS.map((step, index) => (
                      <SurfaceCard key={step.title} className="min-w-0">
                        <SurfaceCardContent className="space-y-3 pt-6">
                          <span className="text-one-caption font-semibold text-muted-foreground">
                            {String(index + 1).padStart(2, "0")}
                          </span>
                          <h3 className="text-one-heading font-semibold text-foreground">
                            {step.title}
                          </h3>
                          <p className="text-one-body text-muted-foreground">
                            {step.detail}
                          </p>
                        </SurfaceCardContent>
                      </SurfaceCard>
                    ))}
                  </div>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="modes"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="Advanced"
                      title="REST and npm fallbacks"
                      description="Use these only when Remote MCP does not fit the host."
                      icon={Cable}
                      accent="sky"
                    />
                  }
                >
                  <SettingsGroup
                    eyebrow="Transport options"
                    title="Remote MCP first"
                    description="The transport changes; the consent contract does not."
                  >
                    {integrationModes.map((mode) => (
                      <SettingsRow
                        key={mode.id}
                        title={mode.title}
                        description={mode.summary}
                        trailing={
                          integrationTab === mode.id ? (
                            <span className="text-one-action font-semibold text-foreground">
                              Selected
                            </span>
                          ) : undefined
                        }
                        stackTrailingOnMobile
                        onClick={() => setIntegrationTab(mode.id)}
                      />
                    ))}
                  </SettingsGroup>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="api"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="REST API"
                      title="REST reference"
                      description="Versioned endpoints for discovery, consent, status, and scoped reads."
                      icon={Globe}
                      accent="sky"
                    />
                  }
                >
                  <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
                    <SurfaceCard className="min-w-0">
                      <SurfaceCardContent className="space-y-3 pt-6">
                        <SettingsGroup
                          eyebrow="Endpoint map"
                          title="Small on purpose"
                          description="The public contract stays narrow."
                        >
                          {REST_ENDPOINTS.map((endpoint) => (
                            <SettingsRow
                              key={endpoint.path}
                              leading={
                                <span className="font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] font-semibold text-muted-foreground">
                                  {endpoint.method}
                                </span>
                              }
                              title={
                                <code className="font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] break-all">
                                  {endpoint.path}
                                </code>
                              }
                              description={
                                <div className="space-y-1">
                                  <p>{endpoint.purpose}</p>
                                  <p className="text-one-caption uppercase tracking-[0.14em] text-muted-foreground/80">
                                    {endpoint.auth}
                                  </p>
                                </div>
                              }
                            />
                          ))}
                        </SettingsGroup>
                      </SurfaceCardContent>
                    </SurfaceCard>
                    <div className="min-w-0 space-y-4">
                      <SnippetCard
                        title="Discover user scopes"
                        description="Always start by inspecting the actual scope strings available for the target user."
                        code={restSnippets.discover}
                        copyLabel="Discover scopes curl"
                      />
                      <SnippetCard
                        title="Request consent"
                        description="Send a single scope request and let the person approve it in hussh."
                        code={restSnippets.requestConsent}
                        copyLabel="Request consent curl"
                      />
                      <SnippetCard
                        title="Poll consent status"
                        description="Check whether the user has approved, denied, or revoked the request."
                        code={restSnippets.checkStatus}
                        copyLabel="Consent status curl"
                      />
                    </div>
                  </div>
                </DeveloperSectionShell>

                <DeveloperSectionShell
                  sectionId="faq"
                  mobileOpenSections={mobileOpenSections}
                  onMobileSectionChange={handleMobileSectionChange}
                  header={
                    <SectionHeader
                      eyebrow="Troubleshooting"
                      title="Common questions"
                      description="Answers from the current runtime contract."
                      icon={LifeBuoy}
                      accent="default"
                    />
                  }
                >
                  <SurfaceCard className="min-w-0">
                    <SurfaceCardContent className="pt-6">
                      <Accordion type="single" collapsible className="w-full">
                        {FAQ_ITEMS.map((item) => (
                          <AccordionItem
                            key={item.question}
                            value={item.question}
                          >
                            <AccordionTrigger>{item.question}</AccordionTrigger>
                            <AccordionContent className="text-one-body text-muted-foreground">
                              {item.answer}
                            </AccordionContent>
                          </AccordionItem>
                        ))}
                      </Accordion>
                    </SurfaceCardContent>
                  </SurfaceCard>
                  <SurfaceInset className="min-w-0 space-y-3">
                    <p className="text-one-heading font-semibold text-foreground">
                      Quick checks
                    </p>
                    <p className="text-one-body text-muted-foreground">
                      If remote MCP fails, confirm the developer token is
                      active, the environment URL matches the page you are
                      using, and the user has a populated indexed PKM.
                    </p>
                    <p className="text-one-body text-muted-foreground">
                      If a scope request fails, discover the user’s scopes again
                      instead of retrying a hardcoded domain string.
                    </p>
                  </SurfaceInset>
                </DeveloperSectionShell>
              </div>
            </section>
          </div>
        </AppPageContentRegion>
      </AppPageShell>
    </TooltipProvider>
  );
}
