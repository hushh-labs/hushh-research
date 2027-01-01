"use client"

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { useSyncExternalStore, type CSSProperties } from "react"
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  TriangleAlertIcon,
} from "@/components/icons"
import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy"
import { nativeWorkspacePresentationActive, nativeShellFeedbackAvailable, subscribeNativeWorkspacePresentation } from "@/lib/capacitor/native-workspace-presence"

// Sonner writes its own offset variables after style. Anchor notices at true
// top-center (safe-area + 8px mobile matching NativeFeedbackPresentation.swift,
// safe-area + 12px desktop) so they float at the top edge instead of dropping
// over page cards, maps, tabs, or subtitles.
const desktopOffsets = {
  top: "calc(var(--top-inset, 0px) + 12px)",
  bottom: "calc(var(--app-bottom-shell-height, var(--app-bottom-inset, 0px)) + 12px)",
  left: "var(--app-bottom-shell-inline-inset, 1rem)",
  right: "var(--app-bottom-shell-inline-inset, 1rem)",
}

const mobileOffsets = {
  top: "calc(var(--top-inset, 0px) + 8px)",
  bottom: "calc(var(--app-bottom-shell-height, var(--app-bottom-inset, 0px)) + 12px)",
  left: "var(--app-bottom-shell-inline-inset, 1rem)",
  right: "var(--app-bottom-shell-inline-inset, 1rem)",
}

/** An open dialog closes on a press outside itself. It asks the pressed element first: a notice says no, so Undo works there. */
const keepDialogsOpen = (notices: HTMLDivElement | null) => {
  notices?.addEventListener("dismissableLayer.pointerDownOutside", (event) => event.preventDefault(), true)
}

const Toaster = ({ style: suppliedStyle, ...props }: ToasterProps) => {
  useInterfaceRevision();
  const { theme = "system" } = useTheme()
  const nativeWorkspaceActive = useSyncExternalStore(subscribeNativeWorkspacePresentation, nativeWorkspacePresentationActive, () => false)
  const nativeShellAvailable = useSyncExternalStore(subscribeNativeWorkspacePresentation, nativeShellFeedbackAvailable, () => false)
  const holdWebNotices = customNativePresentationEnabled() && (nativeWorkspaceActive || nativeShellAvailable)

  return (
    <div ref={keepDialogsOpen} data-notice-frame="" className="contents">
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      position="top-center"
      offset={desktopOffsets}
      mobileOffset={mobileOffsets}
      duration={2800}
      expand={false}
      visibleToasts={1}
      gap={10}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <CircleAlertIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      toastOptions={{
        classNames: {
          // An open dialog turns clicks off outside itself.
          toast:
            "pointer-events-auto w-full text-left sm:max-w-[22rem]",
          title:
            "break-words text-[13px] font-medium leading-5 tracking-[-0.01em] text-left",
          description:
            "break-words text-[12px] leading-5 text-muted-foreground text-left",
          content: "max-h-[50dvh] min-w-0 flex-1 gap-1 overflow-y-auto text-left",
        },
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--width": "22rem",
          ...suppliedStyle,
          ...(holdWebNotices ? { visibility: "hidden" } : {}),
        } as CSSProperties
      }
      {...props}
    />
    </div>
  )
}

export { Toaster }
