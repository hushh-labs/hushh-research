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
  | "lifecycle_tier3"
  | "lifecycle_tier4"
  | "lifecycle"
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

import { resolveAppEnvironment } from "@/lib/app-env";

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
  /^welcome\.[0-9a-f]{64}\.(?:[1-9][0-9]{0,9}|[1-9][0-9]{6,15}\.(?:0|[0-9a-f]{32})\.(?:0|[0-9a-f]{32}))\.[0-9a-f]{64}$/;

const LIFECYCLE_REMINDER_TOKEN_PATTERN =
  /^lifecycle\.[0-9a-f]{64}\.[1-9][0-9]{6,15}\.(?:0|[0-9a-f]{32})\.([a-z0-9]{3,20})\.[0-9a-f]{64}$/;

const ALLOWED_LIFECYCLE_SUBAGENT_SCOPES = new Set([
  "location",
  "mail",
  "calendar",
  "finance",
  "files",
  "consent",
  "connect",
  "wallet",
  "memory",
  "career",
]);

function isEmailUnsubscribeCategory(
  value: unknown,
): value is EmailUnsubscribeCategory {
  return (
    value === "activity" ||
    value === "updates" ||
    value === "welcome" ||
    value === "lifecycle_tier3" ||
    value === "lifecycle_tier4" ||
    value === "lifecycle" ||
    value === "preview"
  );
}

export function isLifecycleReminderCategory(
  category: EmailUnsubscribeCategory,
): boolean {
  return (
    category === "lifecycle_tier3" ||
    category === "lifecycle_tier4" ||
    category === "lifecycle"
  );
}

export function isProductionEmailUnsubscribeEnv(): boolean {
  return resolveAppEnvironment() === "production";
}

export function classifyEmailUnsubscribeToken(
  rawToken: string | null | undefined,
): EmailUnsubscribeCategory | null {
  const token = String(rawToken || "").trim();
  if (!token || token.length > 256) {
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
  const lifecycleMatch = LIFECYCLE_REMINDER_TOKEN_PATTERN.exec(token);
  if (lifecycleMatch) {
    const scope = lifecycleMatch[1];
    if (scope === "tier3") {
      return "lifecycle_tier3";
    }
    if (scope === "tier4") {
      return "lifecycle_tier4";
    }
    if (
      scope === "all" ||
      (scope !== undefined && ALLOWED_LIFECYCLE_SUBAGENT_SCOPES.has(scope))
    ) {
      return "lifecycle";
    }
    return null;
  }
  return null;
}

export function manageHrefForCategory(
  _category: EmailUnsubscribeCategory,
): string {
  return "/one/profile/account#email-updates";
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
      const resolvedCategory = isEmailUnsubscribeCategory(payload.category)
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
      const resolvedCategory = isEmailUnsubscribeCategory(payload.category)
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
