"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

interface InputOTPContextValue {
  value: string
  maxLength: number
  activeIndex: number
  isFocused: boolean
  disabled?: boolean
  masked?: boolean
}

const InputOTPContext = React.createContext<InputOTPContextValue | null>(null)

export interface InputOTPProps
  extends Omit<React.ComponentProps<"div">, "onChange"> {
  maxLength: number
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  onComplete?: (value: string) => void
  disabled?: boolean
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"]
  autoComplete?: string
  name?: string
  masked?: boolean
  containerClassName?: string
  pattern?: RegExp
  "aria-label"?: string
}

function InputOTP({
  className,
  containerClassName,
  maxLength,
  value: controlledValue,
  defaultValue = "",
  onChange,
  onComplete,
  disabled = false,
  inputMode = "numeric",
  autoComplete = "one-time-code",
  name,
  masked = false,
  pattern = /^[0-9A-Za-z]*$/,
  "aria-label": ariaLabel = "One-time code",
  children,
  ...props
}: InputOTPProps) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultValue)
  const [isFocused, setIsFocused] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const value = controlledValue !== undefined ? controlledValue : uncontrolled
  const clamped = value.slice(0, maxLength)
  const activeIndex = Math.min(clamped.length, Math.max(0, maxLength - 1))

  const updateValue = React.useCallback(
    (raw: string) => {
      const cleaned = raw.replace(/\s+/g, "").slice(0, maxLength)
      if (!pattern.test(cleaned)) return
      if (controlledValue === undefined) setUncontrolled(cleaned)
      onChange?.(cleaned)
      if (cleaned.length === maxLength) onComplete?.(cleaned)
    },
    [controlledValue, maxLength, onChange, onComplete, pattern]
  )

  const ctx = React.useMemo<InputOTPContextValue>(
    () => ({
      value: clamped,
      maxLength,
      activeIndex,
      isFocused,
      disabled,
      masked,
    }),
    [activeIndex, clamped, disabled, isFocused, masked, maxLength]
  )

  return (
    <InputOTPContext.Provider value={ctx}>
      <div
        data-slot="input-otp"
        onClick={() => {
          if (!disabled) inputRef.current?.focus()
        }}
        className={cn(
          "relative inline-flex items-center gap-2 has-disabled:opacity-50",
          containerClassName
        )}
        {...props}
      >
        <input
          ref={inputRef}
          type={masked ? "password" : "text"}
          name={name}
          value={clamped}
          maxLength={maxLength}
          disabled={disabled}
          inputMode={inputMode}
          autoComplete={autoComplete}
          aria-label={ariaLabel}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onChange={(event) => updateValue(event.target.value)}
          className={cn(
            "absolute inset-0 z-10 h-full w-full cursor-text opacity-0 disabled:cursor-not-allowed",
            className
          )}
        />
        {children}
      </div>
    </InputOTPContext.Provider>
  )
}

function InputOTPGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-otp-group"
      className={cn("flex items-center", className)}
      {...props}
    />
  )
}

function InputOTPSlot({
  index,
  className,
  ...props
}: React.ComponentProps<"div"> & {
  index: number
}) {
  const ctx = React.useContext(InputOTPContext)
  const char = ctx?.value[index] ?? ""
  const isActive = Boolean(ctx?.isFocused && ctx.activeIndex === index)
  const displayChar = char ? (ctx?.masked ? "•" : char) : ""

  return (
    <div
      data-slot="input-otp-slot"
      data-active={isActive}
      className={cn(
        "data-[active=true]:border-ring data-[active=true]:ring-ring/50 aria-invalid:border-destructive border-input dark:bg-input/30 relative flex h-9 w-9 items-center justify-center border-y border-r text-sm font-medium tabular-nums shadow-xs transition-[color,box-shadow,border-color] outline-none first:rounded-l-[var(--app-input-radius)] first:border-l last:rounded-r-[var(--app-input-radius)] data-[active=true]:z-10 data-[active=true]:ring-[3px]",
        className
      )}
      {...props}
    >
      {displayChar}
      {isActive && !char ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-4 w-px animate-pulse bg-foreground" />
        </div>
      ) : null}
    </div>
  )
}

function InputOTPSeparator({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-otp-separator"
      role="separator"
      aria-hidden="true"
      className={cn("text-muted-foreground select-none px-1", className)}
      {...props}
    >
      -
    </div>
  )
}

export { InputOTP, InputOTPGroup, InputOTPSlot, InputOTPSeparator }
