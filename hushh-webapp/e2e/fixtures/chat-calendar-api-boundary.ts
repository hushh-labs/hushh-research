export * from "./mail-workspace-boundaries";

/** Answers the invitation card's own route as the server does. Nothing leaves the page. */
export class ApiService {
  static async apiFetch(_path: string, init: RequestInit) {
    const { items } = JSON.parse(String(init.body)) as { items: { ref: string; response: string; scope: string; attempt: number }[] };
    return Response.json({
      results: items.map((item) => ({
        ref: item.ref, scope: item.scope, response: item.response, status: item.response, attempt: item.attempt,
        ...(item.response === "needsAction" ? { undoes: "accepted" } : { undo_until: Math.floor(Date.now() / 1000) + 600 }),
      })),
    });
  }
}
