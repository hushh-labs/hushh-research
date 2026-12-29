// Isolated browser-test boundaries. Never imported by an application route.
import React, { useSyncExternalStore, type ReactNode } from "react";
import { ShieldCheck } from "lucide-react";
import type { FeedActionable } from "../../lib/feed/use-feed-actionables";
import { documentRequestTaskTitle } from "../../lib/consent/document-request-setup";

// Session is supplied by useAuth below; no Firebase SDK or auth iframe runs.
export const app = {};
export const auth = { currentUser: null };
export function getRecaptchaVerifier(): never {
  throw new Error("Phone authentication is outside the To-do fixture");
}

let state = {
  unlocked: true,
  error: false,
  failSave: typeof window !== "undefined" && new URLSearchParams(window.location.search).has("failSave"),
  hideAgent: false,
  preview: false,
  providerTasks: false,
  revision: 0,
  message: "",
  href: "",
};
const listeners = new Set<() => void>();
export function change(update: Partial<typeof state>) {
  state = { ...state, ...update, revision: state.revision + 1 };
  listeners.forEach((listener) => listener());
}
export function useFixture() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
export function useAuth() {
  return {
    user: { uid: "fixture-owner", getIdToken: async () => "fixture-only" },
    userId: "fixture-owner",
  };
}
export function useVault() {
  const { unlocked } = useFixture();
  return {
    isVaultUnlocked: unlocked,
    vaultKey: unlocked ? "fixture-only" : null,
    vaultOwnerToken: unlocked ? "fixture-only" : null,
  };
}
export const items = [
  {
    id: "connection:fixture-request",
    title: "Fixture connection request",
    todo: {
      source: "connections",
      title: "Review Alex's connection request",
      href: "/one/consent?requestId=fixture-request",
    },
    actions: [
      {
        key: "approve",
        run() {
          throw new Error("A To-do must never execute its source action");
        },
      },
    ],
  },
] as FeedActionable[];
const previewItems: FeedActionable[] = [items[0], {
  ...items[0],
  id: "connection:fixture-follow-up",
  todo: { source: "connections", title: "Review the team's follow-up request", href: "/one/consent?requestId=fixture-follow-up" },
}];
export function useAgentDeploymentFollow() { return { state: "active", health: "healthy", update: {} }; }
export function hasRecentAwakeVerdict() { return true; }
export function useProactiveAgentWake() { return { livePresence: "awake" }; }

const approvals: FeedActionable[] = ["Calendar", "Contacts"].map((source, index) => ({
  id: source,
  title: `Share ${source}`,
  description: "Review this access request.",
  icon: ShieldCheck,
  iconTone: "accent",
  sortAt: index,
  actions: ["Deny", "Allow"].map(label => ({
    key: label, label, tone: label === "Allow" ? "success" : "danger",
    run() { throw new Error("Expanding an approval must not make a decision"); },
  })),
}));

