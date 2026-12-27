"use client"

import * as React from "react"
import { XIcon } from "@/components/icons"
import { Dialog as SheetPrimitive } from "radix-ui"

import { useTypographyScope } from "@hushh/morphy/ui/typography-scope"
import { cn } from "@/lib/utils"
import { useNativeNavigationOverlayRef } from "@/lib/capacitor/native-navigation"
import {
  createPointerVelocityTracker,
  runCompositorTransformSpring,
  SPRING_PRESETS,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring"

type SheetRootProps = React.ComponentProps<typeof SheetPrimitive.Root>

type SheetContextValue = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const SheetContext = React.createContext<SheetContextValue | null>(null)

function Sheet({
  modal = false,
  open: controlledOpen,
  defaultOpen,
  onOpenChange,
  ...props
}: SheetRootProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false)
  const isControlled = typeof controlledOpen === "boolean"
  const open = isControlled ? controlledOpen : uncontrolledOpen

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) {
        setUncontrolledOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [isControlled, onOpenChange],
  )

  return (
    <SheetContext.Provider value={{ open, onOpenChange: handleOpenChange }}>
      <SheetPrimitive.Root
        data-slot="sheet"
        modal={modal}
        open={open}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </SheetContext.Provider>
  )
}

function SheetTrigger({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

// A sheet from the top or bottom rises like a modal route, on the same springs.
// Side sheets keep the shared side pane timing their body and scrim also read.
const MODAL_SHEET_MOTION_CLASS =
  "[--motion-sheet-enter-duration:var(--morphy-spring-route-modal-duration)] [--motion-sheet-enter-ease:var(--morphy-spring-route-modal-ease)] [--motion-sheet-exit-duration:var(--morphy-spring-route-pop-duration)] [--motion-sheet-exit-ease:var(--morphy-spring-route-pop-ease)]"

function SheetOverlay({
  className,
  ref,
  nativeLayer,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay> & { nativeLayer?: string }) {
  const overlayRef = useNativeNavigationOverlayRef(ref, true, nativeLayer)
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        // Blur/scrim rides the Radix overlay lifecycle so it fades OUT on close.
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-(--z-sheet-overlay) touch-none bg-[color:var(--app-scrim-color)] [backdrop-filter:var(--app-scrim-filter)] [-webkit-backdrop-filter:var(--app-scrim-filter)] data-[state=closed]:duration-(--motion-sheet-exit-duration) data-[state=closed]:ease-(--motion-sheet-exit-ease) data-[state=open]:duration-(--motion-sheet-enter-duration) data-[state=open]:ease-(--motion-sheet-enter-ease)",
        className
      )}
      {...props}
      ref={overlayRef}
    />
  )
}

/**
 * The pointer handlers that make an element behave as the sheet's grabber.
 *
 * Exposed through context so a sheet whose header ALREADY carries a grabber --
 * or something standing in for one, like a slide indicator -- can be dragged
 * by that row instead of stacking a second 44px handle above it. Attach all
 * four to the SAME element: the drag takes pointer capture on the element it
 * started from and releases it on the same one.
 */
type SheetDragHandleProps = {
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void
}

const SheetDragHandleContext = React.createContext<SheetDragHandleProps | null>(
  null,
)

/** Null unless the surrounding sheet is a draggable bottom sheet. */
function useSheetDragHandle(): SheetDragHandleProps | null {
  return React.useContext(SheetDragHandleContext)
}

