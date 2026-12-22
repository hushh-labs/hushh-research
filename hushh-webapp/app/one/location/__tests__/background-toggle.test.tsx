import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { BackgroundShareToggle } from "@/app/one/location/background-share-toggle";

describe("BackgroundShareToggle", () => {
  it("shows prominent in-app background location disclosure before requesting Always auth", async () => {
    const onEnabledChange = vi.fn();
    const requestAlways = vi.fn().mockResolvedValue({ background: "available" });
    render(
      <BackgroundShareToggle
        enabled={false}
        onEnabledChange={onEnabledChange}
        requestAlwaysAuthorization={requestAlways}
      />,
    );

    fireEvent.click(screen.getByRole("switch"));

    expect(
      screen.getByTestId("background-location-disclosure-dialog"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/even when the app is closed or not in use/i),
    ).toBeInTheDocument();
    expect(requestAlways).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByTestId("background-location-disclosure-continue"),
    );
    await waitFor(() => expect(requestAlways).toHaveBeenCalledTimes(1));
    expect(onEnabledChange).toHaveBeenCalledWith(true);
  });

  it("dismisses disclosure without calling OS authorization when user selects Not now", () => {
    const onEnabledChange = vi.fn();
    const requestAlways = vi.fn().mockResolvedValue({ background: "available" });
    render(
      <BackgroundShareToggle
        enabled={false}
        onEnabledChange={onEnabledChange}
        requestAlwaysAuthorization={requestAlways}
      />,
    );

    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(
      screen.getByTestId("background-location-disclosure-cancel"),
    );

    expect(requestAlways).not.toHaveBeenCalled();
    expect(onEnabledChange).not.toHaveBeenCalled();
  });

  it("stays off and shows guidance when Always is not yet granted", async () => {
    const onEnabledChange = vi.fn();
    const requestAlways = vi
      .fn()
      .mockResolvedValue({ background: "foreground-only" });
    render(
      <BackgroundShareToggle
        enabled={false}
        onEnabledChange={onEnabledChange}
        requestAlwaysAuthorization={requestAlways}
      />,
    );

    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(
      screen.getByTestId("background-location-disclosure-continue"),
    );
    await waitFor(() => expect(requestAlways).toHaveBeenCalledTimes(1));
    expect(onEnabledChange).not.toHaveBeenCalledWith(true);
    expect(screen.getByText(/Allow all the time/i)).toBeInTheDocument();
  });

  it("turns off immediately without showing disclosure or requesting auth", () => {
    const onEnabledChange = vi.fn();
    const requestAlways = vi.fn().mockResolvedValue({ background: "available" });
    render(
      <BackgroundShareToggle
        enabled={true}
        onEnabledChange={onEnabledChange}
        requestAlwaysAuthorization={requestAlways}
      />,
    );

    fireEvent.click(screen.getByRole("switch"));
    expect(onEnabledChange).toHaveBeenCalledWith(false);
    expect(requestAlways).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("background-location-disclosure-dialog"),
    ).not.toBeInTheDocument();
  });
});
