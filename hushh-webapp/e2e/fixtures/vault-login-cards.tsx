import { useState } from "react";
import { createRoot } from "react-dom/client";

import {
  SharedLoginOpenView,
  VaultLoginSaveView,
  VaultLoginShareView,
  type SharedLoginOpenViewState,
  type VaultLoginSaveViewState,
  type VaultLoginShareViewState,
} from "../../components/secrets/login-cards/login-card-views";

/**
 * The secure login cards in Chat and in Vault, every value synthetic.
 * `?card=` picks save, share or open; each page stacks every state of that
 * card under a chat bubble, the way a person meets it. No network, no vault.
 */
const card = new URLSearchParams(window.location.search).get("card") || "save";
const noop = () => undefined;
const NOW = Date.parse("2026-12-29T10:00:00Z");
const IN_10 = "2026-12-29T10:09:30Z";
const FAKE_PASSWORD = ["c0rrect", "-horse-", "battery"].join("");

function Bubble({ text }: { text: string }) {
  return (
    <p className="max-w-[85%] self-end rounded-2xl bg-[color:var(--app-neutral-fill)] px-4 py-2.5 text-sm" data-testid="fixture-bubble">
      {text}
    </p>
  );
}

function SaveCard({ state }: { state: VaultLoginSaveViewState }) {
  const [shown, setShown] = useState(false);
  const filled = state.kind === "form" && state.editing;
  return (
    <VaultLoginSaveView
      state={state}
      website={filled ? "netflix.com" : "netflix.com"}
      username={filled ? "manish.sainani.long.address@example.com" : ""}
      password={filled ? FAKE_PASSWORD : ""}
      passwordShown={shown}
      canSave={filled}
      onWebsite={noop} onUsername={noop} onPassword={noop}
      onTogglePassword={() => setShown((value) => !value)}
      onSave={noop} onCancelEdit={noop} onUnlock={noop} onView={noop} onEdit={noop} onUndo={noop} onSaveAgain={noop}
    />
  );
}

const PEOPLE = [
  { id: "u1", name: "Chris Martinez", ready: true },
  { id: "u2", name: "Christina Alexandra Vandenberg-Oyelaran", ready: true },
  { id: "u3", name: "Chriss Lee", ready: false },
];
const LOGINS = [
  { id: "l1", name: "netflix.com", username: "manish@example.com" },
  { id: "l2", name: "a-very-long-subdomain.streaming-service-example.co.uk", username: "family.account@example.com" },
];

function ShareCard({ state }: { state: VaultLoginShareViewState }) {
  const [minutes, setMinutes] = useState(10);
  return (
    <VaultLoginShareView
      state={state}
      query="Chris"
      people={state.kind === "compose" ? PEOPLE : []}
      selectedPersonId="u1"
      logins={LOGINS}
      selectedLoginId="l1"
      minutes={minutes}
      now={NOW}
      onQuery={noop} onSelectPerson={noop} onSelectLogin={noop} onMinutes={setMinutes}
      onSend={noop} onRevoke={noop} onUnlock={noop} onAddLogin={noop}
    />
  );
}

function OpenCard({ state, fromName }: { state: SharedLoginOpenViewState; fromName?: string }) {
  return (
    <SharedLoginOpenView
      state={state}
      label="netflix.com"
      expiresAt={IN_10}
      fromName={fromName ?? null}
      now={NOW}
      onOpen={noop} onUnlock={noop} onHide={noop} onTogglePassword={noop} onCopy={noop} onRevoke={noop}
    />
  );
}

const SAVE_STATES: VaultLoginSaveViewState[] = [
  { kind: "locked" },
  { kind: "form", busy: false, error: null, editing: false },
  { kind: "form", busy: false, error: "Couldn't save. Try again.", editing: true },
  { kind: "saved", name: "netflix.com", username: "manish.sainani.long.address@example.com", busy: false, error: null },
  { kind: "undone", name: "netflix.com" },
  { kind: "expired" },
];
const SHARE_STATES: VaultLoginShareViewState[] = [
  { kind: "locked" },
  { kind: "loading" },
  { kind: "no_logins" },
  { kind: "compose", busy: false, error: null },
  { kind: "sent", recipientName: "Christina Alexandra Vandenberg-Oyelaran", loginName: "netflix.com", expiresAt: IN_10, notified: true, busy: false, error: null },
  { kind: "revoked", recipientName: "Chris Martinez", loginName: "netflix.com" },
  { kind: "expired" },
];
const OPEN_STATES: SharedLoginOpenViewState[] = [
  { kind: "ready" },
  { kind: "locked" },
  { kind: "opening" },
  { kind: "open", fields: { username: "family.account.with.a.long.name@example.com", password: FAKE_PASSWORD, website: "https://netflix.com" }, secondsLeft: 42, passwordShown: false, copied: null },
  { kind: "open", fields: { username: "manish@example.com", password: FAKE_PASSWORD }, secondsLeft: 9, passwordShown: true, copied: "password" },
  { kind: "closed" },
  { kind: "gone", message: "They took this login back." },
  { kind: "sender", status: "active", busy: false, error: null },
  { kind: "sender", status: "opened", busy: false, error: null },
];

function App() {
  return (
    <main className="mx-auto flex w-full max-w-[48rem] flex-col gap-4 px-4 py-6">
      {card === "save" ? (
        <>
          <Bubble text="Save my Netflix login" />
          {SAVE_STATES.map((state, index) => (
            <div key={index} data-testid="fixture-state" data-state={state.kind}><SaveCard state={state} /></div>
          ))}
        </>
      ) : card === "share" ? (
        <>
          <Bubble text="Send my Netflix password to Chris for 10 minutes" />
          {SHARE_STATES.map((state, index) => (
            <div key={index} data-testid="fixture-state" data-state={state.kind}><ShareCard state={state} /></div>
          ))}
        </>
      ) : (
        <>
          {OPEN_STATES.map((state, index) => (
            <div key={index} data-testid="fixture-state" data-state={state.kind}>
              <OpenCard state={state} fromName={index === 0 ? "Christina Alexandra Vandenberg-Oyelaran" : "Manish"} />
            </div>
          ))}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
