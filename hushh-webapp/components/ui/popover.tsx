"use client"

import * as React from "react"
import { Popover as PopoverPrimitive } from "radix-ui"

import { useTypographyScope } from "@/lib/morphy-ux/ui/typography-scope"
import { cn } from "@/lib/utils"
import { useNativeNavigationOverlayRef } from "@/lib/capacitor/native-navigation"
import { useNativeOverlayCollisionPadding } from "@/lib/capacitor/native-presentation-regions"

const ModalPopoverContext = React.createContext(false)

function Popover({
  modal = false,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return (
    <ModalPopoverContext.Provider value={modal}>
      <PopoverPrimitive.Root data-slot="popover" modal={modal} {...props} />
    </ModalPopoverContext.Provider>
  )
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

const PopoverClose = PopoverPrimitive.Close

function PopoverContent({
  ref,
  className,
  align = "center",
  sideOffset = 4,
  withBackdrop,
  collisionPadding,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & {
  /**
   * Modal popovers inherit the shared scrim; non-modal anchored menus stay
   * flat. Override only when the interaction deliberately differs.
   */
  withBackdrop?: boolean
}) {
  const typographyScope = useTypographyScope()
  const modal = React.useContext(ModalPopoverContext)
  const showBackdrop = withBackdrop ?? modal
  const overlayRef = useNativeNavigationOverlayRef<HTMLDivElement>()
  const contentRef = useNativeNavigationOverlayRef<HTMLDivElement>(ref)
  const nativePadding = useNativeOverlayCollisionPadding(collisionPadding)
  return (
    <>
      {/* Each portal needs a DOM-backed child so Radix Presence can observe
          its exit animation. A Fragment drops that ref and snaps closed. */}
        {showBackdrop ? (
          <PopoverPrimitive.Portal>
          <div
            ref={overlayRef}
            data-slot="popover-scrim"
            aria-hidden
            className="fixed inset-0 z-(--z-transient-scrim) touch-none bg-[color:var(--app-scrim-color)] [backdrop-filter:var(--app-scrim-filter)] [-webkit-backdrop-filter:var(--app-scrim-filter)]"
          />
          </PopoverPrimitive.Portal>
        ) : null}
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={contentRef}
          data-slot="popover-content"
          data-typography-scope={typographyScope}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={nativePadding}
          className={cn(
            typographyScope,
            "bg-popover text-popover-foreground transform-gpu data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-[0.97] data-[state=open]:zoom-in-[0.97] data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 data-[side=bottom]:data-[state=closed]:slide-out-to-top-1 data-[side=left]:data-[state=closed]:slide-out-to-right-1 data-[side=right]:data-[state=closed]:slide-out-to-left-1 data-[side=top]:data-[state=closed]:slide-out-to-bottom-1 data-[state=open]:duration-(--motion-popover-enter-duration) data-[state=closed]:duration-(--motion-popover-exit-duration) data-[state=open]:ease-(--motion-curve-enter) data-[state=closed]:ease-(--motion-curve-exit) motion-reduce:animate-none z-(--z-transient) max-h-[min(82dvh,var(--radix-popover-content-available-height,44rem))] w-80 origin-(--radix-popover-content-transform-origin) overflow-y-auto overscroll-contain rounded-xl border border-[color:var(--app-separator)] p-4 shadow-lg outline-hidden",
            className
          )}
          {...props}
        />
      </PopoverPrimitive.Portal>
    </>
  )
}

function PopoverAnchor({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-1 text-sm", className)}
      {...props}
    />
  )
}

function PopoverTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return (
    <div
      data-slot="popover-title"
      className={cn("font-medium", className)}
      {...props}
    />
  )
}

function PopoverDescription({
  className,
  ...props
}: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="popover-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Popover,
  PopoverClose,
  PopoverTrigger,
  PopoverContent,
  PopoverAnchor,
  PopoverHeader,
  PopoverTitle,
  PopoverDescription,
}
