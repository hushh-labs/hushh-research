import { fireEvent, screen, within } from "@testing-library/react";
import { expect } from "vitest";

export const mailTab = (name: string) => within(screen.getByRole("tablist", { name: "Mail" })).getByRole("tab", { name });
export const goToMail = (name: string) => { fireEvent.click(mailTab(name)); };
export const expectMailPlace = (name: string) => { expect(mailTab(name)).toHaveAttribute("aria-selected", "true"); };
