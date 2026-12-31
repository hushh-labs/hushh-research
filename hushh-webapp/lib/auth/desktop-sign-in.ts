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

/** Present when the app asks for Google access instead of a sign-in. */
export function readDesktopGoogleRequest(params: { get(name: string): string | null }) {
  const clientId = params.get("client") ?? "";
  const scopes = (params.get("scopes") ?? "").split(" ").filter(Boolean);
  if (!/^[0-9]{4,32}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/.test(clientId) || !scopes.length) return null;
  return { clientId, scopes };
}
