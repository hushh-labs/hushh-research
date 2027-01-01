import { useId, useRef, type RefObject } from "react";
import { Search, X } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  CONNECT_SEARCH_CLEAR_BUTTON_CLASSNAME,
  CONNECT_SEARCH_ICON_CLASSNAME,
  CONNECT_SEARCH_INPUT_CLASSNAME,
  CONNECT_SEARCH_SHELL_CLASSNAME,
  CONNECT_SEARCH_SHELL_CLEARABLE_CLASSNAME,
  CONNECT_SEARCH_SHELL_PLAIN_CLASSNAME,
  CONNECT_SEARCH_VIEWPORT_CLASSNAME,
} from "./connect-search-layout";

export const CONNECT_SEARCH_MAX_LENGTH = 160;

export function ConnectSearchField({
  label, placeholder, value, onChange, onSubmit, inputRef, voiceControlId,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  voiceControlId?: string;
}) {
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;
  const hintId = useId();
  const atLimit = value.length >= CONNECT_SEARCH_MAX_LENGTH;
  return (
    <div className="min-w-0">
      <div
        data-connect-search-shell=""
        className={cn(
          CONNECT_SEARCH_SHELL_CLASSNAME,
          value
            ? CONNECT_SEARCH_SHELL_CLEARABLE_CLASSNAME
            : CONNECT_SEARCH_SHELL_PLAIN_CLASSNAME,
        )}
        onMouseDown={event => {
          if (event.target === ref.current) return;
          if (event.target instanceof Element && event.target.closest("button")) return;
          event.preventDefault();
          ref.current?.focus();
        }}
      >
        <Search aria-hidden="true" className={CONNECT_SEARCH_ICON_CLASSNAME} />
        <div className={CONNECT_SEARCH_VIEWPORT_CLASSNAME}>
          <Input
            ref={ref}
            data-connect-search-input=""
            type={onSubmit ? "text" : "search"}
            enterKeyHint="search"
            aria-label={label}
            aria-describedby={atLimit ? hintId : undefined}
            data-voice-control-id={voiceControlId}
            placeholder={placeholder}
            value={value}
            maxLength={CONNECT_SEARCH_MAX_LENGTH}
            className={cn(
              CONNECT_SEARCH_INPUT_CLASSNAME,
              "[&::-webkit-search-cancel-button]:hidden",
            )}
            onChange={event => onChange(event.target.value.slice(0, CONNECT_SEARCH_MAX_LENGTH))}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onSubmit?.(event.currentTarget.value.trim());
              event.currentTarget.blur();
            }}
            onFocus={event => {
              const field = event.currentTarget;
              const dismiss = () => field.blur();
              window.addEventListener("touchmove", dismiss, { passive: true, once: true });
              field.addEventListener("blur", () => window.removeEventListener("touchmove", dismiss), { once: true });
            }}
          />
        </div>
        {value ? (
          <button
            type="button"
            aria-label="Clear search"
            className={CONNECT_SEARCH_CLEAR_BUTTON_CLASSNAME}
            onClick={() => {
              onChange("");
              ref.current?.focus();
            }}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        ) : null}
      </div>
      {atLimit ? (
        <p id={hintId} role="status" className="mt-1 px-3 text-[12px] leading-[18px] text-[color:var(--app-secondary-label)]">
          Search is limited to {CONNECT_SEARCH_MAX_LENGTH} characters.
        </p>
      ) : null}
    </div>
  );
}
