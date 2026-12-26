"use client"

import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Tabs as TabsPrimitive } from "radix-ui"

import { MaterialRipple } from "@hushh/morphy/ui/material-ripple"
import { cn } from "@/lib/utils"

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "group/tabs flex gap-2 data-[orientation=horizontal]:flex-col",
        className
      )}
      {...props}
    />
  )
}

const tabsListVariants = cva(
  "group/tabs-list inline-flex w-fit items-center justify-center text-muted-foreground group-data-[orientation=vertical]/tabs:h-fit group-data-[orientation=vertical]/tabs:flex-col",
  {
    variants: {
      variant: {
        default:
          "rounded-[10px] border-0 bg-[color:var(--app-segmented-track-surface,var(--app-neutral-fill))] p-[3px] shadow-none group-data-[orientation=horizontal]/tabs:h-9 group-data-[orientation=horizontal]/tabs:min-h-9",
        line: "gap-1 rounded-none bg-transparent",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function TabsList({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> &
  VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  )
}

function TabsTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        "group/tabs-trigger ui-text-form-label relative isolate inline-flex h-full min-h-[30px] min-w-0 flex-1 items-center justify-center gap-1.5 overflow-hidden px-3 py-0 text-[13px] font-medium leading-none tracking-[-0.01em] whitespace-nowrap transition-[background-color,border-color,color,box-shadow] duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]",
        "rounded-[8px] border border-transparent",
        "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
        "data-[state=active]:bg-[color:var(--app-card-surface-default-solid)] data-[state=active]:text-[color:var(--app-accent)] data-[state=active]:font-semibold data-[state=active]:border-transparent data-[state=active]:shadow-[0_1px_2.5px_rgba(0,0,0,0.10),0_0_0_0.5px_rgba(0,0,0,0.04)] dark:data-[state=active]:bg-white/[0.13] dark:data-[state=active]:shadow-[0_1px_3px_rgba(0,0,0,0.36),inset_0_0.5px_0_rgba(255,255,255,0.12)]",
        "group-data-[variant=line]/tabs-list:rounded-none group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-[state=active]:bg-transparent group-data-[variant=line]/tabs-list:data-[state=active]:border-transparent group-data-[variant=line]/tabs-list:data-[state=active]:shadow-none",
        "after:bg-foreground after:absolute after:opacity-0 after:transition-opacity group-data-[orientation=horizontal]/tabs:after:inset-x-0 group-data-[orientation=horizontal]/tabs:after:bottom-[-5px] group-data-[orientation=horizontal]/tabs:after:h-0.5 group-data-[orientation=vertical]/tabs:after:inset-y-0 group-data-[orientation=vertical]/tabs:after:-right-1 group-data-[orientation=vertical]/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-[state=active]:after:opacity-100",
        "group-data-[orientation=vertical]/tabs:w-full group-data-[orientation=vertical]/tabs:justify-start",
        "disabled:pointer-events-none disabled:opacity-50",
        "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <span className="relative z-10 inline-flex min-w-0 max-w-full flex-nowrap items-center justify-center gap-1.5 text-center text-[13px] leading-tight font-medium text-[color:var(--app-secondary-label)] transition-colors duration-[150ms] group-hover/tabs-trigger:text-[color:var(--app-label)] group-data-[state=active]/tabs-trigger:font-semibold group-data-[state=active]/tabs-trigger:text-[color:var(--app-accent)] group-data-[variant=line]/tabs-list:group-data-[state=active]/tabs-trigger:text-foreground">
        {children}
      </span>
      <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
    </TabsPrimitive.Trigger>
  )
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn("flex-1 outline-none", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants }
