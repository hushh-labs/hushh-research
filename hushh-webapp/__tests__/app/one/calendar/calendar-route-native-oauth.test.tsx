import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/calendar/calendar-agent-page", () => ({ CalendarAgentPage: () => <div data-testid="calendar-page" /> }));
vi.mock("@/components/calendar/native-google-oauth-return", () => ({ NativeGoogleOAuthReturn: () => <div data-testid="native-oauth-return" /> }));

import CalendarPage from "@/app/one/calendar/page";

describe("Calendar route", () => {
  // Without this adapter the native app never learns the signed-in owner, so connecting
  // Mail for a secondary Calendar account is refused before Google opens.
  it("keeps the native Google return adapter mounted beside the Calendar page", () => {
    render(<CalendarPage />);
    expect(screen.getByTestId("calendar-page")).toBeInTheDocument();
    expect(screen.getByTestId("native-oauth-return")).toBeInTheDocument();
  });
});
