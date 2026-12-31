"use client";

/**
 * Presentational secure login cards: save a login from Chat, send a saved
 * login to a person, and open one sent to you. No data access here; the
 * containers own the vault, the network and every timer that matters for
 * security. Geometry follows the Secrets card: 16 px insets, 12 px section
 * gaps, 44 px controls, the shared flat app-card surface in light and dark.
 * Layout is checked on phone, tablet and laptop widths by
 * e2e/vault-login-cards.layout.spec.ts.
 */

import { useId, type ReactNode } from "react";

import {
  Check,
  Clock,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Pencil,
  Search,
  Send,
  Undo2,
  UserRound,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { LOGIN_SHARE_TIMERS, LOGIN_SHARE_VISIBLE_SECONDS, timeLeftLabel, websiteOriginFrom } from "@/lib/secrets/login-share";

const SURFACE =
  "w-full max-w-[34rem] rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4 text-foreground";
const INSET = "overflow-hidden rounded-xl border border-[color:var(--app-card-border-standard)]";
const FIELD =
  "h-11 w-full min-w-0 rounded-xl border border-[color:var(--app-card-border-standard)] bg-transparent px-3 text-[15px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-[color:var(--app-accent)] focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/25 disabled:opacity-60";
const LABEL = "text-[13px] font-medium text-muted-foreground";
const ICON_BUTTON = "size-11 shrink-0 rounded-full";
const ACTION = "min-h-11 rounded-full px-4";

function CardShell({ testId, icon, title, subtitle, children, tone = "default" }: {
  testId: string;
  icon: ReactNode;
  title: string;
  subtitle?: ReactNode;
  children?: ReactNode;
  tone?: "default" | "success";
}) {
  return (
    <section className={SURFACE} data-testid={testId} aria-label={title}>
      <header className="flex items-start gap-3">
        <span
          aria-hidden
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-full",
            tone === "success"
              ? "bg-[color:var(--app-success-tint)] text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]"
              : "bg-[color:var(--app-neutral-fill)] text-foreground",
          )}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1 pt-0.5">
          <h3 className="text-[15px] font-semibold leading-5">{title}</h3>
          {subtitle ? <p className="mt-0.5 text-[13px] leading-[18px] text-muted-foreground">{subtitle}</p> : null}
        </div>
      </header>
      {children ? <div className="mt-3 space-y-3">{children}</div> : null}
    </section>
  );
}

function ErrorLine({ message }: { message: string | null | undefined }) {
  return message ? (
    <p role="alert" className="text-[13px] leading-[18px] text-[color:var(--app-destructive-deep)] dark:text-[color:var(--app-destructive-bright)]">
      {message}
    </p>
  ) : null;
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 [&>*]:min-w-0">{children}</div>;
}