type SheetContentProps =
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Content> & {
    side?: "top" | "right" | "bottom" | "left"
    /** Authored owner, only for a native control belonging to this layer. */
    nativeLayer?: string
    /** Opt-in side frame: chrome stays stationary while its authored body moves. */
    stationaryChrome?: boolean
    showCloseButton?: boolean
    /** Override only the close button when the host screen owns its exit. */
    onCloseButtonClick?: () => void
    /**
     * Enables the native-style downward drag dismissal used by mobile bottom
     * sheets. Bottom sheets opt in by default; other sides are unaffected.
     */
    dragDismiss?: boolean
    /**
     * Lets a downward drag that starts anywhere in the sheet body dismiss it.
     *
     * On by default, because most sheets ARE their own scroll box: the drag
     * only engages once that box is already scrolled to the top, so it cannot
     * steal a scroll. A sheet that is a fixed frame with its own inner
     * scroller has no such guard -- the outer surface never scrolls, so its
     * `scrollTop` is permanently 0 and every downward drag inside the body
     * would engage and `preventDefault()` the scroll it was trying to make.
     * Those sheets pass `false` and keep the handle as the only drag surface.
     */
    contentDragDismiss?: boolean
    /** Renders the accessible drag affordance above a draggable bottom sheet. */
    showDragHandle?: boolean
    /** Optional surface-specific scrim treatment for a semantic app sheet. */
    overlayClassName?: string
    /** Explicit presentation refs for an app-owned side-sheet gesture. */
    contentRef?: React.RefCallback<HTMLDivElement>
    overlayRef?: React.Ref<HTMLDivElement>
    /**
     * Renders the full-screen scrim behind the sheet. On by default, because a
     * sheet normally IS the whole task and everything behind it should be
     * inert.
     *
     * A sheet anchored to a live surface is the exception, and it is not a
     * cosmetic one: the scrim is `fixed inset-0 z-(--z-sheet-overlay) touch-none`, so it
     * covers -- and swallows every tap on -- anything the host screen keeps
     * on top, no matter how the host layers it. On the Location map that meant
     * the close X, Locate and Check-in controls stayed fully visible through a
     * 22%-black blur and did nothing when pressed, which reads to anyone
     * holding the phone as "the cross is broken". Such a sheet passes
     * `showOverlay={false}` (with `modal={false}`) so the surface behind it
     * stays both readable and operable.
     */
    showOverlay?: boolean
    portalContainer?: HTMLElement | null
  }

