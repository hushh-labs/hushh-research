import { describe, expect, it } from "vitest";
import {
  authErrorMessage,
  collisionFallbackMessage,
  collisionSignInMessage,
} from "@/components/onboarding/AuthStep";

describe("authErrorMessage account collision copy", () => {
  it("uses the correct word 'email' in the different-credential collision message", () => {
    const message = authErrorMessage({ code: "auth/account-exists-with-different-credential" });
    expect(message).toBe(
      "An account already exists with this email using a different sign-in method.",
    );
  });
});

describe("collisionSignInMessage", () => {
  it("names the existing provider as the single next step", () => {
    expect(collisionSignInMessage(["google.com"])).toBe(
      "This email already uses Google. Continue with Google.",
    );
  });

  it("returns null when the existing provider is not an OAuth provider", () => {
    expect(collisionSignInMessage(["password"])).toBeNull();
    expect(collisionSignInMessage([])).toBeNull();
  });
});

describe("collisionFallbackMessage", () => {
  it("points to the on-screen provider options when no provider name comes back", () => {
    expect(collisionFallbackMessage({ code: "auth/account-exists-with-different-credential" })).toBe(
      "An account already exists with this email using a different sign-in method. Try continuing with Google, Apple, or Microsoft.",
    );
  });
});