function PasswordField({ id, value, shown, onChange, onToggle, disabled, autoComplete }: {
  id: string;
  value: string;
  shown: boolean;
  onChange: (value: string) => void;
  onToggle: () => void;
  disabled?: boolean;
  autoComplete: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        className={cn(FIELD, "font-mono tracking-wide")}
        type={shown ? "text" : "password"}
        value={value}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
      <Button
        type="button"
        variant="secondary"
        size="icon"
        className={ICON_BUTTON}
        aria-label={shown ? "Hide password" : "Show password"}
        aria-pressed={shown}
        disabled={disabled}
        onClick={onToggle}
      >
        {shown ? <EyeOff className="size-5" /> : <Eye className="size-5" />}
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Save a login                                                        */
/* ------------------------------------------------------------------ */

export type VaultLoginSaveViewState =
  | { kind: "locked" }
  | { kind: "form"; busy: boolean; error: string | null; editing: boolean }
  /** username is null while Vault is locked: it is read from Vault, never kept on the device. */
  | { kind: "saved"; name: string; username: string | null; busy: boolean; error: string | null }
  | { kind: "undone"; name: string }
  | { kind: "expired" };

export function VaultLoginSaveView({
  state,
  website,
  username,
  password,
  passwordShown,
  canSave,
  saveBlocker = null,
  onWebsite,
  onUsername,
  onPassword,
  onTogglePassword,
  onSave,
  onCancelEdit,
  onUnlock,
  onView,
  onEdit,
  onUndo,
  onSaveAgain,
}: {
  state: VaultLoginSaveViewState;
  website: string;
  username: string;
  password: string;
  passwordShown: boolean;
  canSave: boolean;
  /** Why Save is off and what to do; shown above the button. */
  saveBlocker?: string | null;
  onWebsite: (value: string) => void;
  onUsername: (value: string) => void;
  onPassword: (value: string) => void;
  onTogglePassword: () => void;
  onSave: () => void;
  onCancelEdit: () => void;
  onUnlock: () => void;
  onView: () => void;
  onEdit: () => void;
  onUndo: () => void;
  onSaveAgain: () => void;
}) {
  const id = useId();
  const showBlocker = Boolean(saveBlocker) && !canSave;
  const websiteInvalid = Boolean(website.trim()) && !websiteOriginFrom(website);
  if (state.kind === "expired") {
    return (
      <CardShell testId="vault-login-save-card" icon={<KeyRound className="size-5" />} title="Save a login"
        subtitle="This card is from an earlier chat. Ask One again to save a login." />
    );
  }
  if (state.kind === "locked") {
    return (
      <CardShell testId="vault-login-save-card" icon={<Lock className="size-5" />} title="Save a login"
        subtitle="Unlock your vault to save a login. One never sees your password.">
        <Actions>
          <Button type="button" className={ACTION} onClick={onUnlock}>Unlock to save</Button>
        </Actions>
      </CardShell>
    );
  }
  if (state.kind === "saved") {
    return (
      <CardShell testId="vault-login-save-card" tone="success" icon={<Check className="size-5" />} title="Saved to Vault"
        subtitle="Encrypted on this device. One never saw your password.">
        <div className={cn(INSET, "flex min-h-14 items-center gap-3 px-3 py-2")}>
          <KeyRound aria-hidden className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="break-words text-[15px] font-medium" data-testid="vault-login-saved-name">{state.name}</p>
            <p className="break-words text-[13px] text-muted-foreground">{state.username === null ? "Password saved" : `${state.username || "No username"} · Password saved`}</p>
          </div>
        </div>
        <ErrorLine message={state.error} />
        <Actions>
          <Button type="button" variant="secondary" className={ACTION} disabled={state.busy} onClick={onView}>View</Button>
          <Button type="button" variant="secondary" className={ACTION} disabled={state.busy} onClick={onEdit}>
            <Pencil aria-hidden className="size-4" />Edit
          </Button>
          <Button type="button" variant="plain" className={ACTION} disabled={state.busy} isLoading={state.busy} onClick={onUndo}>
            <Undo2 aria-hidden className="size-4" />Undo
          </Button>
        </Actions>
      </CardShell>
    );
  }
  if (state.kind === "undone") {
    return (
      <CardShell testId="vault-login-save-card" icon={<Undo2 className="size-5" />} title="Not saved"
        subtitle={`The ${state.name} login was removed from Vault.`}>
        <Actions>
          <Button type="button" variant="secondary" className={ACTION} onClick={onSaveAgain}>Save it again</Button>
        </Actions>
      </CardShell>
    );
  }
  return (
    <CardShell testId="vault-login-save-card" icon={<KeyRound className="size-5" />}
      title={state.editing ? "Edit login" : "Save a login"}
      subtitle="Type it here, not in Chat. It's encrypted on this device and One never sees it.">
      <form
        className="space-y-3"
        autoComplete="off"
        onSubmit={(event) => { event.preventDefault(); if (canSave && !state.busy) onSave(); }}
      >
        <div className="space-y-1.5">
          <label htmlFor={`${id}-site`} className={LABEL}>Website</label>
          <input id={`${id}-site`} className={cn(FIELD, "aria-invalid:border-destructive")} inputMode="url" placeholder="netflix.com" value={website}
            autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={state.busy || state.editing}
            aria-invalid={websiteInvalid || undefined} aria-describedby={showBlocker ? `${id}-why` : undefined}
            onChange={(event) => onWebsite(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${id}-user`} className={LABEL}>Username or email</label>
          <input id={`${id}-user`} className={FIELD} value={username} autoComplete="off" autoCapitalize="none"
            autoCorrect="off" spellCheck={false} disabled={state.busy} onChange={(event) => onUsername(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${id}-pass`} className={LABEL}>Password</label>
          <PasswordField id={`${id}-pass`} value={password} shown={passwordShown} onChange={onPassword}
            onToggle={onTogglePassword} disabled={state.busy} autoComplete="new-password" />
        </div>
        <ErrorLine message={state.error} />
        {showBlocker ? (
          <p id={`${id}-why`} role="status" data-testid="vault-login-save-why"
            className="text-[13px] leading-[18px] text-[color:var(--app-destructive-deep)] dark:text-[color:var(--app-destructive-bright)]">
            {saveBlocker}
          </p>
        ) : null}
        <Actions>
          <Button type="submit" className={ACTION} disabled={!canSave || state.busy} isLoading={state.busy}
            aria-describedby={showBlocker ? `${id}-why` : undefined}>
            {state.editing ? "Save changes" : "Save to Vault"}
          </Button>
          {state.editing ? (
            <Button type="button" variant="plain" className={ACTION} disabled={state.busy} onClick={onCancelEdit}>Cancel</Button>
          ) : null}
        </Actions>
      </form>
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Send a login                                                        */
/* ------------------------------------------------------------------ */

export type SharePersonOption = { id: string; name: string; ready: boolean };
export type ShareLoginOption = { id: string; name: string; username?: string };

export type VaultLoginShareViewState =
  | { kind: "locked" }
  | { kind: "loading" }
  | { kind: "no_logins" }
  | { kind: "compose"; busy: boolean; error: string | null }
  | { kind: "sent"; recipientName: string | null; loginName: string; expiresAt: string; notified: boolean; busy: boolean; error: string | null }
  | { kind: "revoked"; recipientName: string | null; loginName: string }
  | { kind: "expired" };

function untilLabel(expiresAt: string): string {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { weekday: "short", hour: "numeric", minute: "2-digit" });
}

export function VaultLoginShareView({
  state,
  query,
  people,
  selectedPersonId,
  logins,
  selectedLoginId,
  minutes,
  now,
  onQuery,
  onSelectPerson,
  onSelectLogin,
  onMinutes,
  onSend,
  onRevoke,
  onUnlock,
  onAddLogin,
}: {
  state: VaultLoginShareViewState;
  query: string;
  people: readonly SharePersonOption[];
  selectedPersonId: string | null;
  logins: readonly ShareLoginOption[];
  selectedLoginId: string | null;
  minutes: number;
  now: number;
  onQuery: (value: string) => void;
  onSelectPerson: (id: string) => void;
  onSelectLogin: (id: string) => void;
  onMinutes: (minutes: number) => void;
  onSend: () => void;
  onRevoke: () => void;
  onUnlock: () => void;
  onAddLogin: () => void;
}) {
  const id = useId();
  if (state.kind === "expired") {
    return (
      <CardShell testId="vault-login-share-card" icon={<Send className="size-5" />} title="Send a login"
        subtitle="This card is from an earlier chat. Ask One again to send a login." />
    );
  }
  if (state.kind === "locked") {
    return (
      <CardShell testId="vault-login-share-card" icon={<Lock className="size-5" />} title="Send a login"
        subtitle="Unlock your vault to pick a login. It's encrypted for that person only.">
        <Actions><Button type="button" className={ACTION} onClick={onUnlock}>Unlock to send</Button></Actions>
      </CardShell>
    );
  }
  if (state.kind === "loading") {
    return (
      <CardShell testId="vault-login-share-card" icon={<Send className="size-5" />} title="Send a login"
        subtitle="Getting your logins and connections ready" />
    );
  }
  if (state.kind === "no_logins") {
    return (
      <CardShell testId="vault-login-share-card" icon={<KeyRound className="size-5" />} title="No logins to send yet"
        subtitle="Save the login to your Vault first, then send it.">
        <Actions><Button type="button" className={ACTION} onClick={onAddLogin}>Save a login</Button></Actions>
      </CardShell>
    );
  }
  if (state.kind === "sent") {
    const left = timeLeftLabel(state.expiresAt, now);
    const expired = left === "Expired";
    return (
      <CardShell testId="vault-login-share-card" tone="success" icon={<Check className="size-5" />}
        title={state.recipientName ? `Sent to ${state.recipientName}` : "Login sent"}
        subtitle={expired ? "The time is up. It can no longer be opened." : "They can open it once, on their device only. Once open, it stays on screen for up to 60 seconds."}>
        <div className={cn(INSET, "flex min-h-14 items-center gap-3 px-3 py-2")}>
          <KeyRound aria-hidden className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="break-words text-[15px] font-medium">{state.loginName}</p>
            <p className="break-words text-[13px] text-muted-foreground" data-testid="vault-login-share-deadline">
              {expired ? "Expired" : `Can open until ${untilLabel(state.expiresAt)} · ${left}`}
            </p>
          </div>
        </div>
        {!state.notified ? (
          <p className="text-[13px] leading-[18px] text-muted-foreground">
            {state.recipientName ? `The chat message to ${state.recipientName} wasn't confirmed.` : "The chat message wasn't confirmed."} They can still open it from Vault, under Shared with you.
          </p>
        ) : null}
        <ErrorLine message={state.error} />
        {!expired ? (
          <Actions>
            <Button type="button" variant="danger" className={ACTION} disabled={state.busy} isLoading={state.busy} onClick={onRevoke}>
              <Undo2 aria-hidden className="size-4" />Take it back
            </Button>
          </Actions>
        ) : null}
      </CardShell>
    );
  }
  if (state.kind === "revoked") {
    return (
      <CardShell testId="vault-login-share-card" icon={<Undo2 className="size-5" />} title="Taken back"
        subtitle={state.recipientName ? `${state.recipientName} can no longer open ${state.loginName}.` : `${state.loginName} can no longer be opened.`} />
    );
  }

  const person = people.find((item) => item.id === selectedPersonId) ?? null;
  const visiblePeople = people.slice(0, 5);
  return (
    <CardShell testId="vault-login-share-card" icon={<Send className="size-5" />} title="Send a login"
      subtitle="Encrypted on this device for one person. One never sees the password.">
      <div className="space-y-1.5">
        <label htmlFor={`${id}-to`} className={LABEL}>To</label>
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input id={`${id}-to`} className={cn(FIELD, "pl-9")} placeholder="Search your connections" value={query}
            autoComplete="off" disabled={state.busy} onChange={(event) => onQuery(event.target.value)} />
        </div>
        <div role="radiogroup" aria-label="Choose a person" className={cn(INSET, "divide-y divide-[color:var(--app-card-border-standard)]")}>
          {visiblePeople.length ? visiblePeople.map((item) => {
            const selected = item.id === selectedPersonId;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={!item.ready || state.busy}
                onClick={() => onSelectPerson(item.id)}
                className={cn(
                  "flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left transition-colors",
                  selected ? "bg-[color:var(--app-accent-tint)]" : "[@media(hover:hover)]:hover:bg-[color:var(--app-neutral-fill)]",
                  !item.ready && "opacity-60",
                )}
              >
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-neutral-fill)] text-[13px] font-semibold">
                  {item.name.trim().charAt(0).toUpperCase() || <UserRound className="size-4" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-[15px]">{item.name}</span>
                  {!item.ready ? (
                    <span className="block break-words text-[12px] text-muted-foreground">Needs to unlock their vault once</span>
                  ) : null}
                </span>
                {selected ? <Check aria-hidden className="size-5 shrink-0 text-[color:var(--app-accent)]" /> : null}
              </button>
            );
          }) : (
            <p className="px-3 py-3 text-[13px] text-muted-foreground">
              {query ? `No connection named "${query}". You can only send to people you're connected with.` : "No connections yet."}
            </p>
          )}
        </div>
      </div>

      <div className="space-y-1.5">
        <label id={`${id}-login-label`} htmlFor={`${id}-login`} className={LABEL}>Login</label>
        <Select
          value={selectedLoginId ?? ""}
          disabled={state.busy}
          onValueChange={onSelectLogin}
        >
          <SelectTrigger
            id={`${id}-login`}
            aria-labelledby={`${id}-login-label`}
            className={cn(FIELD, "data-[size=default]:h-11 data-[size=default]:min-h-11 justify-between text-left")}
          >
            <SelectValue placeholder="Choose a login" />
          </SelectTrigger>
          <SelectContent searchable="auto" searchPlaceholder="Search logins">
            {logins.map((login) => {
              const label = login.username ? `${login.name} · ${login.username}` : login.name;
              return (
                <SelectItem key={login.id} value={login.id} textValue={label}>
                  {label}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </div>

      <fieldset className="space-y-1.5">
        <legend className={cn(LABEL, "mb-1.5")}>They can open it for</legend>
        <div className="flex flex-wrap gap-2">
          {LOGIN_SHARE_TIMERS.map((timer) => (
            <button
              key={timer.minutes}
              type="button"
              aria-pressed={minutes === timer.minutes}
              disabled={state.busy}
              onClick={() => onMinutes(timer.minutes)}
              className={cn(
                "min-h-11 rounded-full border px-4 text-[14px] transition-colors",
                minutes === timer.minutes
                  ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] font-medium text-[color:var(--app-accent)]"
                  : "border-[color:var(--app-card-border-standard)] text-foreground [@media(hover:hover)]:hover:bg-[color:var(--app-neutral-fill)]",
              )}
            >
              {timer.label}
            </button>
          ))}
        </div>
      </fieldset>

      <p className="flex items-start gap-2 text-[13px] leading-[18px] text-muted-foreground">
        <Clock aria-hidden className="mt-px size-4 shrink-0" />
        <span>Opens once, then shows for {LOGIN_SHARE_VISIBLE_SECONDS} seconds and disappears. You can take it back anytime.</span>
      </p>
      <ErrorLine message={state.error} />
      <Actions>
        <Button type="button" className={ACTION} disabled={!person?.ready || !selectedLoginId || state.busy} isLoading={state.busy} onClick={onSend}>
          <Send aria-hidden className="size-4" />{person ? `Send to ${person.name.split(" ")[0]}` : "Send"}
        </Button>
      </Actions>
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Open a login sent to you                                            */
/* ------------------------------------------------------------------ */

export type SharedLoginFieldsView = { username: string; password: string; website?: string };

export type SharedLoginOpenViewState =
  | { kind: "ready" }
  | { kind: "locked" }
  | { kind: "opening" }
  | { kind: "open"; fields: SharedLoginFieldsView; secondsLeft: number; passwordShown: boolean; copied: "username" | "password" | null }
  | { kind: "closed" }
  | { kind: "gone"; message: string }
  | { kind: "sender"; status: "active" | "opened" | "revoked" | "expired"; busy: boolean; error: string | null };

export function SharedLoginOpenView({
  state,
  label,
  expiresAt,
  fromName,
  now,
  onOpen,
  onUnlock,
  onHide,
  onTogglePassword,
  onCopy,
  onRevoke,
}: {
  state: SharedLoginOpenViewState;
  label: string;
  expiresAt: string;
  fromName?: string | null;
  now: number;
  onOpen: () => void;
  onUnlock: () => void;
  onHide: () => void;
  onTogglePassword: () => void;
  onCopy: (field: "username" | "password") => void;
  onRevoke: () => void;
}) {
  const left = timeLeftLabel(expiresAt, now);
  if (state.kind === "sender") {
    const status = state.status === "active" && left === "Expired" ? "expired" : state.status;
    const subtitle = {
      active: `They can open it once · ${left}`,
      opened: "They opened it. It can't be opened again.",
      revoked: "You took it back.",
      expired: "The time is up. It can no longer be opened.",
    }[status];
    return (
      <CardShell testId="shared-login-card" icon={<KeyRound className="size-5" />} title={`You sent ${label}`} subtitle={subtitle}>
        <ErrorLine message={state.error} />
        {status === "active" ? (
          <Actions>
            <Button type="button" variant="danger" className={ACTION} disabled={state.busy} isLoading={state.busy} onClick={onRevoke}>
              <Undo2 aria-hidden className="size-4" />Take it back
            </Button>
          </Actions>
        ) : null}
      </CardShell>
    );
  }
  const title = fromName ? `${fromName} sent you a login` : "A login was shared with you";
  if (state.kind === "gone" || state.kind === "closed" || left === "Expired" && state.kind !== "open") {
    const message = state.kind === "gone" ? state.message
      : state.kind === "closed" ? "You've opened this login. It can't be opened again."
        : "The time is up. Ask them to send it again.";
    return <CardShell testId="shared-login-card" icon={<Clock className="size-5" />} title={label} subtitle={message} />;
  }
  if (state.kind === "open") {
    return (
      <CardShell testId="shared-login-card" icon={<KeyRound className="size-5" />} title={label}
        subtitle={<span aria-live="polite">Hides in {state.secondsLeft}s or when you leave this screen.</span>}>
        <div className={cn(INSET, "divide-y divide-[color:var(--app-card-border-standard)]")}>
          <div className="flex min-h-14 items-center gap-2 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-[12px] text-muted-foreground">Username</p>
              <p className="break-all text-[15px]" data-testid="shared-login-username">{state.fields.username || "None"}</p>
            </div>
            {state.fields.username ? (
              <Button type="button" variant="secondary" size="icon" className={ICON_BUTTON} aria-label="Copy username" onClick={() => onCopy("username")}>
                {state.copied === "username" ? <Check className="size-5" /> : <Copy className="size-5" />}
              </Button>
            ) : null}
          </div>
          <div className="flex min-h-14 items-center gap-2 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-[12px] text-muted-foreground">Password</p>
              <p className="break-all font-mono text-[15px] tracking-wide" data-testid="shared-login-password">
                {state.passwordShown ? state.fields.password : "•".repeat(Math.min(12, Math.max(8, state.fields.password.length)))}
              </p>
            </div>
            <Button type="button" variant="secondary" size="icon" className={ICON_BUTTON}
              aria-label={state.passwordShown ? "Hide password" : "Show password"} aria-pressed={state.passwordShown} onClick={onTogglePassword}>
              {state.passwordShown ? <EyeOff className="size-5" /> : <Eye className="size-5" />}
            </Button>
            <Button type="button" variant="secondary" size="icon" className={ICON_BUTTON} aria-label="Copy password" onClick={() => onCopy("password")}>
              {state.copied === "password" ? <Check className="size-5" /> : <Copy className="size-5" />}
            </Button>
          </div>
          {state.fields.website ? (
            <div className="px-3 py-2.5">
              <p className="text-[12px] text-muted-foreground">Website</p>
              <p className="break-all text-[15px]">{state.fields.website.replace(/^https:\/\//, "")}</p>
            </div>
          ) : null}
        </div>
        <Actions>
          <Button type="button" variant="secondary" className={ACTION} onClick={onHide}>Done</Button>
        </Actions>
      </CardShell>
    );
  }
  return (
    <CardShell testId="shared-login-card" icon={<KeyRound className="size-5" />} title={title}
      subtitle={<>{label} · <span data-testid="shared-login-time-left">{left}</span></>}>
      <p className="text-[13px] leading-[18px] text-muted-foreground">
        It opens once, on this device, and shows for {LOGIN_SHARE_VISIBLE_SECONDS} seconds.
      </p>
      <Actions>
        {state.kind === "locked" ? (
          <Button type="button" className={ACTION} onClick={onUnlock}><Lock aria-hidden className="size-4" />Unlock to open</Button>
        ) : (
          <Button type="button" className={ACTION} disabled={state.kind === "opening"} isLoading={state.kind === "opening"} onClick={onOpen}>
            Open login
          </Button>
        )}
      </Actions>
    </CardShell>
  );
}
