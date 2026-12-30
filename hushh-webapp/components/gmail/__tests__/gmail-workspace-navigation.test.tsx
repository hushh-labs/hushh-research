import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderToStaticMarkup } from "react-dom/server";
import { GmailWorkspaceSkeleton } from "@/components/gmail/gmail-workspace-skeleton";
import { useState } from "react";
import { gmailWorkspaceTab, gmailWorkspaceView, MailPlaces, type GmailWorkspace } from "@/components/gmail/gmail-workspace-navigation";
import { expectMailPlace, openMailMenu } from "@/__tests__/utils/mail-places";
import { MailControls, MailTabs } from "@/components/gmail/mail-sections";
import { useMailWorkspacePlace } from "@/components/gmail/use-mail-workspace-place";
import { setTopShellTabSwipeState } from "@/lib/navigation/top-shell-tab-swipe-progress";
import { hasBackLayer, unwindBackLayer } from "@/lib/navigation/back-layers";

describe("Gmail workspace navigation", () => {
  it("renders the Mail banner before hydration without exposing mailbox details or scan claims", () => {
    const firstFrame = renderToStaticMarkup(<GmailWorkspaceSkeleton titleVisuallyHidden />);
    expect(firstFrame).toContain('data-mail-hero="overview"');
    expect(firstFrame).toContain("Your mail");
    expect(firstFrame).not.toMatch(/emails? needs?|Setting up your mailbox|Scanning|@/);
    expect(renderToStaticMarkup(<GmailWorkspaceSkeleton />)).not.toContain("data-mail-hero");
  });

  it("has three tabs, the middle one naming the open list, and a menu for the lists", () => {
    const onChange = vi.fn(), onSnoozed = vi.fn();
    render(<><MailTabs value="sent" onChange={onChange} /><MailControls value="sent" onChange={onChange} counts={{ inbox: 1204, drafts: 2 }} snoozed={{ count: 3, onOpen: onSnoozed }} compose={<button type="button">Compose</button>} /></>);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Sent", "Follow-ups"]);
    expectMailPlace("Sent");
    expect(openMailMenu().map((item) => item.getAttribute("aria-label"))).toEqual(["Main, 1,204 unread", "Starred", "Receipts", "Sent", "Drafts, 2", "Spam", "Trash"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Receipts" }));
    expect(onChange).toHaveBeenLastCalledWith("receipts");
    openMailMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Snoozed, 3" }));
    expect(onSnoozed).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("tab", { name: "Follow-ups" }));
    expect(onChange).toHaveBeenLastCalledWith("followups");
  });

  it("gives the row of controls over while emails are chosen, and keeps what was typed in the search", () => {
    const row = (choosing: boolean) => <MailControls value="inbox" compose={<button type="button">Compose</button>} choosing={choosing ? <button type="button">Done</button> : null}><input aria-label="Search mail" /></MailControls>;
    const { rerender } = render(row(false));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "lease" } });
    rerender(row(true));
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Done"]);
    expect(screen.queryByRole("textbox")).toBeNull();
    rerender(row(false));
    expect(screen.getByRole("textbox")).toHaveValue("lease");
  });

  it("puts every list under the Inbox tab, and never offers KYC as one", () => {
    expect(gmailWorkspaceView("kyc")).toBe("overview");
    expect(gmailWorkspaceTab("followups")).toBe("followups");
    for (const place of ["inbox", "starred", "receipts", "sent", "drafts", "spam", "trash"] as const) expect(gmailWorkspaceTab(place)).toBe("inbox");
  });

  it("keeps the Overview and Follow-ups mounted as one panel, and hides it over the lists", () => {
    const at = (value: GmailWorkspace) => <MailPlaces value={value} onPlace={() => {}} copies="owner" mail={<p>Lists</p>}><input aria-label="Synthetic note" defaultValue="Kept" /></MailPlaces>;
    const { rerender } = render(at("overview"));
    const note = screen.getByRole("textbox", { name: "Synthetic note" });
    fireEvent.change(note, { target: { value: "Edited" } });
    rerender(at("followups"));
    expect(screen.getByRole("region", { name: "Follow-ups" })).toContainElement(note);
    rerender(at("inbox"));
    expect(screen.queryByRole("textbox", { name: "Synthetic note" })).toBeNull();
    expect(screen.getByText("Lists")).toBeVisible();
    rerender(at("overview"));
    expect(screen.getByRole("textbox", { name: "Synthetic note" })).toBe(note);
    expect(note).toHaveValue("Edited");
  });

  // Mail on screen after a lock or a change of mailbox would show one owner's mail to another.
  it("shows a still copy of the page being left only while pages move, and only for the same owner", () => {
    const at = (value: GmailWorkspace, owner: string | null) => <MailPlaces value={value} onPlace={() => {}} copies={owner} mail={value === "inbox" ? <p id="row">Lease from Asha</p> : null}><p>Checks</p></MailPlaces>;
    const { rerender } = render(at("inbox", "owner"));
    const move = (moving: boolean) => act(() => setTopShellTabSwipeState("gmail-workspace", 1, moving));
    move(true);
    rerender(at("overview", "owner"));
    expect(screen.getAllByText("Lease from Asha")).toHaveLength(1);
    expect(document.getElementById("row")).toBeNull();
    move(false);
    expect(screen.queryByText("Lease from Asha")).toBeNull();
    move(true);
    expect(screen.getByText("Lease from Asha").closest("[inert]")).not.toBeNull();
    rerender(at("overview", null));
    expect(screen.queryByText("Lease from Asha")).toBeNull();
    rerender(at("overview", "owner"));
    expect(screen.queryByText("Lease from Asha")).toBeNull();
    move(false);
  });
});

