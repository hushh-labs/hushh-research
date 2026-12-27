"use client";

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";

/**
 * Everyday answers about chat and Mail. Plain words only: no feature or system names.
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
  {
    id: "mail",
    title: "Finding your way in Mail",
    body: [
      "Overview shows what needs you, what is coming up and what changed.",
      "Inbox holds your email. The button beside the search box switches between Main, Starred, Receipts, Sent, Drafts, Spam and Trash.",
      "Follow-ups shows who you are waiting on.",
      "If your Inbox shows links to Gmail instead of a list, your email opens there.",
    ],
  },
  {
    id: "inbox",
    title: "Clearing your inbox",
    body: [
      "Open an email to reply, archive, snooze, delete it or mark it unread. On a computer, point at a row for the same buttons.",
      "Tap Select to change several emails at once.",
      "A deleted email goes to Trash in Gmail. Tap “Undo” right away to bring it back.",
    ],
  },
  {
    id: "sending",
    title: "Writing and sending email",
    body: [
      "Tap Compose or Reply in your Inbox, or ask One in chat to write a draft.",
      "Read the draft and change what you like. An email goes out only after you confirm it.",
    ],
  },
  {
    id: "mailboxes",
    title: "Switching email accounts",
    body: [
      "Tap the mailbox name at the top right of Mail, like Personal or Work, to choose whose mail you see or to add an account. You can connect up to three.",
      "To rename or disconnect one, tap “Manage mailboxes” in the same menu. If there is no name at the top, it is at the end of the page.",
    ],
  },
] as const;

export function ChatHelpGuide() {
  return (
    <section aria-labelledby="chat-help-heading" className="pb-2 pt-8">
      {/* The section carries this name. A heading tag would force a page title's size. */}
      <p id="chat-help-heading" className="text-one-label font-semibold text-foreground">
        Using chat and Mail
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
