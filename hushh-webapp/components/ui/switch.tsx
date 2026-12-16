"use client"

import * as React from "react"
import { Switch as SwitchPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { appHaptic } from "@/lib/capacitor/app-haptics"

function Switch({
  className,
  size = "default",
  hapticFeedback = true,
  checked,
  defaultChecked,
  onCheckedChange,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default" | "ios"
  hapticFeedback?: boolean
}) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultChecked ?? false)
  const value = checked ?? uncontrolled
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch inline-flex shrink-0 items-center rounded-full border border-transparent shadow-xs transition-colors duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-5 data-[size=default]:w-9 data-[size=sm]:h-4 data-[size=sm]:w-7 data-[size=ios]:h-[31px] data-[size=ios]:w-[51px] data-[state=checked]:bg-[var(--switch-on)] data-[state=unchecked]:bg-[var(--switch-off)]",
        className
      )}
      {...props}
      checked={checked}
      defaultChecked={defaultChecked}
      onCheckedChange={(next) => {
        if (props.disabled || next === value || (checked !== undefined && !onCheckedChange)) return
        if (checked === undefined) setUncontrolled(next)
        onCheckedChange?.(next)
        if (hapticFeedback) appHaptic("selection")
      }}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          // The knob is white in both appearances on iOS — it never inverts
          // with the theme, which is why there is no dark: override here.
          "pointer-events-none block rounded-full bg-[var(--switch-thumb)] shadow-[0_2px_5px_rgba(0,0,0,0.16),0_0_0_0.5px_rgba(0,0,0,0.05)] ring-0 transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 group-data-[size=ios]/switch:size-[27px] group-data-[size=default]/switch:data-[state=checked]:translate-x-4 group-data-[size=sm]/switch:data-[state=checked]:translate-x-3 group-data-[size=ios]/switch:data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-0"
        )}
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
