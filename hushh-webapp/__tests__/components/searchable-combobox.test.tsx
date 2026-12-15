import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MorphyCombobox } from "@/lib/morphy-ux/ui/searchable-combobox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

vi.mock("@/lib/capacitor/native-presentation-policy", () => ({
  nativeOwnedChoicesEnabled: () => false,
}));
vi.mock("@/lib/capacitor/native-navigation", () => ({
  useNativeNavigationOverlayRef: (ref: unknown) => ref,
}));
vi.mock("@/lib/capacitor/native-presentation-regions", () => ({
  useNativeOverlayCollisionPadding: (padding: unknown) => padding,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const THREE_OPTIONS = [
  { value: "1", label: "1 hour" },
  { value: "24", label: "24 hours" },
  { value: "168", label: "7 days" },
];

const SIX_OPTIONS = [
  { value: "usd", label: "US Dollar (USD)" },
  { value: "eur", label: "Euro (EUR)" },
  { value: "gbp", label: "British Pound (GBP)" },
  { value: "inr", label: "Indian Rupee (INR)" },
  { value: "jpy", label: "Japanese Yen (JPY)" },
  { value: "cad", label: "Canadian Dollar (CAD)" },
];

describe("MorphyCombobox & searchable Select default contract", () => {
  it("renders a compact list without a search bar for 2 to 4 options", async () => {
    const onValueChange = vi.fn();
    render(
      <MorphyCombobox
        aria-label="Access duration"
        value="24"
        onValueChange={onValueChange}
        options={THREE_OPTIONS}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Access duration" });
    expect(trigger).toHaveTextContent("24 hours");
    expect(trigger).toHaveValue("24");

    fireEvent.click(trigger);
    expect(await screen.findByRole("listbox")).toBeVisible();
    expect(screen.queryByRole("searchbox")).toBeNull();

    fireEvent.click(screen.getByRole("option", { name: "7 days" }));
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("168");
  });

  it("auto-shows the search bar for >= 5 options, auto-focuses on desktop, and filters options", async () => {
    const onValueChange = vi.fn();
    render(
      <MorphyCombobox
        aria-label="Currency"
        value="usd"
        onValueChange={onValueChange}
        options={SIX_OPTIONS}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Currency" }));
    const searchbox = await screen.findByRole("searchbox");
    await waitFor(() => expect(searchbox).toHaveFocus());

    fireEvent.change(searchbox, { target: { value: "rupee" } });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Indian Rupee (INR)");

    fireEvent.keyDown(searchbox, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("inr");
  });

  it("keeps mobile virtual keyboard closed on open (pointer: coarse) until user taps search", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("pointer: coarse"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(
        <MorphyCombobox
          aria-label="Currency"
          value="usd"
          onValueChange={vi.fn()}
          options={SIX_OPTIONS}
        />,
      );

      fireEvent.click(screen.getByRole("combobox", { name: "Currency" }));
      const searchbox = await screen.findByRole("searchbox");
      expect(searchbox).not.toHaveFocus();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("supports programmatic DOM change events and large 400+ option sets smoothly", () => {
    const largeOptions = Array.from({ length: 420 }, (_, i) => ({
      value: `Zone_${i}`,
      label: `Time Zone ${i}`,
    }));
    const onValueChange = vi.fn();
    render(
      <MorphyCombobox
        aria-label="Time zone"
        value="Zone_350"
        onValueChange={onValueChange}
        options={largeOptions}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Time zone" });
    expect(trigger).toHaveValue("Zone_350");
    fireEvent.change(trigger, { target: { value: "Zone_12" } });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("Zone_12");
  });

  it("auto-enables concentric search inside shared SelectContent when >= 5 SelectItems exist", async () => {
    render(
      <Select defaultValue="usd" open>
        <SelectTrigger aria-label="Shared select">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SIX_OPTIONS.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>,
    );

    const searchbox = await screen.findByRole("searchbox");
    fireEvent.change(searchbox, { target: { value: "yen" } });
    expect(screen.getByText("Japanese Yen (JPY)")).toBeVisible();
    // Selected trigger value stays visible while the listbox item is filtered out.
    expect(document.querySelector("[data-slot='select-trigger']")).toHaveTextContent(
      "US Dollar (USD)",
    );
    const usdOption = document.querySelector("[data-slot='select-item'][data-search-hidden='true']");
    expect(usdOption).not.toBeNull();
  });
});
