/**
 * Curated first-turn prompts for the private-agent workspace.
 *
 * This is intentionally a finite deck rather than model-generated content:
 * it stays useful before any personal information is loaded, cannot imply an
 * unavailable capability, and does not create an analytics or PKM dependency
 * just to render an empty conversation.
 *
 * Every starter is grounded in a One chat tool that works end to end in a
 * typed turn with the vault unlocked, and each one that needs a connector
 * degrades to that connector's existing in-chat connect affordance:
 * - calendar week      -> `calendar_summary` (`calendar.connect` card when not connected)
 * - emails to reply to -> `ask_email_agent` (receipt with "Connect Gmail")
 * - who has access     -> `list_active_grants` + `list_pending_information_requests`
 * - free time          -> `calendar_free_slots`
 * - thank-you draft    -> `open_gmail_email_draft` (draft always opens; sending needs Gmail)
 * - what you remember  -> One's memory packet
 * - mail brief         -> `ask_email_agent` analysis (receipt with "Connect Gmail")
 * - spending, overdue  -> device receipt functions (Connect or Sync card when unavailable)
 *
 * - market quotes/news -> `get_market_quotes` + `get_ticker_news` + `get_cached_stock_verdict`
 * - portfolio import   -> `FinancePortfolioUpload` (PDF/CSV + Plaid) / `show_portfolio_upload`
 * - holdings & health  -> `SavedPortfolio` + `read_portfolio_context` + inline health score
 * - advisor matching   -> `FinanceShareProposal` (`verified_advisor` -> `AdvisorRequestFlow`)
 *
 * Deliberately absent until a tool backs them: Drive reads (never-connected
 * copy is wrong), outbound sharing without explicit recipient confirmation,
 * and location sharing (needs setup and a circle). Connect and setup actions
 * for those live in One's chat onboarding ("What should I help with first?")
 * and the connectors drawer instead.
 */
export type AgentWelcomePrompt = string;

const WELCOME_PROMPT_DECK: readonly (readonly AgentWelcomePrompt[])[] = [
  [
    "How does the world subscribe to me with PCHP?",
    "What can Puppy One run locally on my own device?",
    "Who has access to my information right now?",
  ],
  [
    "What's on my calendar this week?",
    "Which emails need a reply?",
    "Find 30 free minutes tomorrow afternoon",
  ],
  [
    "What do you remember about me?",
    "Draft a thank-you email",
    "Brief me on my mail",
  ],
  [
    "How are US markets moving today?",
    "Check live quotes for AAPL, MSFT, and NVDA",
    "What's the latest news moving NVDA?",
  ],
  [
    "Show my portfolio holdings and health score",
    "Import my brokerage portfolio or link Plaid",
    "Find and recommend a verified financial advisor",
  ],
] as const;

export function getWelcomePromptSetIndex(
  currentIndex: number | null,
  randomValue: number = Math.random(),
): number {
  if (WELCOME_PROMPT_DECK.length < 2 || currentIndex === null) {
    return Math.min(
      WELCOME_PROMPT_DECK.length - 1,
      Math.max(0, Math.floor(randomValue * WELCOME_PROMPT_DECK.length)),
    );
  }

  const normalizedCurrent = Math.min(
    WELCOME_PROMPT_DECK.length - 1,
    Math.max(0, currentIndex),
  );
  const candidate = Math.min(
    WELCOME_PROMPT_DECK.length - 2,
    Math.max(0, Math.floor(randomValue * (WELCOME_PROMPT_DECK.length - 1))),
  );

  return candidate >= normalizedCurrent ? candidate + 1 : candidate;
}

export function getWelcomePrompts(promptSetIndex: number): readonly AgentWelcomePrompt[] {
  return (
    WELCOME_PROMPT_DECK[Math.min(WELCOME_PROMPT_DECK.length - 1, Math.max(0, promptSetIndex))] ??
    WELCOME_PROMPT_DECK[0]!
  );
}

/**
 * Curated Turn-1 prompts shown in Home Chat right after value-first onboarding.
 * Prioritizes grounded prompts matching what the owner connected, filled to 3
 * unique starters strictly from `ALL_WELCOME_PROMPTS`.
 */
export function getPostSetupCuratedPrompts(
  connectedIds: readonly string[],
): readonly AgentWelcomePrompt[] {
  const normalized = new Set(
    connectedIds.map((id) => id.trim().toLowerCase()).filter(Boolean),
  );
  const selected: AgentWelcomePrompt[] = [];
  const pushUnique = (prompt: AgentWelcomePrompt) => {
    if (!selected.includes(prompt) && selected.length < 3) {
      selected.push(prompt);
    }
  };

  if (normalized.has("gmail")) {
    pushUnique("Which emails need a reply?");
  }
  if (normalized.has("calendar")) {
    pushUnique("What's on my calendar this week?");
  }
  if (normalized.has("finance")) {
    pushUnique("Show my portfolio holdings and health score");
  }
  if (normalized.has("contacts")) {
    pushUnique("Who has access to my information right now?");
  }
  if (normalized.has("drive")) {
    pushUnique("What do you remember about me?");
  }

  const defaults: readonly AgentWelcomePrompt[] = [
    "What's on my calendar this week?",
    "Which emails need a reply?",
    "What do you remember about me?",
    "Who has access to my information right now?",
  ];
  for (const fallback of defaults) {
    pushUnique(fallback);
  }
  return selected;
}

/** Every curated starter, for contract tests and docs. */
export const ALL_WELCOME_PROMPTS: readonly AgentWelcomePrompt[] = WELCOME_PROMPT_DECK.flat();
