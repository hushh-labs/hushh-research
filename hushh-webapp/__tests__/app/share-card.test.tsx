import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "geist-sans" }),
  Geist_Mono: () => ({ variable: "geist-mono" }),
  Inter: () => ({ variable: "inter" }),
}));

import { metadata as rootMetadata } from "@/app/layout";
import { metadata as inviteMetadata } from "@/app/r/[slug]/page";

describe("shared link preview", () => {
  it.each([["root", rootMetadata], ["invite", inviteMetadata]])("sends a large %s card whose image has the declared size", async (_name, page) => {
    const image = (page.openGraph?.images as Array<{ url: string; width: number; height: number }>)[0]!;
    const file = await sharp(await readFile(`public${image.url}`)).metadata();
    expect([file.width, file.height]).toEqual([1200, 630]);
    expect([image.width, image.height]).toEqual([1200, 630]);
  });

  it("names One on a shared invite without identifying the sender", () => {
    expect(inviteMetadata.title).toBe("You're invited to One");
    expect(inviteMetadata.openGraph?.title).toBe(inviteMetadata.title);
    expect(inviteMetadata.twitter?.title).toBe(inviteMetadata.title);
  });
});