function SheetContent(
  {
    className,
    children,
    side = "right",
    showCloseButton = true,
    onCloseButtonClick,
    showOverlay = true,
    portalContainer,
    dragDismiss = true,
    contentDragDismiss = true,
    showDragHandle,
    overlayClassName,
    contentRef,
    overlayRef,
    nativeLayer,
    stationaryChrome = false,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    ...props
  }: SheetContentProps,
) {
  const typographyScope = useTypographyScope()
  const sheet = React.useContext(SheetContext)
  const {
    setSheetContentRef,
    onHandlePointerDown,
    onHandlePointerMove,
    onHandlePointerEnd,
    onContentPointerDown,
    onContentPointerMove,
    onContentPointerEnd,
  } = useBottomSheetDragDismiss({
    enabled: side === "bottom" && dragDismiss,
    open: sheet?.open ?? false,
    onOpenChange: sheet?.onOpenChange ?? (() => undefined),
  })
  const composedContentRef = React.useCallback((node: HTMLDivElement | null) => {
    setSheetContentRef(node)
    contentRef?.(node)
  }, [setSheetContentRef, contentRef])
  const nativeContentRef = useNativeNavigationOverlayRef(composedContentRef, showOverlay, nativeLayer)
  const isModalSheet = side === "top" || side === "bottom"
  const shouldShowDragHandle =
    side === "bottom" && dragDismiss && (showDragHandle ?? true)
  const dragEnabled = side === "bottom" && dragDismiss
  const dragHandleProps = React.useMemo<SheetDragHandleProps | null>(
    () =>
      dragEnabled
        ? {
            onPointerDown: onHandlePointerDown,
            onPointerMove: onHandlePointerMove,
            onPointerUp: onHandlePointerEnd,
            onPointerCancel: onHandlePointerEnd,
          }
        : null,
    [dragEnabled, onHandlePointerDown, onHandlePointerMove, onHandlePointerEnd],
  )

  return (
    <SheetPortal container={portalContainer}>
      {showOverlay ? <SheetOverlay ref={overlayRef} className={cn(isModalSheet && MODAL_SHEET_MOTION_CLASS, overlayClassName)} nativeLayer={nativeLayer} /> : null}
      <SheetPrimitive.Content
        ref={nativeContentRef}
        data-slot="sheet-content"
        data-typography-scope={typographyScope}
        data-sheet-side={side}
        data-stationary-side-frame={stationaryChrome && (side === "left" || side === "right") ? side : undefined}
        className={cn(
          typographyScope,
          "data-[state=open]:animate-in data-[state=closed]:animate-out fixed z-(--z-sheet) flex flex-col gap-4 border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-feature)] outline-none focus:outline-none transform-gpu data-[state=closed]:duration-(--motion-sheet-exit-duration) data-[state=closed]:ease-(--motion-sheet-exit-ease) data-[state=open]:duration-(--motion-sheet-enter-duration) data-[state=open]:ease-(--motion-sheet-enter-ease) motion-reduce:animate-none",
          isModalSheet && MODAL_SHEET_MOTION_CLASS,
          // A full-height side sheet reaches the top of the window; on the
          // phone that is under the status bar and the Dynamic Island unless
          // it pads by the safe area (0 on the web, so nothing changes there).
          // Measured on the iPhone: the MCP connections title and its close
          // control sat at y = 15 pt, under the clock and the battery.
          side === "right" &&
            "data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right inset-y-0 right-0 h-full w-3/4 border-l pt-[var(--app-safe-area-top-effective,0px)] pb-[var(--app-safe-area-bottom-effective,0px)] sm:max-w-sm sm:rounded-l-[var(--app-card-radius-feature)]",
          side === "left" &&
            "data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left inset-y-0 left-0 h-full w-3/4 border-r pt-[var(--app-safe-area-top-effective,0px)] pb-[var(--app-safe-area-bottom-effective,0px)] sm:max-w-sm sm:rounded-r-[var(--app-card-radius-feature)]",
          side === "top" &&
            "data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top inset-x-0 top-0 h-auto border-b pt-[var(--app-safe-area-top-effective,0px)] rounded-b-[var(--app-card-radius-feature)]",
          // bottom sheet lifts above the on-screen keyboard by --kb-height
          // (KeyboardInsetManager; 0 on desktop → inert), max-h shrinks to match.
          side === "bottom" &&
            "data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom inset-x-0 bottom-[var(--kb-height,0px)] h-auto max-h-[calc(85dvh-var(--kb-height,0px))] overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] border-t rounded-t-[var(--app-card-radius-feature)]",
          className
        )}
        onPointerDown={(event) => {
          if (contentDragDismiss) onContentPointerDown(event)
          onPointerDown?.(event)
        }}
        onPointerMove={(event) => {
          if (contentDragDismiss) onContentPointerMove(event)
          onPointerMove?.(event)
        }}
        onPointerUp={(event) => {
          if (contentDragDismiss) onContentPointerEnd(event)
          onPointerUp?.(event)
        }}
        onPointerCancel={(event) => {
          if (contentDragDismiss) onContentPointerEnd(event)
          onPointerCancel?.(event)
        }}
        {...props}
      >
        {shouldShowDragHandle ? (
          <div
            data-slot="sheet-drag-handle"
            className="sticky top-0 z-[5] flex h-11 shrink-0 touch-none select-none items-center justify-center bg-transparent outline-none focus:outline-none focus-visible:outline-none [&:focus-visible>span]:ring-2 [&:focus-visible>span]:ring-[color:var(--app-focus-ring)] [&:focus-visible>span]:ring-offset-2 sm:hidden"
            role="button"
            tabIndex={0}
            aria-label="Drag down to close"
            onPointerDown={onHandlePointerDown}
            onPointerMove={onHandlePointerMove}
            onPointerUp={onHandlePointerEnd}
            onPointerCancel={onHandlePointerEnd}
            onKeyDown={(event) => {
              if (event.defaultPrevented) return
              if (event.key === "Escape" || event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                sheet?.onOpenChange(false)
              }
            }}
          >
            <span
              className="h-1 w-9 rounded-full bg-foreground/20 dark:bg-white/25"
              aria-hidden="true"
            />
          </div>
        ) : null}
        <SheetDragHandleContext.Provider value={dragHandleProps}>
          {children}
        </SheetDragHandleContext.Provider>
        {/*
          The visible circle stays exactly 32px (p-2 + size-4) so no sheet
          changes appearance. `after:-inset-1.5` extends only the HIT region to
          44x44, the platform minimum -- at 32px in a screen corner, next to a
          drag-dismiss region, this was a genuinely hard target to hit on a
          phone, and a close button that needs two or three tries is
          indistinguishable from one that does not work.

          `z-10` finishes that job. The 44px hit region reaches up to y=10,
          and the drag handle above it is a full-width `z-[5] touch-none` band
          occupying y=0..44 -- so on every bottom sheet that shows both, the
          handle was painted over three quarters of the close target and
          swallowed its taps. Sitting the close button above the handle leaves
          the handle draggable everywhere except the corner it never owned.
        */}
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            onClick={onCloseButtonClick ? (event) => {
              event.preventDefault()
              onCloseButtonClick()
            } : undefined}
            className={cn(
              "ring-offset-background focus-visible:ring-ring absolute right-4 z-10 rounded-full border border-transparent bg-foreground/[0.06] p-2 text-[color:var(--app-secondary-label)] transition-[background-color,color] duration-150 after:absolute after:-inset-1.5 after:content-[''] hover:bg-foreground/[0.11] hover:text-[color:var(--app-label)] focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none dark:bg-white/[0.09] dark:hover:bg-white/[0.14]",
              // Absolute against the sheet's box, so the padding above does
              // not move it: a sheet that reaches the top of the window keeps
              // its close control below the status bar (bottom sheets start
              // mid-screen and keep the plain offset).
              side === "bottom"
                ? "top-3.5"
                : "top-[calc(1rem+var(--app-safe-area-top-effective,0px))]"
            )}
          >
            <XIcon className="size-4" />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPortal>
  )
}

