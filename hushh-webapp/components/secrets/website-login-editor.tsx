"use client";

import { useState } from "react";
import { Eye, EyeOff } from "@/components/icons";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText, SectionTitle } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { WebsiteLoginInput } from "@/lib/pkm/website-credential";

export function WebsiteLoginEditor({
  initial,
  busy,
  disabled,
  onSave,
  onCancel,
}: {
  initial: WebsiteLoginInput | null;
  busy: boolean;
  disabled: boolean;
  onSave: (input: WebsiteLoginInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState(initial?.label ?? "");
  const [origins, setOrigins] = useState(initial?.boundOrigins.join("\n") ?? "");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [password, setPassword] = useState(initial?.password ?? "");
  const [totpSecret, setTotpSecret] = useState(initial?.totpSecret ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [staySignedInEnabled, setStaySignedInEnabled] = useState(
    initial?.staySignedInEnabled ?? false,
  );
  const [showPassword, setShowPassword] = useState(false);
  const [showTotp, setShowTotp] = useState(false);

  const heading = initial ? "Edit website login" : "Add website login";

  return (
    <SurfaceCard className="p-4 sm:p-5">
      <form
        className="flex flex-col gap-[var(--app-form-section-gap,16px)]"
        aria-label={heading}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || disabled) return;
          void onSave({
            label: label.trim(),
            boundOrigins: origins
              .split(/\r?\n/)
              .map((value) => value.trim())
              .filter(Boolean),
            username,
            password,
            staySignedInEnabled,
            ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {}),
            ...(notes ? { notes } : {}),
          });
        }}
      >
        <div className="space-y-1">
          <SectionTitle>{heading}</SectionTitle>
          <HelperText>
            Encrypted under your vault key on this device. One never sees your password.
          </HelperText>
        </div>

        <fieldset
          disabled={busy || disabled}
          className="flex flex-col gap-[var(--app-form-section-gap,16px)]"
        >
          <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
            <Label htmlFor="website-login-label">Login name</Label>
            <Input
              id="website-login-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="e.g. Brokerage portal"
              required
              maxLength={128}
              autoComplete="off"
            />
          </div>

          <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
            <Label htmlFor="website-login-origins">Approved website origins</Label>
            <Textarea
              id="website-login-origins"
              value={origins}
              onChange={(event) => setOrigins(event.target.value)}
              required
              rows={2}
              maxLength={2048}
              placeholder="https://portal.example.com"
              autoComplete="off"
              aria-describedby="website-login-origin-help"
            />
            <HelperText id="website-login-origin-help">
              One exact HTTPS origin per line. Other domains and embedded forms are blocked.
            </HelperText>
          </div>

          <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
            <Label htmlFor="website-login-username">Username</Label>
            <Input
              id="website-login-username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
              maxLength={1024}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
            />
          </div>

          <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
            <Label htmlFor="website-login-password">Password</Label>
            <div className="relative">
              <Input
                id="website-login-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                maxLength={8192}
                autoComplete="new-password"
                className="pr-10"
              />
              <button
                type="button"
                onClick={() => setShowPassword((current) => !current)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
              >
                {showPassword ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
            <Label htmlFor="website-login-totp">Authenticator setup key (optional)</Label>
            <div className="relative">
              <Input
                id="website-login-totp"
                type={showTotp ? "text" : "password"}
                value={totpSecret}
                onChange={(event) => setTotpSecret(event.target.value)}
                maxLength={512}
                autoComplete="new-password"
                spellCheck={false}
                className="pr-10"
              />
              <button
                type="button"
                onClick={() => setShowTotp((current) => !current)}
                aria-label={showTotp ? "Hide setup key" : "Show setup key"}
                className="absolute right-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
              >
                {showTotp ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
            <HelperText>
              Generates verification codes privately. Passkeys still pause for manual takeover.
            </HelperText>
          </div>

          <div className="flex items-start justify-between gap-3 rounded-[var(--app-card-radius-compact)] bg-[color:var(--app-neutral-fill)]/60 px-3.5 py-3">
            <div className="space-y-0.5">
              <Label htmlFor="website-login-stay-signed-in" className="cursor-pointer font-semibold">
                Stay signed in for this site
              </Label>
              <HelperText>
                Remembers a revocable browser session after you approve sign-in. Passwords always require an Allow tap.
              </HelperText>
            </div>
            <Switch
              id="website-login-stay-signed-in"
              checked={staySignedInEnabled}
              onCheckedChange={setStaySignedInEnabled}
              disabled={busy || disabled}
            />
          </div>

          <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
            <Label htmlFor="website-login-notes">Private notes (optional)</Label>
            <Textarea
              id="website-login-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              rows={2}
              maxLength={4096}
              autoComplete="off"
            />
          </div>
        </fieldset>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="submit"
            size="compact"
            disabled={disabled || busy}
            isLoading={busy}
            data-voice-control-id="website-login-save"
          >
            Save login
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={busy}
            onClick={onCancel}
            data-voice-control-id="website-login-cancel"
          >
            Cancel
          </Button>
        </div>
      </form>
    </SurfaceCard>
  );
}
