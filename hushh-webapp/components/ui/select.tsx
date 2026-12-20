"use client"

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import * as React from "react"
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, Search, X } from "@/components/icons"
import { Select as SelectPrimitive } from "radix-ui"

import { useTypographyScope } from "@hushh/morphy/ui/typography-scope"
import { cn } from "@/lib/utils"
import { useNativeNavigationOverlayRef } from "@/lib/capacitor/native-navigation"
import { useNativeOverlayCollisionPadding } from "@/lib/capacitor/native-presentation-regions"
import { nativeOwnedChoicesEnabled } from "@/lib/capacitor/native-presentation-policy"
import { collectImmediateChoices } from "@/lib/capacitor/native-choice-items"
import { NativeChoiceTriggerContext } from "@/lib/capacitor/use-native-owned-choice"
import { NativeChoiceController, type NativeChoiceControl } from "@/lib/capacitor/native-choice-controller"

function Select({
  preferMorphyPopover = false,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Root> & {
  /** Force the inline anchored Morphy popover menu on both mobile and desktop. */
  preferMorphyPopover?: boolean;
}) {
  const interfaceRevision = useInterfaceRevision();
  const { value: authoredValue, onValueChange, open, onOpenChange } = props
  // The trigger/form stays React. Resolve capability for the active interface;
  // authorize each popup on its user intent, after auth/vault restoration.
  const [supportsNativeChoices] = React.useState(() =>
    !preferMorphyPopover &&
    (props.value !== undefined || props.defaultValue !== undefined) &&
    props.open === undefined && props.onOpenChange === undefined && props.defaultOpen !== true && props.dir === undefined &&
    immediateChoices(props.children) !== null)
  const native = !preferMorphyPopover && interfaceRevision >= 0 && nativeOwnedChoicesEnabled() && supportsNativeChoices
  const [localValue, setLocalValue] = React.useState(props.defaultValue ?? "")
  const initialValue = React.useRef(props.defaultValue ?? "")
  const [fallback, setFallback] = React.useState(false)
  const [fallbackOpen, setFallbackOpen] = React.useState(false)
  const [control, setControl] = React.useState<NativeChoiceControl | null>(null)
  const trigger = React.useRef<HTMLButtonElement | null>(null)
  const bindTrigger = React.useCallback((node: HTMLButtonElement | null) => { trigger.current = node }, [])
  const current = React.useRef<NativeChoiceControl | null>(null)
  const value = props.value ?? localValue
  const publish = React.useCallback((next: NativeChoiceControl | null) => {
    current.current = next
    setControl(next)
    if (next?.fallback) { setFallbackOpen(next.presented); setFallback(true) }
  }, [])
  const updateValue = React.useCallback((next: string) => {
    if (next === value) return
    if (authoredValue === undefined) setLocalValue(next)
    onValueChange?.(next)
  }, [authoredValue, value, onValueChange])
  const requestOpen = React.useCallback((open: boolean) => current.current?.requestOpen(open), [])
  React.useLayoutEffect(() => {
    if (!native) return
    const form = props.form ? document.getElementById(props.form) : trigger.current?.form
    if (!(form instanceof HTMLFormElement)) return
    let active = true
    const reset = (event: Event) => {
      // Other reset handlers can still cancel the event after this listener.
      queueMicrotask(() => {
        if (!active || event.defaultPrevented) return
        current.current?.requestOpen(false)
        if (authoredValue === undefined) setLocalValue(initialValue.current)
      })
    }
    form.addEventListener("reset", reset)
    return () => { active = false; form.removeEventListener("reset", reset) }
  }, [native, props.form, authoredValue])
  const eligible = open === undefined && onOpenChange === undefined && props.dir === undefined
  return <NativeChoiceTriggerContext.Provider value={native && !fallback ? { ...control, presented: control?.presented ?? false,
    blocked: control?.blocked ?? false, committed: control !== null, bindTrigger } : null}>
    <SelectPrimitive.Root data-slot="select" {...props}
      value={native ? value : props.value} onValueChange={native ? updateValue : props.onValueChange}
      open={native ? fallback ? open ?? fallbackOpen : false : open}
      onOpenChange={native ? fallback ? next => { setFallbackOpen(next); onOpenChange?.(next) } : requestOpen : onOpenChange}>
      {props.children}
      <NativeChoiceController active={native && !fallback} options={native && eligible ? immediateChoices(props.children) : null}
        value={value} disabled={props.disabled === true} onValueChange={updateValue} publish={publish} trigger={trigger} />
    </SelectPrimitive.Root>
  </NativeChoiceTriggerContext.Provider>
}

function immediateChoices(children: React.ReactNode) {
  return collectImmediateChoices(children, { trigger: SelectTrigger, content: SelectContent, item: SelectItem, group: SelectGroup })
}

function SelectGroup({
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />
}

function SelectValue({
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />
}

function SelectTrigger({
  className,
  size = "default",
  children,
  ref,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
  size?: "sm" | "default"
}) {
  const native = React.useContext(NativeChoiceTriggerContext)
  const bindTrigger = native?.bindTrigger
  const composedRef = React.useCallback((node: HTMLButtonElement | null) => {
    bindTrigger?.(node)
    if (typeof ref === "function") {
      const cleanup = ref(node)
      if (typeof cleanup === "function") return () => {
        bindTrigger?.(null)
        cleanup()
      }
    } else if (ref) ref.current = node
    return undefined
  }, [ref, bindTrigger])
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "border-input data-[placeholder]:text-muted-foreground [&_svg:not([class*='text-'])]:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive dark:bg-input/30 dark:hover:bg-input/50 flex w-fit items-center justify-between gap-2 rounded-[var(--app-input-radius)] border bg-transparent px-3 py-2 text-sm whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-9 data-[size=default]:min-h-9 data-[size=sm]:h-8 data-[size=sm]:min-h-8 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
      ref={composedRef}
      data-native-owned-choice={native?.committed ? native.blocked ? "blocked" : native.presented ? "presented" : "ready" : undefined}
      {...(native && (native.presented || native.blocked) ? { "aria-expanded": native.presented, "aria-haspopup": "dialog" as const,
        "aria-controls": undefined, "data-state": native.presented ? "open" : "closed",
        "aria-busy": native.blocked || undefined } : {})}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDownIcon className="size-4 opacity-50" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
}

const SelectSearchContext = React.createContext<{
  normalizedQuery: string
}>({
  normalizedQuery: "",
})

function extractSelectNodeText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractSelectNodeText).join(" ")
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    if (typeof node.type === "string" && node.type === "svg") return ""
    return extractSelectNodeText(node.props.children)
  }
  return ""
}