describe("Where the owner is in Mail", () => {
  beforeEach(() => window.history.replaceState(null, "", "/one/gmail"));
  function Mail({ start }: { start: GmailWorkspace }) {
    const [value, setValue] = useState<GmailWorkspace>(start);
    const { select, open } = useMailWorkspacePlace(value, setValue, true);
    return <div data-app-scroll-root="true">
      <p>At {value}</p>
      {(["inbox", "sent", "followups", "overview"] as const).map((next) => <button key={next} type="button" onClick={() => select(next)}>Go {next}</button>)}
      <button type="button" onClick={() => open("followups")}>See the follow-up</button>
    </div>;
  }
  const root = () => document.querySelector<HTMLElement>("[data-app-scroll-root]")!;
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const at = (name: string) => expect(screen.getByText(`At ${name}`)).toBeVisible();
  const back = () => act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });

  it("keeps each place its own scroll", () => {
    render(<Mail start="inbox" />);
    root().scrollTop = 420;
    press("Go sent");
    expect(root().scrollTop).toBe(0);
    root().scrollTop = 90;
    press("Go inbox");
    expect(root().scrollTop).toBe(420);
    press("Go sent");
    expect(root().scrollTop).toBe(90);
  });

  it("goes back from any place to the Overview, and then out of Mail", () => {
    render(<Mail start="inbox" />);
    press("Go sent");
    press("Go followups");
    back();
    at("overview");
    expect(hasBackLayer("/one/gmail")).toBe(false);
  });

  it("keeps Back inside Mail after a reload, once, and stays on the same place", () => {
    window.history.replaceState({ kept: true }, "", "/one/gmail?workspace=sent");
    const before = window.history.length;
    // The browser's own list: the page before the reload, then this one.
    const list = [{ sameDocument: false }, { sameDocument: true }];
    const push = vi.spyOn(window.history, "pushState").mockImplementation(function (this: History, ...args) {
      expect(window.location.search).toBe("");
      list.push({ sameDocument: true });
      window.history.replaceState(...args);
    });
    vi.stubGlobal("navigation", { entries: () => list, get currentEntry() { return { index: list.length - 1 }; } });
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 Chrome/140.0.0.0");
    try {
      render(<Mail start="sent" />);
      at("sent");
      expect(window.location.search).toBe("?workspace=sent");
      expect(window.history.state).toEqual({ kept: true });
      press("Go inbox");
      expect(push).toHaveBeenCalledOnce();
      back();
      at("overview");
      expect(window.location.search).toBe("");
      expect(window.history.length).toBe(before);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("goes back to the Overview, and its place, when a button there opened Follow-ups", () => {
    render(<Mail start="overview" />);
    root().scrollTop = 60;
    press("See the follow-up");
    at("followups");
    expect(root().scrollTop).toBe(0);
    back();
    at("overview");
    expect(root().scrollTop).toBe(60);
    expect(hasBackLayer("/one/gmail")).toBe(false);
  });

  it("opens the Inbox on Main, whichever list was open last", () => {
    render(<Mail start="sent" />);
    press("Go followups");
    press("Go inbox");
    at("inbox");
  });

  it("says where the owner is in the address, and nothing for the Overview", () => {
    render(<Mail start="overview" />);
    expect(window.location.search).toBe("");
    press("Go sent");
    expect(window.location.search).toBe("?workspace=sent");
    press("Go overview");
    expect(window.location.search).toBe("");
  });
});
