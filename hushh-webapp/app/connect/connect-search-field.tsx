import { useId, useRef, type RefObject } from "react";
import { Search, X } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  CONNECT_SEARCH_INPUT_CLASSNAME,
  CONNECT_SEARCH_INPUT_CLEARABLE_CLASSNAME,
  CONNECT_SEARCH_INPUT_PLAIN_CLASSNAME,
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
      <div className="relative">
        <Search aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-[color:var(--app-secondary-label)]" />
        <Input
          ref={ref}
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
            value ? CONNECT_SEARCH_INPUT_CLEARABLE_CLASSNAME : CONNECT_SEARCH_INPUT_PLAIN_CLASSNAME,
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
        {value ? (
          <button
            type="button"
            aria-label="Clear search"
            className="absolute inset-y-0 right-0 z-10 flex size-11 min-h-11 items-center justify-center text-muted-foreground hover:text-foreground"
            onClick={() => {
              onChange("");
              ref.current?.focus();
            }}
          >
            <X aria-hidden="true" className="size-4" />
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