function analyzeSelectItems(
  children: React.ReactNode,
  normalizedQuery: string,
  maxIdleCount = 5,
): { total: number; matching: number } {
  let total = 0
  let matching = 0
  const stopOnceThresholdMet = normalizedQuery.length === 0 && Number.isFinite(maxIdleCount)
  const walk = (nodes: React.ReactNode) => {
    React.Children.forEach(nodes, (child) => {
      if (stopOnceThresholdMet && total >= maxIdleCount) return
      if (!React.isValidElement<Record<string, unknown>>(child)) return
      if (child.type === SelectItem) {
        total += 1
        if (!normalizedQuery) {
          matching += 1
        } else {
          const text = String(
            (child.props.textValue as string | undefined) ??
              extractSelectNodeText(child.props.children as React.ReactNode) ??
              (child.props.value as string | undefined) ??
              "",
          ).toLowerCase()
          if (text.includes(normalizedQuery)) matching += 1
        }
        return
      }
      if (child.props && "children" in child.props) {
        walk(child.props.children as React.ReactNode)
      }
    })
  }
  walk(children)
  return { total, matching }
}

function isCoarseTouchPointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  )
}

function SelectContent({
  ref,
  className,
  children,
  position = "popper",
  align = "center",
  collisionPadding,
  searchable = "auto",
  searchPlaceholder = "Search...",
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content> & {
  /** `"auto"` (default) shows the concentric inline search bar whenever >= 5 items exist. */
  searchable?: boolean | "auto"
  searchPlaceholder?: string
}) {
  const typographyScope = useTypographyScope()
  const overlayRef = useNativeNavigationOverlayRef<HTMLDivElement>(ref)
  const nativePadding = useNativeOverlayCollisionPadding(collisionPadding ?? 16)
  const [query, setQuery] = React.useState("")
  const searchInputRef = React.useRef<HTMLInputElement | null>(null)
  const normalizedQuery = query.trim().toLowerCase()
  const { total, matching } = React.useMemo(() => {
    if (!normalizedQuery) {
      if (searchable === true) return { total: 5, matching: 5 }
      if (searchable === false) return { total: 0, matching: 0 }
    }
    return analyzeSelectItems(children, normalizedQuery, 5)
  }, [children, normalizedQuery, searchable])
  const showSearch = searchable === true || (searchable !== false && total >= 5)
  const searchContextValue = React.useMemo(
    () => ({ normalizedQuery: showSearch ? normalizedQuery : "" }),
    [showSearch, normalizedQuery],
  )
  React.useEffect(() => {
    if (!showSearch || isCoarseTouchPointer() || typeof window === "undefined") {
      return
    }
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [showSearch])
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        ref={overlayRef}
        data-slot="select-content"
        data-typography-scope={typographyScope}
        data-searchable={showSearch ? "true" : undefined}
        className={cn(
          typographyScope,
          "bg-popover text-popover-foreground transform-gpu data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-[0.97] data-[state=open]:zoom-in-[0.97] data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 data-[side=bottom]:data-[state=closed]:slide-out-to-top-1 data-[side=left]:data-[state=closed]:slide-out-to-right-1 data-[side=right]:data-[state=closed]:slide-out-to-left-1 data-[side=top]:data-[state=closed]:slide-out-to-bottom-1 data-[state=open]:duration-(--motion-popover-enter-duration) data-[state=closed]:duration-(--motion-popover-exit-duration) data-[state=open]:ease-[cubic-bezier(0.22,1,0.36,1)] data-[state=closed]:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none relative z-(--z-transient) flex max-h-[min(19.5rem,calc(var(--radix-select-content-available-height,19.5rem)-12px))] min-w-[8.75rem] origin-(--radix-select-content-transform-origin) flex-col overflow-hidden rounded-[14px] border border-[color:var(--app-separator)] shadow-md",
          position === "popper" &&
            "min-w-[var(--radix-select-trigger-width)] data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
          className
        )}
        position={position}
        align={align}
        collisionPadding={nativePadding}
        {...props}
      >
        {showSearch ? (
          <div
            data-slot="select-search"
            className="px-1.5 pt-1.5 pb-0.5"
          >
            <div className="flex h-8.5 items-center gap-2 rounded-[8px] border border-[color:var(--app-separator)] bg-black/[0.035] px-2.5 dark:bg-white/[0.055]">
              <Search
                className="text-muted-foreground pointer-events-none size-3.5 shrink-0"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                role="searchbox"
                aria-label={searchPlaceholder}
                value={query}
                placeholder={searchPlaceholder}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Escape" &&
                    event.key !== "ArrowDown" &&
                    event.key !== "ArrowUp" &&
                    event.key !== "Enter" &&
                    event.key !== "Tab"
                  ) {
                    event.stopPropagation()
                  }
                }}
                className="text-foreground placeholder:text-muted-foreground h-full w-full min-w-0 bg-transparent text-[16px] outline-none sm:text-[13px]"
              />
              {query.length > 0 ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("")
                    if (!isCoarseTouchPointer()) {
                      searchInputRef.current?.focus({ preventScroll: true })
                    }
                  }}
                  className="text-muted-foreground hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded-[5px] transition-colors"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {!showSearch ? <SelectScrollUpButton /> : null}
        <SelectPrimitive.Viewport
          onWheel={(event) => event.stopPropagation()}
          onTouchMove={(event) => event.stopPropagation()}
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain p-1.5",
            showSearch && "max-h-60 pt-1",
            position === "popper" &&
              "w-full min-w-0 scroll-my-1.5"
          )}
        >
          <SelectSearchContext.Provider value={searchContextValue}>
            {children}
          </SelectSearchContext.Provider>
          {showSearch && normalizedQuery.length > 0 && matching === 0 ? (
            <div
              data-slot="select-empty"
              className="text-muted-foreground px-2.5 py-3 text-center text-xs select-none"
            >
              No matches found
            </div>
          ) : null}
        </SelectPrimitive.Viewport>
        {!showSearch ? <SelectScrollDownButton /> : null}
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
}

