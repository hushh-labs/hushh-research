"use client"

import * as React from "react"
import { XIcon } from "@/components/icons"
import { Drawer as DrawerPrimitive } from "vaul"

import { useTypographyScope } from "@hushh/morphy/ui/typography-scope"
import { cn } from "@/lib/utils"
import { useNativeNavigationOverlayRef } from "@/lib/capacitor/native-navigation"

function Drawer({
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Root>) {
  return <DrawerPrimitive.Root data-slot="drawer" {...props} />
}

function DrawerTrigger({
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Trigger>) {
  return <DrawerPrimitive.Trigger data-slot="drawer-trigger" {...props} />
}

function DrawerPortal({
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Portal>) {
  return <DrawerPrimitive.Portal data-slot="drawer-portal" {...props} />
}

function DrawerClose({
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Close>) {
  return <DrawerPrimitive.Close data-slot="drawer-close" {...props} />
}

// Vaul times its own open and close at 500 ms from a stylesheet it injects at
// runtime, so these win by importance. Its drag release keeps Vaul's settle.
const DRAWER_MOTION_CLASS =
  "data-[state=open]:[animation-duration:var(--morphy-spring-route-modal-duration)]! data-[state=open]:[animation-timing-function:var(--morphy-spring-route-modal-ease)]! data-[state=closed]:[animation-duration:var(--morphy-spring-route-pop-duration)]! data-[state=closed]:[animation-timing-function:var(--morphy-spring-route-pop-ease)]!"

function DrawerOverlay({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Overlay>) {
  const overlayRef = useNativeNavigationOverlayRef(ref)
  return (
    <DrawerPrimitive.Overlay
      data-slot="drawer-overlay"
      className={cn(
        // Blur/scrim rides the overlay lifecycle so it fades OUT on close.
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-(--z-sheet-overlay) touch-none bg-[color:var(--app-scrim-color)] [backdrop-filter:var(--app-scrim-filter)] [-webkit-backdrop-filter:var(--app-scrim-filter)]",
        DRAWER_MOTION_CLASS,
        className
      )}
      {...props}
      ref={overlayRef}
    />
  )
}

function DrawerContent({
  className,
  children,
  showCloseButton = false,
  respectNativePresentationRegions = false,
  overlayClassName,
  overlayStyle,
  style,
  ref,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Content> & {
  showCloseButton?: boolean
  /** Fit a fullscreen surface between acknowledged native shell regions. */
  respectNativePresentationRegions?: boolean
  /**
   * Surface-specific backdrop treatment. Most drawers keep the shared blurred
   * scrim; a credential hard gate may request an opaque canvas so persistent
   * app chrome is not visible beneath the focused unlock surface.
  */
  overlayClassName?: string
  /**
   * Inline overlay values for a hard requirement such as an opaque credential
   * gate. This is intentionally separate from the content style because the
   * vaul overlay is a sibling portal node.
   */
  overlayStyle?: React.CSSProperties
}) {
  const typographyScope = useTypographyScope()
  const contentRef = useNativeNavigationOverlayRef(ref)
  const nativeRegionHeight =
    "calc(100dvh - var(--native-workspace-top, 0px) - max(var(--native-workspace-bottom, 0px), var(--kb-height, 0px)))"
  return (
    <DrawerPortal data-slot="drawer-portal">
      <DrawerOverlay className={overlayClassName} style={overlayStyle} />
      <DrawerPrimitive.Content
        ref={contentRef}
        data-slot="drawer-content"
        data-typography-scope={typographyScope}
        className={cn(
          typographyScope,
          "group/drawer-content bg-background fixed z-(--z-sheet) flex h-auto flex-col",
          DRAWER_MOTION_CLASS,
          "data-[vaul-drawer-direction=top]:inset-x-0 data-[vaul-drawer-direction=top]:top-0 data-[vaul-drawer-direction=top]:mb-24 data-[vaul-drawer-direction=top]:max-h-[80vh] data-[vaul-drawer-direction=top]:rounded-b-lg data-[vaul-drawer-direction=top]:border-b",
          // bottom-anchored drawers lift above the on-screen keyboard by
          // --kb-height (KeyboardInsetManager; 0 on desktop → inert). Lifting the
          // whole sheet is the only reliable avoidance under Capacitor
          // resize:"none" (the webview viewport never shrinks, so scrollIntoView
          // alone can't clear the keyboard). max-h shrinks by the same amount so
          // the lifted sheet never overflows the top. See mobile-bug-log B21.
          "data-[vaul-drawer-direction=bottom]:inset-x-0 data-[vaul-drawer-direction=bottom]:bottom-[var(--kb-height,0px)] data-[vaul-drawer-direction=bottom]:mt-24 data-[vaul-drawer-direction=bottom]:max-h-[calc(80vh-var(--kb-height,0px))] data-[vaul-drawer-direction=bottom]:rounded-t-lg data-[vaul-drawer-direction=bottom]:border-t",
          "data-[vaul-drawer-direction=right]:inset-y-0 data-[vaul-drawer-direction=right]:right-0 data-[vaul-drawer-direction=right]:w-3/4 data-[vaul-drawer-direction=right]:border-l data-[vaul-drawer-direction=right]:sm:max-w-sm",
          "data-[vaul-drawer-direction=left]:inset-y-0 data-[vaul-drawer-direction=left]:left-0 data-[vaul-drawer-direction=left]:w-3/4 data-[vaul-drawer-direction=left]:border-r data-[vaul-drawer-direction=left]:sm:max-w-sm",
          className
        )}
        style={respectNativePresentationRegions ? {
          ...style,
          top: "var(--native-workspace-top, 0px)",
          bottom: "max(var(--native-workspace-bottom, 0px), var(--kb-height, 0px))",
          marginTop: 0,
          height: nativeRegionHeight,
          maxHeight: nativeRegionHeight,
        } : style}
        {...props}
      >
        <div data-slot="drawer-drag-handle" className="bg-muted mx-auto mt-4 hidden h-2 w-[100px] shrink-0 rounded-full group-data-[vaul-drawer-direction=bottom]/drawer-content:block" />

      {children}

      {showCloseButton && (
        <DrawerPrimitive.Close
          data-slot="drawer-close"
          className="ring-offset-background focus-visible:ring-ring absolute top-4 right-4 z-30 rounded-full border border-transparent bg-[color:var(--app-card-surface-compact)] p-2 opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none"
        >
          <XIcon className="size-4" />
          <span className="sr-only">Close</span>
        </DrawerPrimitive.Close>
      )}
      </DrawerPrimitive.Content>
    </DrawerPortal>
  )
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-header"
      className={cn(
        "flex flex-col gap-0.5 p-4 group-data-[vaul-drawer-direction=bottom]/drawer-content:text-center group-data-[vaul-drawer-direction=top]/drawer-content:text-center md:gap-1.5 md:text-left",
        className
      )}
      {...props}
    />
  )
}

function DrawerFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-footer"
      className={cn(
        "mt-auto flex flex-col gap-2 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]",
        className
      )}
      {...props}
    />
  )
}

function DrawerTitle({
  className,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Title>) {
  return (
    <DrawerPrimitive.Title
      data-slot="drawer-title"
      className={cn("text-foreground font-semibold", className)}
      {...props}
    />
  )
}

function DrawerDescription({
  className,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Description>) {
  return (
    <DrawerPrimitive.Description
      data-slot="drawer-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

export {
  Drawer,
  DrawerPortal,
  DrawerOverlay,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
}
