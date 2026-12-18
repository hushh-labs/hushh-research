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

const Toaster = ({ style: suppliedStyle, ...props }: ToasterProps) => {
  useInterfaceRevision();
  const { theme = "system" } = useTheme()
  const nativeWorkspaceActive = useSyncExternalStore(subscribeNativeWorkspacePresentation, nativeWorkspacePresentationActive, () => false)
  const nativeShellAvailable = useSyncExternalStore(subscribeNativeWorkspacePresentation, nativeShellFeedbackAvailable, () => false)
  const holdWebNotices = customNativePresentationEnabled() && (nativeWorkspaceActive || nativeShellAvailable)

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      position="top-center"
      duration={3600}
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
          toast:
            "w-full rounded-[20px] border border-border/70 pl-4 pr-14 py-3 text-center shadow-lg shadow-black/5 sm:max-w-[22rem] sm:text-left",
          // Clamped, and this is the only place a toast's height is
          // actually bounded. `toast.error("...")` sets the TITLE, which is
          // nearly every toast in this app, and the title used to have no
          // ceiling at all -- the one part everything used was the one part
          // that could grow to four lines.
          //
          // Copy alone cannot be the guarantee: a server message reaches this
          // element through `oneLocationErrorMessage`, whose only length rule
          // is 160 characters. So the ceiling lives here, where every string
          // ends up regardless of who wrote it.
          title:
            "line-clamp-2 text-[13px] font-medium leading-5 tracking-[-0.01em] text-center sm:text-left",
          // One line, so a toast carrying both still reads as a glance rather
          // than a paragraph.
          description:
            "line-clamp-1 text-[12px] leading-5 text-muted-foreground text-center sm:text-left",
          content: "min-w-0 flex-1 gap-1.5 pr-1 text-center sm:text-left",
          closeButton:
            "left-auto right-1.5 top-1/2 h-10 w-10 min-h-10 min-w-10 -translate-y-1/2 border-0 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        },
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
          "--offset": "1rem",
          "--mobile-offset-left": "1rem",
          "--mobile-offset-right": "1rem",
          "--mobile-offset-top": "calc(var(--top-inset, 0px) + 12px)",
          "--width": "22rem",
          ...suppliedStyle,
          ...(holdWebNotices ? { visibility: "hidden" } : {}),
        } as CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
