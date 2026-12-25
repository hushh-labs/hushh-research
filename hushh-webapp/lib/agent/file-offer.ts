/**
 * The server's signal that the person asked for a file.
 *
 * Only One can tell that in any language, so the app never reads the request
 * for English words such as "export" or "PDF".
 */
export const FILE_OFFER_TOOL_NAME = "offer_file_download" as const;

export function isFileOffer(content: unknown): boolean {
  let result = content;
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      return false;
    }
  }
  return Boolean(result) && typeof result === "object" &&
    (result as Record<string, unknown>).status === "shown";
}
