import { render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarEventSummary, GoogleCalendarAccount } from "@/lib/services/google-calendar-service";

const mocks = vi.hoisted(() => ({ read: vi.fn(), fileAction: vi.fn(), popup: { opener: "x" as unknown, close: vi.fn(), location: { replace: vi.fn() } } }));
vi.mock("@/lib/one/connector-custody", () => ({ knownConnectorCustody: () => false }));
vi.mock("@/lib/services/calendar-insights-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/calendar-insights-service")>(),
  CalendarInsightsService: { read: mocks.read, fileAction: mocks.fileAction, approvedDetail: vi.fn(), approvedFileAction: vi.fn() },
}));

import { CalendarMeetingFiles, fileStateCopy, readLibrary, recordingEmbedUrl } from "@/components/calendar/calendar-meeting-files";
import { CacheService } from "@/lib/services/cache-service";

const account = { account_id: "default", google_email: "owner@example.com", connected: true } as unknown as GoogleCalendarAccount;
const event = { account_id: "default", calendar_id: "primary", id: "e1", title: "Team stand-up", organizer: { email: "boss@example.com" },
  start: { dateTime: "2026-11-25T04:00:00Z" }, end: { dateTime: "2026-11-25T04:30:00Z" } } as unknown as CalendarEventSummary;
const row = { calendar_id: "primary", id: "e1", sources: [], occurrence_id: "o".repeat(64), grant_id: "g".repeat(64), artifact_kinds: ["notes", "recording"], availability: { notes: "available", recording: "available" }, file_state: "available" };
const library = { meetings: [row], complete: true, calendar_complete: true, next_cursor: null, limitations: [], date: "2026-11-25", time_zone: "UTC", account_id: "default", checked_events: 1, meeting_file_access: "ready" };
const doc = { file_id: "f-notes", kind: "notes", state: "available", title: "Team stand-up - Notes by Gemini", mime_type: "application/vnd.google-apps.document", can_download: true };
const pdf = { file_id: "f-pdf", kind: "notes", state: "available", title: "Standup minutes.pdf", mime_type: "application/pdf", can_download: false, download_reason: "owner_restricted" };
const video = { file_id: "f-rec", kind: "recording", state: "available", title: "Recording", mime_type: "video/mp4", can_download: false };
const detail = (artifacts: unknown[]) => ({ event: row, calendar_id: "primary", discovery: "checked", complete: true, availability: { notes: "available", recording: "available" }, artifacts });

const show = (kind: "notes" | "recording") => render(
  <CalendarMeetingFiles userId="owner" account={account} event={event} date="2026-11-25" zone="UTC" kind={kind} getIdToken={async () => "token"} />);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.popup.location.replace.mockReset();
  vi.spyOn(window, "open").mockReturnValue(mocks.popup as unknown as Window);
  mocks.read.mockImplementation(async (path: string) => (path === "meetings" ? library : detail([doc, pdf, video])));
});

it("reads one meeting once for both views when asked to remember it", async () => {
  CacheService.getInstance().clear();
  const both = () => render(<>{(["notes", "recording"] as const).map(kind => <CalendarMeetingFiles key={kind} remember userId="owner-remember"
    account={account} event={event} date="2026-11-25" zone="UTC" kind={kind} getIdToken={async () => "token"} />)}</>);
  const details = () => mocks.read.mock.calls.filter(([path]) => path === "meetings/detail").length;
  const first = both();
  await screen.findByText("Original notes");
  expect(details()).toBe(1);
  first.unmount();
  both();
  await screen.findByText("Original notes");
  expect(details()).toBe(1);
});

it("refuses a meeting library returned for a different account", async () => {
  await expect(readLibrary("owner", "other", library.date, "UTC", async () => "fixture", new AbortController().signal))
    .rejects.toThrow("calendar selection changed");
});

it("opens a file against the exact source that verified it on a later library page", async () => {
  const source = { calendar_id: "shared", event_id: "e2" };
  mocks.read.mockImplementation(async (path, params) => {
    if (path === "meetings") return params.cursor
      ? { ...library, meetings: [{ ...row, calendar_id: "shared", id: "e2", sources: [source] }] }
      : { ...library, meetings: [{ ...row, sources: [{ calendar_id: "primary", event_id: "e1" }] }], next_cursor: "next" };
    return detail(params.calendar_id === "shared" ? [doc] : []);
  });
  mocks.fileAction.mockResolvedValue("https://docs.google.com/document/d/abc/export?format=pdf");
  show("notes");
  fireEvent.click(await screen.findByRole("button", { name: "Download Team stand-up - Notes by Gemini" }));
  await waitFor(() => expect(mocks.fileAction).toHaveBeenCalledWith("download",
    expect.objectContaining({ ...source, account_id: "default", file_id: "f-notes" }), "token"));
});

