"use client";

import type { ReactNode } from "react";
import { maskPhoneNumberForOtp, DEFAULT_PHONE_COUNTRY_OPTION } from "@/lib/auth/phone-input";
import { CountryPicker, InlineCountryPickerPanel } from "./country-picker";
import type { PhoneVerificationModel } from "./phone-verification-flow";
import { Screen } from "../one-ui/onboarding/Screen";
import { Key } from "../one-ui/onboarding/Key";
import { cx } from "../one-ui/onboarding/cx";
import s from "../one-ui/onboarding/onboarding.module.css";

type Props = {
  model: PhoneVerificationModel;
  helperText: ReactNode;
  submissionBlocked: boolean;
};

/** The shared verification model owns validation, the SMS challenge and stale-session checks. */
export function OnboardingPhone({ model, helperText, submissionBlocked }: Props) {
  const {
    step, busy, submittedPhoneNumber, verificationCode, codeError, phoneNumberError,
    operationError, selectedCountryOption, countryQuery, countryComboboxOpen,
    filteredCountryOptions, localPhoneNumber, mobileNumberLengthRange,
    setCountryComboboxOpen, setCountryQuery, handleCountrySelection,
    handlePhoneNumberChange, handlePhoneNumberPaste, handleStartVerification,
    returnToPhoneNumber, handleSubmit, changeCode,
  } = model;
  const code = step === "code";
  const ready = verificationCode.length === 6;
  const invalid = Boolean(codeError);
  const blocked = busy || submissionBlocked;
  const message = (code ? codeError : phoneNumberError) || operationError;
  const selected = selectedCountryOption ?? DEFAULT_PHONE_COUNTRY_OPTION;

  return (
    <Screen
      first="Enter your"
      word={code ? "code" : "phone number"}
      sub={code ? <>
        Enter the code sent to <b>{maskPhoneNumberForOtp(submittedPhoneNumber)}</b>.<br />
        <button type="button" className={s.plain} disabled={blocked}
          onClick={() => { void handleStartVerification(true); }}>
          Resend code
        </button>
      </> : <span data-figma-phone-helper>{helperText}</span>}
      onSubmit={(event) => {
        if (blocked || countryComboboxOpen || (code && !ready)) {
          event.preventDefault();
          return;
        }
        handleSubmit(event);
      }}
      action={<Key tone={code && !ready ? "pale" : "black"} rises={code}
        type="submit" disabled={blocked || (code && !ready)} aria-busy={busy}
        data-figma-phone-primary={!code || undefined} data-figma-otp-primary={code || undefined}>
        {code ? "Confirm" : "Continue"}
      </Key>}
    >
      {code ? (
        <>
          <div className={s.g}>
            <label className={s.digits} data-otp-cells="true">
              <input id="phone-flow-code" data-voice-control-id="phone-flow-code"
                type="text" autoFocus inputMode="numeric" autoComplete="one-time-code" enterKeyHint="done"
                aria-label="One-time code" aria-invalid={invalid}
                aria-describedby={message ? "phone-flow-code-error" : undefined}
                value={verificationCode} onChange={event => changeCode(event.target.value)} />
              {Array.from({ length: 6 }, (_, i) => (
                <span key={i} aria-hidden="true" className={cx(s.field,
                  verificationCode.length === i ? s.on : invalid && s.lack)}>
                  {verificationCode[i]}
                  {verificationCode.length === i && <span className={s.tick} />}
                </span>
              ))}
            </label>
          </div>
          <p className={cx(s.b, s.mid)}>
            <button type="button" className={cx(s.plain, s.roomy)}
              disabled={blocked} onClick={returnToPhoneNumber}>Use a different number</button>
          </p>
        </>
      ) : (
        <div className={s.g}>
          <div className={cx(s.field, s.tall, s.box, s.phone, Boolean(phoneNumberError) && s.lack)}>
            <CountryPicker inline triggerClassName={s.pick} open={countryComboboxOpen}
              onOpenChange={open => {
                setCountryComboboxOpen(open);
                if (open) setCountryQuery("");
              }} query={countryQuery} onQueryChange={setCountryQuery}
              options={filteredCountryOptions} selected={selected} onSelect={handleCountrySelection} />
            <input id="phone-flow-number" data-voice-control-id="phone-flow-number" type="tel"
              inputMode="tel" autoComplete="tel-national" maxLength={mobileNumberLengthRange.maximum}
              value={localPhoneNumber} aria-invalid={Boolean(phoneNumberError)}
              aria-describedby={message ? "phone-flow-number-error" : undefined}
              onChange={event => handlePhoneNumberChange(event.target.value)}
              onPaste={handlePhoneNumberPaste} placeholder="Phone number" aria-label="Phone number" />
          </div>
          {countryComboboxOpen && <InlineCountryPickerPanel query={countryQuery}
            onQueryChange={setCountryQuery} options={filteredCountryOptions} selected={selected}
            onSelect={handleCountrySelection} onClose={() => setCountryComboboxOpen(false)} />}
        </div>
      )}
      {message && <p role="alert" className={s.alert} id={code ? "phone-flow-code-error" : "phone-flow-number-error"}>{message}</p>}
    </Screen>
  );
}
