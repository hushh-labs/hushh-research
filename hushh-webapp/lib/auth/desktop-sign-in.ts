/** The browser side of signing in to the One desktop app. No token travels in an address. */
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

/** What the app asks the browser to do for a person who is already signed in to it. */
export type DesktopTaskRequest = DesktopSignInRequest & { account: string } & (
  | { task: "phone" }
  | { task: "documents"; requestId: string }
);

export function readDesktopTaskRequest(params: {
  get(name: string): string | null;
}): DesktopTaskRequest | null {
  const request = readDesktopSignInRequest(params);
  const account = params.get("account") ?? "";
  const requestId = params.get("request") ?? "";
  if (!request || !/^[\w-]{43}\.[\w-]{43}$/.test(account)) return null;
  if (params.get("task") === "phone") return { ...request, account, task: "phone" };
  if (params.get("task") !== "documents" || !/^[0-9a-f-]{36}$/.test(requestId)) return null;
  return { ...request, account, task: "documents", requestId };
}

/** The app sends a salted hash of its account, so the address doesn't say whose it is. */
export async function isDesktopAccount(account: string, userId: string): Promise<boolean> {
  const [salt, expected] = account.split(".");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${userId}`));
  const text = btoa(String.fromCharCode(...new Uint8Array(hash)));
  return text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") === expected;
}

/** Present when the app asks for Google access instead of a sign-in. */
export function readDesktopGoogleRequest(params: { get(name: string): string | null }) {
  const clientId = params.get("client") ?? "";
  const scopes = (params.get("scopes") ?? "").split(" ").filter(Boolean);
  if (!/^[0-9]{4,32}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/.test(clientId) || !scopes.length) return null;
  return { clientId, scopes };
}
