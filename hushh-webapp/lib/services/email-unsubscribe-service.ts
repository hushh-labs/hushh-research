/**
 * Public One-domain email unsubscribe service.
 *
 * Keeps all email unsubscribe interactions on `one.hussh.ai` (Production) and
 * `uat.one.hussh.ai` / `uat.one.hussh.si` (UAT) without requiring login or
 * exposing internal backend/metrics origins in customer links.
 */

export type EmailUnsubscribeCategory =
  | "activity"
  | "updates"
  | "welcome"
  | "preview";

export type EmailUnsubscribeInspectResult =
  | {
      state: "ready";
      category: EmailUnsubscribeCategory;
      manageHref: string;
      preview: boolean;
    }
  | {
      state: "legacy";
      manageHref: string;
    }
  | {
      state: "invalid";
    }
  | {
      state: "unavailable";
    };

export type EmailUnsubscribeConfirmResult =
  | {
      state: "unsubscribed";
      category: EmailUnsubscribeCategory;
      manageHref: string;
      preview: boolean;
    }
  | {
      state: "legacy";
      manageHref: string;
    }
  | {
      state: "invalid";
    }
  | {
      state: "unavailable";
    };

const PREVIEW_TOKENS = new Set([
  "uat-preview",
  "email-unsubscribe-probe",
  "native-unsubscribe-token",
]);

const ACTIVITY_TOKEN_PATTERN =
  /^[0-9a-f]{64}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9a-f]{64}$/;

const LIFECYCLE_UPDATES_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.[0-9a-f]{64}$/i;

const WELCOME_TOKEN_PATTERN =
  /^welcome\.[0-9a-f]{64}\.[1-9][0-9]{0,9}\.[0-9a-f]{64}$/;

export function isProductionEmailUnsubscribeEnv(): boolean {
  return (
    String(process.env.NEXT_PUBLIC_APP_ENV || "")
      .trim()
      .toLowerCase() === "production"
  );
}

export function classifyEmailUnsubscribeToken(
  rawToken: string | null | undefined,
): EmailUnsubscribeCategory | null {
  const token = String(rawToken || "").trim();
  if (!token || token.length > 220) {
    return null;
  }
  if (PREVIEW_TOKENS.has(token)) {
    return isProductionEmailUnsubscribeEnv() ? null : "preview";
  }
  if (ACTIVITY_TOKEN_PATTERN.test(token)) {
    return "activity";
  }
  if (LIFECYCLE_UPDATES_TOKEN_PATTERN.test(token)) {
    return "updates";
  }
  if (WELCOME_TOKEN_PATTERN.test(token)) {
    return "welcome";
  }
  return null;
}

export function manageHrefForCategory(
  category: EmailUnsubscribeCategory,
): string {
  return category === "activity"
    ? "/one/profile/account#activity-emails"
    : "/one/profile/account#email-updates";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export class EmailUnsubscribeService {
  static async inspectToken(
    rawToken: string,
  ): Promise<EmailUnsubscribeInspectResult> {
    const token = String(rawToken || "").trim();
    const category = classifyEmailUnsubscribeToken(token);
    if (!category) {
      return { state: "invalid" };
    }
    if (category === "preview") {
      return {
        state: "ready",
        category: "preview",
        manageHref: manageHrefForCategory("preview"),
        preview: true,
      };
    }

    try {
      const response = await fetch(
        `/api/email/unsubscribe/${encodeURIComponent(token)}`,
        {
          method: "GET",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers: { Accept: "application/json" },
        },
      );
      if (response.status === 409) {
        return {
          state: "legacy",
          manageHref: manageHrefForCategory(category),
        };
      }
      if ([400, 404, 410].includes(response.status)) {
        return { state: "invalid" };
      }
      if (!response.ok) {
        return { state: "unavailable" };
      }
      const payload = asRecord(await response.json().catch(() => null));
      if (payload?.version !== 1 || payload?.canUnsubscribe !== true) {
        return { state: "unavailable" };
      }
      const resolvedCategory =
        payload.category === "activity" ||
        payload.category === "updates" ||
        payload.category === "welcome" ||
        payload.category === "preview"
          ? payload.category
          : category;
      return {
        state: "ready",
        category: resolvedCategory,
        manageHref:
          typeof payload.manageHref === "string" &&
          payload.manageHref.startsWith("/one/profile/account")
            ? payload.manageHref
            : manageHrefForCategory(resolvedCategory),
        preview: payload.preview === true,
      };
    } catch {
      return { state: "unavailable" };
    }
  }

  static async confirmUnsubscribe(
    rawToken: string,
  ): Promise<EmailUnsubscribeConfirmResult> {
    const token = String(rawToken || "").trim();
    const category = classifyEmailUnsubscribeToken(token);
    if (!category) {
      return { state: "invalid" };
    }
    if (category === "preview") {
      return {
        state: "unsubscribed",
        category: "preview",
        manageHref: manageHrefForCategory("preview"),
        preview: true,
      };
    }

    try {
      const response = await fetch(
        `/api/email/unsubscribe/${encodeURIComponent(token)}`,
        {
          method: "POST",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ action: "unsubscribe" }),
        },
      );
      if (response.status === 409) {
        return {
          state: "legacy",
          manageHref: manageHrefForCategory(category),
        };
      }
      if ([400, 404, 410].includes(response.status)) {
        return { state: "invalid" };
      }
      if (!response.ok) {
        return { state: "unavailable" };
      }
      const payload = asRecord(await response.json().catch(() => null));
      if (payload?.version !== 1 || payload?.unsubscribed !== true) {
        return { state: "unavailable" };
      }
      const resolvedCategory =
        payload.category === "activity" ||
        payload.category === "updates" ||
        payload.category === "welcome" ||
        payload.category === "preview"
          ? payload.category
          : category;
      return {
        state: "unsubscribed",
        category: resolvedCategory,
        manageHref:
          typeof payload.manageHref === "string" &&
          payload.manageHref.startsWith("/one/profile/account")
            ? payload.manageHref
            : manageHrefForCategory(resolvedCategory),
        preview: payload.preview === true,
      };
    } catch {
      return { state: "unavailable" };
    }
  }
}