SheetContent.displayName = SheetPrimitive.Content.displayName

type BottomSheetDragState = {
  pointerId: number
  startY: number
  /** Where the sheet already sat when a grab caught it mid-flight. */
  offset: number
  /** The press that started this, so a bubbled copy does not start another. */
  press: Event
  velocity: ReturnType<typeof createPointerVelocityTracker>
  fromContent?: boolean
  interrupted?: boolean
  engaged: boolean
}

/**
 * Keeps the physical bottom-sheet contract next to the shadcn primitive.
 * The thresholds and transform lifecycle match the proven Search Console
 * mobile sheet: small moves remain taps, content can dismiss only from its
 * scroll origin, and a cancelled pull settles without replaying the entry keyframe.
 */
/* Off-screen within two pixels counts as gone: the last stretch of a critically
 * damped spring is invisible and would only hold the scrim back. */
const DISMISS_SPRING = { ...SPRING_PRESETS.routePop, restDelta: 2, restSpeed: 80 }
const SETTLE_SPRING = { ...SPRING_PRESETS.routeModal, restDelta: 0.5, restSpeed: 10 }

function startDragVelocity(event: React.PointerEvent) {
  const tracker = createPointerVelocityTracker()
  tracker.reset(event.clientY, event.timeStamp)
  return tracker
}

