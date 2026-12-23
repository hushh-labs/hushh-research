import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderToStaticMarkup } from "react-dom/server";
import { GmailWorkspaceSkeleton } from "@/components/gmail/gmail-workspace-skeleton";
import { useState } from "react";
import { gmailWorkspaceTab, gmailWorkspaceView, MailPlaces, type GmailWorkspace } from "@/components/gmail/gmail-workspace-navigation";
import { expectMailPlace } from "@/__tests__/utils/mail-places";
import { MailTabs } from "@/components/gmail/mail-sections";
import { useMailWorkspacePlace } from "@/components/gmail/use-mail-workspace-place";
import { hasBackLayer, unwindBackLayer } from "@/lib/navigation/back-layers";

describe("Gmail workspace navigation", () => {
  it("renders the Mail banner before hydration without exposing mailbox details or scan claims", () => {
    const firstFrame = renderToStaticMarkup(<GmailWorkspaceSkeleton titleVisuallyHidden />);
    expect(firstFrame).toContain('data-mail-hero="overview"');
    expect(firstFrame).toContain("Your mail");
    expect(firstFrame).not.toMatch(/emails? needs?|Setting up your mailbox|Scanning|@/);
    expect(renderToStaticMarkup(<GmailWorkspaceSkeleton />)).not.toContain("data-mail-hero");
  });

  it("has two tabs", () => {
    const onChange = vi.fn();
    render(<MailTabs value="overview" onChange={onChange} />);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Follow-ups"]);
    expectMailPlace("Overview");
    fireEvent.click(screen.getByRole("tab", { name: "Follow-ups" }));
    expect(onChange).toHaveBeenLastCalledWith("followups");
  });

  it("never offers KYC or Receipts as a tab", () => {
    expect(gmailWorkspaceView("kyc")).toBe("overview");
    // An old link to Receipts, which are gone.
    expect(gmailWorkspaceView("receipts")).toBe("overview");
    expect(gmailWorkspaceTab("followups")).toBe("followups");
  });

  it("keeps the Overview and Follow-ups mounted as one panel, and hides it over the lists", () => {
    const at = (value: GmailWorkspace) => <MailPlaces value={value} mail={<p>Lists</p>}><input aria-label="Synthetic note" defaultValue="Kept" /></MailPlaces>;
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
});

describe("Where the owner is in Mail", () => {
  beforeEach(() => window.history.replaceState(null, "", "/one/gmail"));
  function Mail({ start }: { start: GmailWorkspace }) {
    const [value, setValue] = useState<GmailWorkspace>(start);
    const { select, open } = useMailWorkspacePlace(value, setValue, true);
    return <div data-app-scroll-root="true">
      <p>At {value}</p>
      {(["followups", "overview"] as const).map((next) => <button key={next} type="button" onClick={() => select(next)}>Go {next}</button>)}
      <button type="button" onClick={() => open("followups")}>See the follow-up</button>
    </div>;
  }
  const root = () => document.querySelector<HTMLElement>("[data-app-scroll-root]")!;
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const at = (name: string) => expect(screen.getByText(`At ${name}`)).toBeVisible();
  const back = () => act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });

  it("keeps each place its own scroll", () => {
    render(<Mail start="overview" />);
    root().scrollTop = 420;
    press("Go followups");
    expect(root().scrollTop).toBe(0);
    root().scrollTop = 90;
    press("Go overview");
    expect(root().scrollTop).toBe(420);
    press("Go followups");
    expect(root().scrollTop).toBe(90);
  });

  it("goes back to the Overview, and then out of Mail", () => {
    render(<Mail start="followups" />);
    back();
    at("overview");
    expect(hasBackLayer("/one/gmail")).toBe(false);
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

  it("says where the owner is in the address, and nothing for the Overview", () => {
    render(<Mail start="overview" />);
    expect(window.location.search).toBe("");
    press("Go followups");
    expect(window.location.search).toBe("?workspace=followups");
    press("Go overview");
    expect(window.location.search).toBe("");
  });
});
