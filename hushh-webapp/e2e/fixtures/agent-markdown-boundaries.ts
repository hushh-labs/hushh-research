/**
 * The one Next.js boundary the chat answer renderer reaches: in-app links
 * route through `useRouter().push`. The fixture records the push instead of
 * navigating, so a spec can prove a same-origin link stayed in the app.
 */
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

export { isMarketInsightsEmptyError, MarketNewsSnapshotChangedError } from "@/lib/services/market-errors";
export { PUPPY_INFERENCE_DEADLINE_MS, PUPPY_TURN_DEADLINE_MS } from "@/lib/services/puppy-pod-stream";

const user = { uid: "fixture-puppy-owner" };
publishValidatedAuthSessionPrincipal({ firebaseUid: user.uid, ownerId: user.uid, accountGeneration: 0 });
export const app = {};
export const auth = { currentUser: user };
export const prepareRecaptchaVerifier = async () => {
  throw new Error("Phone verification is disabled in this fixture");
};
export const resetRecaptcha = () => undefined;
export function useAuth() { return { user, userId: user.uid }; }
export const AuthService = { getCurrentUser: () => user };
export const ApiService = {
  getPersonalAgentStatus: async () => ({
    hostingMode: "byoc", hushhId: "fixture-puppy-pod", deploymentTarget: "user_gcp",
  }),
};

export function useRouter() {
  return {
    push(href: string) {
      document.body.dataset.routerPush = href;
    },
  };
}

export function AgentStructuredExperienceView() {
  throw new Error("Structured experiences are outside the chat typography/activity fixture.");
}

export function AgentTurnSurface() {
  throw new Error("Structured turn rendering is outside the chat typography fixture.");
}

// Synthetic device/transport boundaries; the Puppy surface and transcript are real.
export function usePathname() { return "/"; }
export function useSearchParams() { return new URLSearchParams(); }
function readFixturePuppyLink() {
  return { state: document.body.dataset.puppyConnected === "true" ? "live" : "unlinked", device: null, activeCount: 0, checkedAt: 0 };
}
export function usePuppyLink() { return readFixturePuppyLink(); }
export async function refreshPuppyLink() { return readFixturePuppyLink(); }
export function puppyConnectCommand() { return "fixture-puppy-connect"; }
export async function fetchPuppyStatus() {
  return { connected: document.body.dataset.puppyConnected === "true", reason: "not_configured" };
}
export const PUPPY_ONE_INSTALL_URL = "https://github.com/hushh-labs/hussh-one-hermes";
export async function fetchPuppyChatStream(): Promise<Response> {
  const event = { author: "one", partial: true, content: { parts: [{ text: PUPPY_TYPOGRAPHY_ANSWER }] } };
  return new Response(`data: ${JSON.stringify(event)}\n\nevent: done\ndata: {}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}
export function PuppyModelPicker() { return null; }
export function PuppyMachineSheet() { return null; }
export function PrivatePuppyInferencePanel() {
  throw new Error("Remote pod inference is outside the localhost chat typography fixture.");
}
export const PUPPY_TYPOGRAPHY_ANSWER = "Your local answer.\n\nA second paragraph with **emphasis**.\n\n- First item\n- Second item";
