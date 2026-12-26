// SPDX-License-Identifier: Apache-2.0
import { Capacitor } from "@capacitor/core";
import { resolveAppEnvironment } from "@/lib/app-env";
import { resolveRuntimeBackendUrl } from "@/lib/runtime/settings";
import domains from "@/lib/vault/passkey-domain-aliases.json";

// The same web image can serve the dark and public production origins.
// The Pod independently authorizes every task command.
export function chatTasksAvailable(): boolean {
  // Cross-chat delegation stays opt-in so consumer composer "+" menus stay focused
  // on attachments rather than colliding with Personal Goals & Tasks.
  const flag = process.env.NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED;
  if (flag !== "1") return false;
  const environment = resolveAppEnvironment();
  if (typeof window === "undefined") return false;
  const { hostname, origin } = window.location;
  if (environment === "development") {
    return hostname === "localhost" || hostname === "127.0.0.1" ||
      domains.dev.some(host => origin === `https://${host}`);
  }
  // Do not infer an eligible release from fallback observability settings.
  if (process.env.NEXT_PUBLIC_APP_ENV !== environment) return false;

  if (Capacitor.isNativePlatform()) {
    // iOS and Android follow one rule: a UAT or stage build talking to its own backend.
    const backend = resolveRuntimeBackendUrl();
    return environment === "uat"
      ? backend === "https://api.uat.hushh.ai" || backend === "https://consent-protocol-f2gsa4kfsq-uc.a.run.app"
      : backend === "https://stage.api.hussh.ai";
  }

  if (environment === "uat") return domains.uat.some(host => origin === `https://${host}`);
  return (origin === "https://stage.one.hussh.ai" || origin === "https://stage.one.hussh.si")
    && resolveRuntimeBackendUrl() === "https://stage.api.hussh.ai";
}
