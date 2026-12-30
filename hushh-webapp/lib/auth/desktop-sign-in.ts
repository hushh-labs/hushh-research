/** The browser side of signing in to the One desktop app. No token travels in an address. */
import { DESKTOP_SIGN_IN_PATH } from "@/lib/navigation/routes";

const PROVIDERS = ["google", "apple", "microsoft"] as const;
export type DesktopSignInProvider = (typeof PROVIDERS)[number];

export type DesktopSignInRequest = { challenge: string; state: string; port: number };

export function readDesktopSignInRequest(params: {
  get(name: string): string | null;
}): DesktopSignInRequest | null {
  const challenge = params.get("challenge") ?? "";
  const state = params.get("state") ?? "";
  const port = params.get("port") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{16,256}$/.test(state)) return null;
  if (!/^[1-9]\d{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) return null;
  return { challenge, state, port: Number(port) };
}

/** The host is fixed: a code can only go to this computer. */
export function desktopCallbackUrl(request: DesktopSignInRequest, code: string): string {
  return `http://127.0.0.1:${request.port}/done?${new URLSearchParams({ code, state: request.state })}`;
}

/** The provider already chosen in the desktop app, when sign-in will return to its approval. */
export function desktopProviderFromRedirect(redirectPath: string): DesktopSignInProvider | null {
  const [path, query] = redirectPath.split("?", 2);
  if (path !== DESKTOP_SIGN_IN_PATH) return null;
  const requested = new URLSearchParams(query).get("provider");
  return PROVIDERS.find((provider) => provider === requested) ?? null;
}