function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn("text-muted-foreground px-2 py-1.5 text-xs", className)}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  const { normalizedQuery } = React.useContext(SelectSearchContext)
  const searchableText = React.useMemo(() => {
    if (!normalizedQuery) return ""
    return String(
      props.textValue ?? extractSelectNodeText(children) ?? props.value ?? "",
    ).toLowerCase()
  }, [normalizedQuery, props.textValue, children, props.value])
  const hiddenBySearch =
    normalizedQuery.length > 0 && !searchableText.includes(normalizedQuery)
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      data-search-hidden={hiddenBySearch ? "true" : undefined}
      hidden={hiddenBySearch || undefined}
      aria-hidden={hiddenBySearch || undefined}
      className={cn(
        "focus:bg-[color-mix(in_srgb,var(--app-accent)_12%,transparent)] focus:text-foreground [&_svg:not([class*='text-'])]:text-muted-foreground relative flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-[8px] py-1.5 pr-8 pl-2.5 text-sm transition-colors duration-[120ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2.5",
        hiddenBySearch && "hidden",
        className
      )}
      {...props}
    >
      <span
        data-slot="select-item-indicator"
        className="absolute right-2.5 flex size-4 items-center justify-center"
      >
        <SelectPrimitive.ItemIndicator>
          {/* `text-current` opts the tick out of the item's
              `[&_svg:not([class*='text-'])]:text-muted-foreground` rule so it
              inherits the row's own colour. On a highlighted row that is
              `accent-foreground`, which keeps the tick legible against the solid
              accent fill instead of leaving muted grey on blue. */}
          <CheckIcon className="size-4 text-current" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  )
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("bg-border pointer-events-none -mx-1 my-1 h-px", className)}
      {...props}
    />
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      {...props}
    >
      <ChevronUpIcon className="size-4" />
    </SelectPrimitive.ScrollUpButton>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      {...props}
    >
      <ChevronDownIcon className="size-4" />
    </SelectPrimitive.ScrollDownButton>
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
