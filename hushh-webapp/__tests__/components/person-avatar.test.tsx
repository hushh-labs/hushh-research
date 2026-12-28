import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generation = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/avatar/cartoon-avatar", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/avatar/cartoon-avatar")>();
  return { ...original, cartoonTraits: (seed: string) => { if (generation.fail) throw new Error("cannot draw"); return original.cartoonTraits(seed); } };
});

import { PersonAvatar } from "@/components/app-ui/person-avatar";

describe("PersonAvatar", () => {
  beforeEach(() => { generation.fail = false; });
  afterEach(() => vi.unstubAllGlobals());

  it("draws a cartoon named after the person, not a letter", () => {
    render(<PersonAvatar name="Jordan Lee" email="jordan@example.com" />);
    const avatar = screen.getByRole("img", { name: "Jordan Lee" });
    expect(avatar.querySelector('[data-person-avatar="cartoon"] svg')).not.toBeNull();
    expect(avatar.textContent).toBe("");
  });

  it("shows the same face for the same person on two cards and a different one for someone else", () => {
    render(<>
      <PersonAvatar name="Jordan Lee" email="jordan@example.com" />
      <PersonAvatar name="J. Lee" email="JORDAN@example.com" />
      <PersonAvatar name="Priya Mehta" email="priya@example.com" />
      <PersonAvatar name="Sam Cole" email="sam@example.com" />
    </>);
    const face = (label: string) => screen.getByRole("img", { name: label }).innerHTML;
    expect(face("Jordan Lee")).toBe(face("J. Lee"));
    expect(face("Priya Mehta")).not.toBe(face("Jordan Lee"));
    expect(face("Sam Cole")).not.toBe(face("Priya Mehta"));
  });

  it("falls back to a face made from the name when there is no address", () => {
    render(<><PersonAvatar name="Dana Shaw" /><PersonAvatar name="dana  shaw" /></>);
    const [first, second] = screen.getAllByRole("img");
    expect(first!.innerHTML).toBe(second!.innerHTML);
  });

  it("prefers a real photo once it loads, and keeps the cartoon until then", async () => {
    // jsdom loads no images, so a photo stays unconfirmed and the cartoon shows.
    render(<PersonAvatar name="Jordan Lee" email="jordan@example.com" photoUrl="https://photos.example/jordan.png" />);
    expect(screen.getByRole("img", { name: "Jordan Lee" }).querySelector('[data-person-avatar="cartoon"]')).not.toBeNull();
    // A photo the browser confirms replaces it.
    class LoadedImage {
      onload: (() => void) | null = null; onerror: (() => void) | null = null; referrerPolicy = "";
      private listeners = new Map<string, Array<() => void>>();
      addEventListener(type: string, listener: () => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
      removeEventListener(type: string, listener: () => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(item => item !== listener)); }
      set src(_value: string) { queueMicrotask(() => { this.onload?.(); this.listeners.get("load")?.forEach(listener => listener()); }); }
    }
    vi.stubGlobal("Image", LoadedImage);
    const { container } = render(<PersonAvatar name="Priya Mehta" email="priya@example.com" photoUrl="https://photos.example/priya.png" />);
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://photos.example/priya.png");
    expect(container.querySelector("[data-person-avatar]")).toBeNull();
  });

  it("shows initials after a failed photo and accepts a replacement", async () => {
    // A broken photo should not leave a blank face or affect the next photo.
    class Photo extends EventTarget {
      set src(value: string) {
        queueMicrotask(() => this.dispatchEvent(new Event(value.endsWith("bad") ? "error" : "load")));
      }
    }
    vi.stubGlobal("Image", Photo);
    const { container, rerender } = render(<PersonAvatar name="Jordan Lee" photoUrl="/bad" />);
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector('[data-person-avatar="initials"]')?.textContent).toBe("JL");
    rerender(<PersonAvatar name="Jordan Lee" photoUrl="/good" />);
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/good");
    rerender(<PersonAvatar name="Jordan Lee" />);
    expect(container.querySelector('[data-person-avatar="cartoon"]')).not.toBeNull();
  });

  it("uses clean initials only when no face can be generated", () => {
    generation.fail = true;
    render(<PersonAvatar name="Jordan Lee" email="jordan@example.com" />);
    const avatar = screen.getByRole("img", { name: "Jordan Lee" });
    expect(avatar.querySelector("[data-person-avatar='initials']")?.textContent).toBe("JL");
    expect(avatar.querySelector("svg")).toBeNull();
  });

  it("hides itself from assistive tech where a labelled control already names the person, or nobody is named", () => {
    const { container, rerender } = render(<PersonAvatar name="Jordan Lee" email="jordan@example.com" decorative />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByRole("img")).toBeNull();
    rerender(<PersonAvatar name="" />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("[data-person-avatar='initials']")?.textContent).toBe("?");
  });

  it("takes the caller's seed and initials, so Mail and Calendar draw one face for one person", () => {
    render(<>
      <PersonAvatar name="Jordan Lee" email="jordan@example.com" />
      <PersonAvatar name="Jordan Lee · jordan@example.com" seed="jordan@example.com" initials="JL" decorative data-testid="mail-face" />
    </>);
    expect(screen.getByTestId("mail-face").innerHTML).toBe(screen.getByRole("img", { name: "Jordan Lee" }).innerHTML);
  });
});
