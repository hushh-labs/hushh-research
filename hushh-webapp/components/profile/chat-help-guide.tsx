"use client";

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";

/**
 * Everyday answers about chat. Plain words only: no feature or system names.
 * The iPhone app draws the same words natively (NativeProfileSupportScene.swift).
 */
export const CHAT_HELP_TOPICS = [
  {
    id: "start",
    title: "Where to start",
    body: [
      "Ask “How can you help me today?” One looks at your day, your goals and your tasks.",
      "Then it suggests two or three things you can do now.",
    ],
  },
  {
    id: "buttons",
    title: "Buttons under a reply",
    body: [
      "Buttons appear when a reply leaves you a choice, such as picking a time.",
      "A tap sends that answer for you. It never sends an email, an invite or your location.",
      "The buttons go away after you tap one or send a new message.",
    ],
  },
  {
    id: "cards",
    title: "Cards in chat",
    body: [
      "A card shows what One is ready to do, such as an invite, a plan or an email.",
      "Emails, invites and your live location always wait for your tap.",
      "Some requests and messages have an “Always allow” switch on their card. Turn it on to skip the question next time.",
      "Small changes you can undo, such as adding a task, happen right away.",
      "Cards stay in the chat until you finish them. If one closes, tap “Show it again”.",
    ],
  },
  {
    id: "times",
    title: "Finding a time with someone",
    body: [
      "Name the person and One offers times that are open on your calendar.",
      "It keeps the times you already offered to other people in that chat free.",
      "If their calendar is private, you can ask for their free times. You see the request before it goes, and they choose whether to answer.",
    ],
  },
  {
    id: "files",
    title: "Saving a reply as a file",
    body: [
      "Ask for a PDF or a spreadsheet when you want one.",
      "One also offers a file under a large table. Other replies stay in the chat.",
    ],
  },
] as const;

export function ChatHelpGuide() {
  return (
    <section aria-labelledby="chat-help-heading" className="pb-2 pt-8">
      {/* The section carries this name. A heading tag would force a page title's size. */}
      <p id="chat-help-heading" className="text-one-label font-semibold text-foreground">
        Using chat
      </p>
      <Accordion
        type="single"
        collapsible
        className="mt-2 rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard)] px-4"
      >
        {CHAT_HELP_TOPICS.map((topic) => (
          <AccordionItem key={topic.id} value={topic.id}>
            <AccordionTrigger className="min-h-11 items-center py-3 text-one-label font-normal text-foreground">
              {topic.title}
            </AccordionTrigger>
            <AccordionContent className="space-y-2 text-one-caption text-muted-foreground">
              {topic.body.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </section>
  );
}
