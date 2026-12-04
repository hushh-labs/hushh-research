/**
 * The shared Overview keeps Compose and nothing else of the old Mail tools. The Recent mail list,
 * the Search field and the Updated and Refresh line are retired from the Overview; the readers
 * behind them (hook, client, source opening) stay and are covered where they are used.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailOverview } from "@/components/gmail/mail-overview";

afterEach(cleanup);

describe("the shared Overview's mail tools", () => {
  it("offers Compose and calls it", () => {
    const onCompose = vi.fn();
    render(<MailOverview onCompose={onCompose} />);
    fireEvent.click(screen.getByRole("button", { name: "Compose" }));
    expect(onCompose).toHaveBeenCalledTimes(1);
  });

  it("shows no Recent mail, no Search, no Updated line and no Refresh", () => {
    render(<MailOverview onCompose={vi.fn()} />);
    expect(screen.queryByText("Recent mail")).toBeNull();
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Search|Refresh|View more/ })).toBeNull();
    expect(screen.queryByText(/Updated/)).toBeNull();
  });
});
