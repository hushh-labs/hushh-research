import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionPersonAvatar,
  connectionAvatarInitials,
} from "@/components/connections/connection-person-avatar";

class ImageProbe extends EventTarget {
  static instances: ImageProbe[] = [];
  src = "";
  complete = false;
  naturalWidth = 0;
  referrerPolicy = "";
  constructor() {
    super();
    ImageProbe.instances.push(this);
  }
  settle(success: boolean) {
    this.complete = true;
    this.naturalWidth = success ? 64 : 0;
    this.dispatchEvent(new Event(success ? "load" : "error"));
  }
}

describe("canonical person avatar", () => {
  beforeEach(() => {
    ImageProbe.instances = [];
    vi.stubGlobal("Image", ImageProbe);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["Manish Kumar Gupta", "MG"],
    ["Aparna", "AP"],
    [" J ", "J"],
    ["", "?"],
  ])("keeps Connect's initials for %s", (name, initials) => {
    expect(connectionAvatarInitials(name)).toBe(initials);
  });

  it("explains both badges on hover within a profile avatar", async () => {
    const { container } = render(<ConnectionPersonAvatar label="Aadhi" userId="aadhi" fromContacts verified />);
    const avatar = container.querySelector('[data-slot="avatar"]');
    const contact = screen.getByLabelText("Connected from your contacts");
    const verification = screen.getByLabelText("Verified advisor");
    expect(avatar).toContainElement(contact);
    expect(avatar).toContainElement(verification);
    expect(avatar).toHaveClass("overflow-visible");
    expect(contact).toHaveClass("-bottom-0.5", "-right-0.5", "size-3");
    expect(verification).toHaveClass("-top-0.5");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "View Aadhi's profile" })).toHaveAccessibleDescription(
      "Advisor verified by Hussh. Matched from your contacts.",
    );

    fireEvent.pointerMove(contact, { pointerType: "mouse" });
    // From contacts renders as a single concise line below the icon.
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/^From contacts$/);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveAttribute("data-side", "bottom");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    fireEvent.pointerMove(verification, { pointerType: "mouse" });
    // Verified Advisor is its own explanation: the title alone, also below.
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/^Verified Advisor$/);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveAttribute("data-side", "bottom");
  });

  it("opens a compact profile from its larger target without activating the parent row", () => {
    const onRow = vi.fn();
    const onProfile = vi.fn();
    window.addEventListener("hussh:person-profile-preview", onProfile);
    try {
      render(<div onClick={onRow}><ConnectionPersonAvatar label="Aadhi" userId="aadhi" size="compact" minimumHitArea /></div>);
      const button = screen.getByRole("button", { name: "View Aadhi's profile" });
      expect(button).toHaveClass("size-11");
      fireEvent.click(button);
      expect(onProfile).toHaveBeenCalledOnce();
      expect((onProfile.mock.calls[0][0] as CustomEvent).detail.userId).toBe("aadhi");
      expect(onRow).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("hussh:person-profile-preview", onProfile);
    }
  });

  it("opens a compact profile from its larger target without activating the parent row", () => {
    const onRow = vi.fn();
    const onProfile = vi.fn();
    window.addEventListener("hussh:person-profile-preview", onProfile);
    try {
      render(<div onClick={onRow}><ConnectionPersonAvatar label="Aadhi" userId="aadhi" size="compact" minimumHitArea /></div>);
      const button = screen.getByRole("button", { name: "View Aadhi's profile" });
      expect(button).toHaveClass("size-11");
      fireEvent.click(button);
      expect(onProfile).toHaveBeenCalledOnce();
      expect((onProfile.mock.calls[0][0] as CustomEvent).detail.userId).toBe("aadhi");
      expect(onRow).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("hussh:person-profile-preview", onProfile);
    }
  });

  it("preserves a complete uploaded image, and shows initials after an image error", async () => {
    const photo = "data:image/png;base64," + "YWJj".repeat(400);
    const { container } = render(
      <ConnectionPersonAvatar
        label="Manish Kumar Gupta"
        photoUrl={photo}
        size="list"
      />,
    );
    await waitFor(() => expect(ImageProbe.instances.length).toBeGreaterThan(0));
    const image = ImageProbe.instances.at(-1)!;
    expect(image.src).toBe(photo);
    expect(image.referrerPolicy).toBe("no-referrer");
    act(() => image.settle(true));
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute("src", photo),
    );
    expect(container.querySelector("img")).toHaveClass("object-cover");
    act(() => image.settle(false));
    await waitFor(() => expect(screen.getByText("MG")).toBeInTheDocument());
    expect(container.querySelector("img")).toBeNull();
  });

  it("recovers from a failed image when the profile changes and clears a removed photo", async () => {
    const { container, rerender } = render(
      <ConnectionPersonAvatar
        label="Aparna"
        photoUrl="https://example.test/old.png"
      />,
    );
    await waitFor(() => expect(ImageProbe.instances.length).toBeGreaterThan(0));
    act(() => ImageProbe.instances.at(-1)!.settle(false));
    rerender(
      <ConnectionPersonAvatar
        label="Aparna"
        photoUrl="https://example.test/new.png"
      />,
    );
    await waitFor(() =>
      expect(ImageProbe.instances.at(-1)?.src).toBe(
        "https://example.test/new.png",
      ),
    );
    act(() => ImageProbe.instances.at(-1)!.settle(true));
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "https://example.test/new.png",
      ),
    );
    rerender(<ConnectionPersonAvatar label="Aparna" photoUrl={null} />);
    expect(container.querySelector("img")).toBeNull();
    await waitFor(() => expect(screen.getByText("AP")).toBeInTheDocument());
  });

  it("produces identical initials for three-word names across surfaces", () => {
    expect(connectionAvatarInitials("ROOPMANN V 23AD052")).toBe("R2");
    expect(connectionAvatarInitials("Manish Kumar Gupta")).toBe("MG");
    expect(connectionAvatarInitials("Elena Vance, CFA")).toBe("EV");
  });

  it("never renders masked phone asterisks as initials and falls back to a person icon", () => {
    expect(connectionAvatarInitials("********4854")).toBe("?");
    expect(connectionAvatarInitials("98******10")).toBe("?");
    expect(connectionAvatarInitials("•••• 4854")).toBe("?");

    const { container } = render(
      <ConnectionPersonAvatar label="********4854" size="list" />,
    );
    expect(container.textContent).not.toContain("**");
    expect(container.querySelector('[data-slot="avatar-fallback"] svg')).toBeTruthy();

    const { container: genericContainer } = render(
      <ConnectionPersonAvatar label="One member" size="list" />,
    );
    expect(genericContainer.textContent).not.toContain("OM");
    expect(genericContainer.querySelector('[data-slot="avatar-fallback"] svg')).toBeTruthy();
  });
});
