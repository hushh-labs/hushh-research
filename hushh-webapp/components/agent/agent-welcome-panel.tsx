import { CHAT_WELCOME_COPY_CLASSNAME } from "./chat-message-styles";
import { AgentSuggestionList } from "./agent-follow-up-suggestions";

export function AgentPromptSuggestions({
  prompts,
  disabled,
  busy = false,
  disabledReason,
  onPromptSelect,
}: {
  prompts: readonly string[];
  disabled: boolean;
  busy?: boolean;
  disabledReason?: string;
  onPromptSelect: (prompt: string) => void;
}) {
  return (
    <AgentSuggestionList suggestions={prompts} disabled={disabled} busy={busy} disabledReason={disabledReason} layout="starter-grid"
      label="Suggestions" testId="agent-chat-suggestions" onSelect={onPromptSelect} />
  );
}

export function AgentWelcomePanel({
  name,
  prompts,
  disabled,
  busy = false,
  disabledReason,
  onPromptSelect,
}: {
  name: string;
  prompts: readonly string[];
  disabled: boolean;
  busy?: boolean;
  disabledReason?: string;
  onPromptSelect: (prompt: string) => void;
}) {
  return (
    <section className="one-chat-welcome">
      <div className="one-chat-intro">
        <h2 className="max-w-full [overflow-wrap:anywhere]">
          Hi {name}<span aria-hidden="true">,</span>
        </h2>
        <p className="one-chat-question">what’s next?</p>
        <p className={CHAT_WELCOME_COPY_CLASSNAME}>
          {prompts.length ? "Pick one, or just ask." : "Ask One anything."}
        </p>
        <AgentPromptSuggestions
          prompts={prompts}
          disabled={disabled}
          busy={busy}
          disabledReason={disabledReason}
          onPromptSelect={onPromptSelect}
        />
      </div>
      <div aria-hidden="true" className="one-chat-mascot" />
    </section>
  );
}