function useBottomSheetDragDismiss({
  enabled,
  open,
  onOpenChange,
}: {
  enabled: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const sheetContentRef = React.useRef<HTMLDivElement | null>(null)
  const dragRef = React.useRef<BottomSheetDragState | null>(null)
  const settlementRef = React.useRef<number | null>(null)
  const springRef = React.useRef<SpringDriverHandle | null>(null)
  const generationRef = React.useRef(0)
  const previouslyEnabledRef = React.useRef(false)
  const cancelSettlement = React.useCallback(() => {
    generationRef.current += 1
    if (settlementRef.current !== null) window.clearTimeout(settlementRef.current)
    settlementRef.current = null
    // Commits where the sheet is drawn, so a new grab continues from there.
    const spring = springRef.current
    springRef.current = null
    spring?.cancel()
    return spring?.getState().value ?? 0
  }, [])
  const setSheetContentRef = React.useCallback((node: HTMLDivElement | null) => {
    sheetContentRef.current = node
  }, [])

  React.useLayoutEffect(() => {
    const cleanup = () => {
      cancelSettlement()
    }
    cleanup()
    dragRef.current = null
    const previouslyEnabled = previouslyEnabledRef.current
    previouslyEnabledRef.current = enabled
    // Disabled bottom-sheet logic cannot erase a side drawer's owned drag.
    if (!enabled && !previouslyEnabled) return cleanup
    const surface = sheetContentRef.current
    if (!surface) return
    surface.style.transform = ""
    surface.style.transition = ""
    surface.style.animation = ""
    surface.style.willChange = ""
    return cleanup
  }, [enabled, open, cancelSettlement])

  const finishDrag = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      const surface = sheetContentRef.current
      if (drag && drag.pointerId !== event.pointerId) return
      dragRef.current = null
      if (!enabled || !drag || !surface) return

      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // Pointer capture is best-effort on embedded and native web views.
      }

      if (!drag.engaged && !drag.interrupted) return

      const distance = Math.max(0, event.clientY - drag.startY)
      const velocity = drag.velocity.velocityPxPerSec(event.timeStamp)
      const cancelled = event.type === "pointercancel" || event.type === "lostpointercapture"
      cancelSettlement()
      const generation = generationRef.current
      const height = Math.max(surface.offsetHeight, distance)
      const spring = (
        from: number,
        to: number,
        options: typeof DISMISS_SPRING | typeof SETTLE_SPRING,
        initialVelocity: number,
        done: () => void,
      ) => {
        surface.style.transition = "none"
        let finished = false
        const handle = runCompositorTransformSpring({
          element: surface,
          from,
          to,
          options: { ...options, initialVelocity },
          // The far end stays relative, so a sheet that resizes stays hidden.
          formatTransform: (value) =>
            to > 0 && value >= to
              ? "translate3d(0, 100%, 0)"
              : `translate3d(0, ${Math.max(0, value)}px, 0)`,
          onComplete: () => {
            finished = true
            springRef.current = null
            if (generationRef.current === generation) done()
          },
        })
        if (!finished) springRef.current = handle
      }
      const settle = (from: number, initialVelocity: number) =>
        spring(from, 0, SETTLE_SPRING, initialVelocity, () => {
          surface.style.transform = ""
          surface.style.transition = ""
          surface.style.willChange = ""
          // Preserve the settled open state rather than replaying the entry animation.
          surface.style.animation = "none"
        })
      if (!cancelled && (distance > 96 || velocity > 500)) {
        // Keep the direct transform until Radix begins its close lifecycle.
        // Clearing it first lets the completed entry animation flash back in.
        spring(distance, height, DISMISS_SPRING, Math.max(0, velocity), () => {
          onOpenChange(false)
          // A controlled owner can refuse close while a decision is in flight.
          // A newer gesture or lifecycle invalidates this recovery callback.
          settlementRef.current = window.setTimeout(() => {
            settlementRef.current = null
            if (
              generationRef.current === generation &&
              surface.isConnected &&
              surface.getAttribute("data-state") === "open" &&
              !dragRef.current
            ) {
              settle(height, 0)
            }
          }, 150)
        })
        return
      }
      settle(distance, cancelled ? 0 : velocity)
    },
    [enabled, onOpenChange, cancelSettlement],
  )

  // A nested sheet portals out of this one's DOM, yet React still bubbles its
  // pointer events up through this sheet's handlers. A drag belongs only to the
  // sheet whose own DOM it started in, so dragging an inner sheet never moves
  // or dismisses the sheet underneath it.
  const ownsPointer = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) =>
      event.target instanceof Node &&
      !!sheetContentRef.current?.contains(event.target),
    [],
  )

  const onHandlePointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!enabled || !open || event.button !== 0 || !ownsPointer(event)) return
      const interrupted = settlementRef.current !== null || springRef.current !== null
      const offset = cancelSettlement()
      dragRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY - offset,
        offset,
        press: event.nativeEvent,
        velocity: startDragVelocity(event),
        engaged: false,
        interrupted,
      }
    },
    [enabled, open, cancelSettlement, ownsPointer],
  )

  const onHandlePointerMove = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      const surface = sheetContentRef.current
      if (!enabled || !drag || !surface || drag.pointerId !== event.pointerId) return

      const delta = Math.max(0, event.clientY - drag.startY)
      if (!drag.engaged) {
        if (delta < 4) return
        drag.engaged = true
        surface.style.animation = "none"
        surface.style.transition = "none"
        surface.style.willChange = "transform"
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
          // Pointer capture is best-effort on embedded and native web views.
        }
      }

      drag.velocity.push(event.clientY, event.timeStamp)
      surface.style.transform = `translate3d(0, ${delta}px, 0)`
    },
    [enabled],
  )

  const onContentPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!enabled || !open || event.button !== 0 || dragRef.current?.engaged || !ownsPointer(event)) return
      // The handle sits inside the sheet body and has already taken this press.
      if (dragRef.current?.press === event.nativeEvent) return
      const interrupted = settlementRef.current !== null || springRef.current !== null
      const offset = cancelSettlement()
      dragRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY - offset,
        offset,
        press: event.nativeEvent,
        velocity: startDragVelocity(event),
        fromContent: true,
        interrupted,
        engaged: false,
      }
    },
    [enabled, open, cancelSettlement, ownsPointer],
  )

  const onContentPointerMove = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      const surface = sheetContentRef.current
      if (!enabled || !drag || !surface || !drag.fromContent || drag.pointerId !== event.pointerId) return

      if (!drag.engaged) {
        const movedDown = event.clientY - drag.startY
        if (surface.scrollTop <= 0 && movedDown > 6) {
          drag.engaged = true
          drag.startY = event.clientY - drag.offset
          surface.style.animation = "none"
          surface.style.transition = "none"
          surface.style.willChange = "transform"
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // Pointer capture is best-effort on embedded and native web views.
          }
        } else {
          return
        }
      }

      event.preventDefault()
      const delta = Math.max(0, event.clientY - drag.startY)
      drag.velocity.push(event.clientY, event.timeStamp)
      surface.style.transform = `translate3d(0, ${delta}px, 0)`
    },
    [enabled],
  )

  const onContentPointerEnd = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!enabled || !drag || !drag.fromContent) return
      if (!drag.engaged && !drag.interrupted) {
        dragRef.current = null
        return
      }
      finishDrag(event)
    },
    [enabled, finishDrag],
  )

  return {
    setSheetContentRef,
    onHandlePointerDown,
    onHandlePointerMove,
    onHandlePointerEnd: finishDrag,
    onContentPointerDown,
    onContentPointerMove,
    onContentPointerEnd,
  }
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]", className)}
      {...props}
    />
  )
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("text-foreground font-semibold", className)}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
  useSheetDragHandle,
}
