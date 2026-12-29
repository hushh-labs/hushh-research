import type { InsightEvent } from "./calendar-insights-model";

/**
 * The notes and recording Google attached to a meeting. They arrive with the Calendar read the
 * owner already allowed, so no Drive permission is needed to list them: Google still decides who
 * may open each one when it is clicked.
 */
export type MeetingLink = { kind: "notes" | "recording"; title: string; open: string; download: string | null };

const HOSTS = new Set(["docs.google.com", "drive.google.com"]);

function googleFile(value: string | null | undefined): URL | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && HOSTS.has(url.hostname) && !url.port && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function downloadUrl(url: URL): URL | null {
  const document = url.hostname === "docs.google.com" ? url.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([\w-]+)(?:\/(?:edit|view|preview))?\/?$/) : null;
  if (document) {
    const [, type, id] = document;
    return new URL(type === "presentation" ? `https://docs.google.com/presentation/d/${id}/export/pdf`
      : `https://docs.google.com/${type}/d/${id}/export?format=${type === "document" ? "pdf" : "xlsx"}`);
  }
  const file = url.pathname.match(/^\/file\/d\/([\w-]+)(?:\/(?:view|preview))?\/?$/)?.[1]
    ?? (url.pathname === "/open" && url.searchParams.getAll("id").length === 1 ? url.searchParams.get("id") : null);
  return url.hostname === "drive.google.com" && file && /^[\w-]+$/.test(file)
    ? new URL(`https://drive.google.com/uc?export=download&id=${file}`) : null;
}

/** Opens in the Google account that has the meeting, not whichever one the browser used last. */
function asAccount(url: URL, accountEmail?: string | null): string {
  if (accountEmail) url.searchParams.set("authuser", accountEmail);
  return url.toString();
}

export function meetingLinks(event: Pick<InsightEvent, "attachments">, accountEmail?: string | null): MeetingLink[] {
  const seen = new Set<string>();
  return (event.attachments ?? []).flatMap(attachment => {
    if (attachment.kind !== "notes" && attachment.kind !== "recording") return [];
    const url = googleFile(attachment.file_url);
    if (!url || seen.has(url.toString())) return [];
    seen.add(url.toString());
    const download = downloadUrl(url);
    // A generic Docs /open?id= link is not a document route and redirects to a 404.
    if (!download) return [];
    return [{
      kind: attachment.kind,
      title: attachment.title?.trim() || (attachment.kind === "notes" ? "Meeting notes" : "Recording"),
      download: asAccount(download, accountEmail),
      open: asAccount(url, accountEmail),
    }];
  });
}
