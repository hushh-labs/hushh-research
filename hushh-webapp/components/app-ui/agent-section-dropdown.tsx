"use client";

import { useState } from "react";
import { Check, ChevronDown } from "@/components/icons";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverTrigger,
} from "@/components/ui/popover";
import { AgentSectionIcon } from "@/components/app-ui/agent-section-icon";
import {
  TOP_SHELL_DROPDOWN_COLLISION_PADDING,
  TopShellPopoverContent,
} from "@/components/app-ui/top-shell-dropdown";
import {
  getAgentSection,
  getAgentSections,
  getAgentsRootSection,
  resolveAgentSectionForPath,
  type AgentSection,
} from "@/lib/navigation/agent-sections";
import { useKaiSession } from "@/lib/stores/finance-session-store";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { cn } from "@/lib/utils";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

interface AgentSectionDropdownProps {
  pathname: string | null | undefined;
  className?: string;
}

function currentAgentSection(
  pathname: string | null | undefined,
  lastAgentSectionId: string | null,
): AgentSection {
  return (
    resolveAgentSectionForPath(pathname) ??
    getAgentSection(lastAgentSectionId) ??
    getAgentsRootSection()
  );
}

export function AgentSectionDropdown({
  pathname,
  className,
}: AgentSectionDropdownProps) {
  const [open, setOpen] = useState(false);
  const sections = getAgentSections();
  const lastAgentSectionId = useKaiSession((s) => s.lastAgentSectionId);
  const setAgentNavigationContext = useKaiSession(
    (s) => s.setAgentNavigationContext,
  );
  const currentSection = currentAgentSection(pathname, lastAgentSectionId);

  const handleNavigate = (section: AgentSection) => {
    setOpen(false);
    setAgentNavigationContext({
      scope: section.bottomNavScope,
      sectionId: section.id,
    });
    requestInternalAppNavigation({
      href: section.href,
      scroll: true,
      source: "tap",
      feedback: "selection",
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls="agent-section-command-list"
          aria-label="Switch agent section"
          data-testid="top-agent-section-dropdown"
          data-voice-control-id="top_agent_section_dropdown"
          className={cn(
            "group relative inline-flex min-h-9 max-w-[9.75rem] min-w-0 touch-manipulation items-center justify-center gap-1.5 overflow-hidden rounded-full px-1 text-[14px] font-medium tracking-normal text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:max-w-[12rem] sm:gap-2 sm:text-base",
            className,
          )}
        >
          <AgentSectionIcon
            id={currentSection.id}
            icon={currentSection.icon}
            tone={currentSection.tone}
            size="topbar"
          />
          <span className="break-words">{currentSection.label}</span>
          <ChevronDown className="h-4 w-4 shrink-0 text-current/70 transition-colors group-hover:text-current" />
          <MaterialRipple variant="none" effect="glass" />
        </button>
      </PopoverTrigger>
      {/* The switcher sits in the centered header lane. Aligning its panel to
          the trigger start made the desktop menu look detached from that lane. */}
      <TopShellPopoverContent
        align="center"
        collisionPadding={TOP_SHELL_DROPDOWN_COLLISION_PADDING}
        className="max-h-[calc(100svh-5.5rem)]"
      >
        <Command className="bg-transparent">
          <CommandInput
            placeholder="Search agents"
            data-testid="agent-section-search"
          />
          <CommandList
            id="agent-section-command-list"
            className="max-h-[calc(100svh-9rem)] p-1.5"
          >
            <CommandEmpty>No agent found.</CommandEmpty>
            <CommandGroup heading="Agents" className="p-0">
              {sections.map((section) => {
                const active = section.id === currentSection.id;
                return (
                  <CommandItem
                    key={section.id}
                    value={section.label}
                    onSelect={() => handleNavigate(section)}
                    data-voice-control-id={section.controlId}
                    data-testid={section.controlId}
                    className="group gap-2.5 rounded-[16px] px-3"
                  >
                    <AgentSectionIcon
                      id={section.id}
                      icon={section.icon}
                      tone={section.tone}
                      size="menu"
                    />
                    <span className="min-w-0 flex-1 break-words">
                      {section.label}
                    </span>
                    {active ? (
                      <Check className="ml-auto h-4 w-4 shrink-0 text-current" />
                    ) : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </TopShellPopoverContent>
    </Popover>
  );
}