describe("Original notes", () => {
  it("lists the real notes files with their names and types, and downloads in one click where Google allows it", async () => {
    mocks.fileAction.mockResolvedValue("https://docs.google.com/document/d/abc/export?format=pdf");
    show("notes");
    const summary = await screen.findByText("Original notes");
    const section = summary.closest("details")!;
    expect(within(section).getByText("Team stand-up - Notes by Gemini")).toBeInTheDocument();
    expect(within(section).getByText("Google Doc")).toBeInTheDocument();
    expect(within(section).getByText("PDF")).toBeInTheDocument();
    fireEvent.click(within(section).getByRole("button", { name: "Download Team stand-up - Notes by Gemini" }));
    await waitFor(() => expect(mocks.popup.location.replace).toHaveBeenCalled());
    // The link is made at the click, for this exact file, and signed in as the connected account.
    expect(mocks.fileAction).toHaveBeenCalledWith("download", expect.objectContaining({ file_id: "f-notes", event_id: "e1" }), "token");
    expect(String(mocks.popup.location.replace.mock.calls[0]![0])).toContain("authuser=owner%40example.com");
  });

  it("offers Open instead of Download when Google restricts downloading", async () => {
    mocks.fileAction.mockResolvedValue("https://drive.google.com/file/d/xyz/view");
    show("notes");
    const section = (await screen.findByText("Original notes")).closest("details")!;
    fireEvent.click(within(section).getByRole("button", { name: "Open Standup minutes.pdf" }));
    await waitFor(() => expect(mocks.fileAction).toHaveBeenCalledWith("open", expect.objectContaining({ file_id: "f-pdf" }), "token"));
    expect(within(section).queryByRole("button", { name: "Download Standup minutes.pdf" })).toBeNull();
  });

  it("shows no Original notes when no notes file is available, and says why", async () => {
    mocks.read.mockImplementation(async (path: string) => (path === "meetings" ? library : { ...detail([video]), availability: { notes: "not_generated", recording: "available" } }));
    show("notes");
    expect(await screen.findByText("No notes were generated for this meeting.")).toBeInTheDocument();
    expect(screen.queryByText("Original notes")).toBeNull();
  });
});

describe("Recording", () => {
  it("plays the real recording in Google's own player, with an Open recording action", async () => {
    mocks.fileAction.mockResolvedValue("https://drive.google.com/file/d/abc123/view?usp=drivesdk");
    show("recording");
    const frame = await screen.findByTitle(/Recording of Team stand-up/);
    expect(frame).toHaveAttribute("src", "https://drive.google.com/file/d/abc123/preview?authuser=owner%40example.com");
    expect(screen.getByText(/Wednesday 25 Nov 2026/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Open recording/ }));
    await waitFor(() => expect(mocks.popup.location.replace).toHaveBeenCalled());
  });

  it("frames only a real Drive file link and never invents playback", () => {
    expect(recordingEmbedUrl("https://drive.google.com/file/d/abc/view", null)).toBe("https://drive.google.com/file/d/abc/preview");
    expect(recordingEmbedUrl("https://evil.example/file/d/abc/view", null)).toBeNull();
    expect(recordingEmbedUrl("http://drive.google.com/file/d/abc/view", null)).toBeNull();
    expect(recordingEmbedUrl("https://drive.google.com/drive/folders/abc", null)).toBeNull();
  });
});

describe("why a file is missing", () => {
  const who = { organizerEmail: "boss@company.com", accountEmail: "me@other.org" };
  it("says a recording belongs to the organizer's workspace only when the accounts really differ", () => {
    expect(fileStateCopy("recording", "access_required", true, who)).toBe("Only the organizer’s workspace can view this recording.");
    expect(fileStateCopy("recording", "access_required", true, { organizerEmail: "boss@company.com", accountEmail: "me@company.com" })).toBe("The recording hasn't been shared with you.");
    expect(fileStateCopy("recording", "access_required", true, { organizerEmail: "boss@company.com", accountEmail: null })).toBe("The recording hasn't been shared with you.");
    expect(fileStateCopy("notes", "access_required", true, who)).toBe("The notes haven't been shared with you.");
  });

  it("offers nothing for a meeting that has not ended", () => {
    expect(fileStateCopy("recording", "access_required", false, who)).toBe("The recording appears after the meeting.");
    expect(fileStateCopy("notes", "available", false)).toBe("The notes appear after the meeting.");
  });
});