export function useFeedActionables({ enabled }: { enabled: boolean }) {
  const value = useFixture();
  const params = new URLSearchParams(window.location.search);
  const visual = params.has("profile");
  if (enabled && visual && params.has("approvals")) return { actionables: approvals, loading: false };
  return {
    actionables: enabled && !value.hideAgent && !visual ? [...(value.preview ? previewItems : items), ...(value.providerTasks ? [{
      id: "consent:fixture-document:setup:drive", todo: { source: "drive" as const,
        title: documentRequestTaskTitle("drive", "Saru"), href: "/one/profile?profile_panel=connectors" },
    }] : [])] : [],
    loading: false,
    progressLoading: false,
    progressError: null,
    error: value.error ? "synthetic private provider error" : null,
    retry: async () => change({ error: false }),
  };
}
export function useFeedBriefing() {
  return {
    pendingKyc: null,
    kycLoading: false,
    kycError: false,
    retryKyc: async () => {},
  };
}
export function useCalendarConnectionStatus() {
  const { providerTasks } = useFixture();
  return { connected: providerTasks, loaded: true, loading: false, error: null, refresh: () => {} };
}
// This persistence/lifecycle fixture has no linked Gmail account.
export function useGmailConnectorStatus() {
  const { providerTasks } = useFixture();
  return { status: { connected: providerTasks }, loadingStatus: false, statusError: null };
}
export function getCachedGmailReceipts() {
  return null;
}
export function cachedGmailReceiptDisplayItems() {
  return [];
}
// This isolated fixture never contains Gmail receipts, so clearing is a no-op.
export function clearCachedGmailReceipts() {}
// Only the synthetic Feed task participates in this lifecycle fixture.
export async function readTodoCapabilities() {
  return state.providerTasks ? [{ coverage: { capability: "gmail", count: 1, status: "incomplete" }, evidence: [{
    capability: "gmail", key: "mail:fixture-metadata", summary: "Meeting details",
    pendingTitle: "Reply to Saru: Meeting details", href: "/one/gmail",
  }] }] : [];
}
export async function todoSuggestionsAvailable() {
  return false;
}
export async function suggestTodoTasks() {
  throw new Error("This lifecycle fixture must never request model suggestions");
}
export function useCalendarUpcomingEvents() {
  const { providerTasks } = useFixture();
  return { events: providerTasks ? [{ id: "fixture-event", title: "Planning meeting",
    start: { dateTime: "2099-01-01T23:30:00Z" }, end: { dateTime: "2099-01-02T00:00:00Z" } }] : [],
    loaded: true, loading: false, error: null, refresh: () => {} };
}
let domain: Record<string, unknown> = { _private: { tasks: [] } };
if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("profile")) {
  const now = "2026-11-19T12:00:00Z";
  domain = { _private: { tasks: [
    { id: "demo-request", title: "Review Ankit\u2019s document request", sourceAgent: "consent", date: "2026-11-19", time: null, notes: "Ankit has requested access to a document." },
    { id: "demo-meeting", title: "Demo with Ankit", sourceAgent: "calendar", date: "2026-11-20", time: "15:00", notes: "Show Ankit the onboarding flow and document access.\n\nFrom your conversation\n\u201cFor Friday\u2019s demo, could you show the onboarding flow and how document access works?\u201d\n\nAnkit \u00b7 Gmail" },
    { id: "demo-project", title: "Project update from Divya", sourceAgent: "messages", date: null, time: null, notes: "Waiting for Divya. There is nothing you need to do right now." },
    { id: "demo-groceries", title: "Pick up groceries", sourceAgent: null, date: null, time: null, notes: null },
  ].map(task => ({ ...task, type: task.sourceAgent ? "automatic" : "manual", status: "pending", sourceId: task.id, link: null, createdAt: now, updatedAt: now, completedAt: null, deletedAt: null })) } };
}
export const PersonalKnowledgeModelService = {
  loadDomainData: async () => domain,
};
export class PkmWriteReviewConflict extends Error {}
export const PkmWriteCoordinator = {
  async saveMergedDomain(options: {
    build: (
      context: unknown,
    ) => Promise<{ domainData: Record<string, unknown> }>;
  }) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (state.failSave)
      return { success: false, saveState: "failed", fullBlob: {} };
    const plan = await options.build({ currentDomainData: domain });
    domain = plan.domainData;
    // The switch updates optimistically. Escape is ignored until the write settles.
    const body = document.body;
    body.dataset.todoSaves = String(Number(body.dataset.todoSaves ?? "0") + 1);
    return { success: true, saveState: "saved", fullBlob: {} };
  },
};
export const morphyToast = {
  error: (message: string) => change({ message }),
  promise: (
    operation: Promise<unknown>,
    copy: { success: string; error: string },
  ) => {
    void operation.then(
      () => change({ message: copy.success }),
      () => change({ message: copy.error }),
    );
  },
};
export function AppPageShell({ children, ...props }: { children: ReactNode; [key: string]: unknown }) {
  return <main {...props} className="app-page-shell p-4">{children}</main>;
}
export function AppPageHeaderRegion({ children }: { children: ReactNode }) {
  return <header>{children}</header>;
}
export function AppPageContentRegion({ children }: { children: ReactNode }) {
  return <section>{children}</section>;
}
export default function Link({
  href,
  children,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        event.preventDefault();
        history.pushState({}, "", href!);
        change({ href: href! });
      }}
    >
      {children}
    </a>
  );
}

// Full parent layout uses the real Sheet/Tabs/To-do renderers; unrelated sources stay isolated.
export function useSearchParams() { return new URLSearchParams(window.location.search); }
export function useOneDisplayName() { return "One"; }
export function usePathname() { return "/one"; }
export function useRouter() { return { push: (href: string) => change({ href }), replace: (href: string) => change({ href }), refresh: () => {}, prefetch: async () => {} }; }
export function useStaleResource() { return { data: { items: [], has_more: false }, loading: false, error: null, refresh: async () => {} }; }
export function useFeedLiveRefresh() {}
export function LiveMirrorPreview() { return null; }
export function NativeFeaturePage({ children }: { children: ReactNode }) { return <>{children}</>; }

// Firebase/provider calls stay synthetic even through native workspace imports.
export const AuthService = { getCurrentUser: () => ({ uid: "fixture-owner" }), getIdToken: async () => "fixture-only" };
export const prepareRecaptchaVerifier = () => { throw new Error("Authentication mutations are outside this fixture"); };
export const resetRecaptcha = () => {};

export const OPENAI_RUNTIME_CREDENTIAL_REF = "fixture-only";
export const GEMINI_RUNTIME_CREDENTIAL_REF = "fixture-only";
export const GEMINI_RUNTIME_TRANSPORT_REF = "fixture-only";
export const GEMINI_VERTEX_LOCATION_REF = "fixture-only";
export const GEMINI_VERTEX_PROJECT_REF = "fixture-only";
export const RUNTIME_CREDENTIAL_MODE_REF = "fixture-only";

export const FeedService = { list: async () => ({ items: [], has_more: false }) };
