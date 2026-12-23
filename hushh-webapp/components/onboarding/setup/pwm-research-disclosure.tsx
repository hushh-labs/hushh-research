import { resolveAppEnvironment } from "@/lib/app-env";

/**
 * What setup says about the public lookup, directly above its final action.
 * The lookup is on by default except where it needs a separate opt-in (UAT),
 * so the two notices differ. The opt-in screen names every service that
 * receives the search terms before anyone turns it on.
 */
export function setupResearchDisclosure(): { summary: string; detail: string } {
  return resolveAppEnvironment() === "uat"
    ? {
        summary: "Looking you up on the public web is off until you turn it on.",
        detail:
          "You can turn it on in Profile. Before you choose, it shows which services receive your search terms and how findings are kept.",
      }
    : {
        summary:
          "After setup, One looks up public information about you and emails you when it is ready.",
        detail:
          "You review everything before it is saved. You can turn off the lookup or the email anytime in Profile.",
      };
}

export const PWM_AZURE_RESEARCH_DISCLOSURE =
  "Public research for your Personal World Model is off until you turn it on there. If you do, GPT-5 mini on Microsoft Azure AI plans searches and prepares your draft from public pages. Bing receives search terms that can include your name and verified email or phone outside Azure's compliance and data residency boundary. You review findings before anything is saved, and can turn research and ready email off anytime.";

export const PWM_TAVILY_RESEARCH_DISCLOSURE =
  "Turning this on lets GPT-5 mini on Microsoft Azure AI prepare findings from public pages using Tavily Search. Tavily receives search terms that can include your name and verified email or phone, and may retain and use them to improve its services. Findings stay encrypted for your review until you discard them or delete your account. Only details you accept become confirmed by you. You can turn research and ready email off anytime.";

export function usesAzurePwm(provider: string | null | undefined) {
  return provider === "azure_openai_web_search" || provider === "azure_openai_tavily";
}

export function pwmProviderDisclosure(provider: string | null | undefined) {
  return provider === "azure_openai_tavily"
    ? PWM_TAVILY_RESEARCH_DISCLOSURE
    : PWM_AZURE_RESEARCH_DISCLOSURE;
}
