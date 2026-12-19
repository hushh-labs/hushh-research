"use client";

import { createContext, memo, useContext, useId, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { AgentChatActionContext, ChatMarkdownLink, useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { Check, Copy } from "@/components/icons";
import { chatUrlTransform, remarkChatPhoneLinks } from "@/lib/agent/chat-links";
import { remarkChatTextSpacing } from "@/lib/agent/chat-text-spacing";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { cn } from "@/lib/utils";

type HastElement = NonNullable<ExtraProps["node"]>;

function hastText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const value = node as { type?: string; value?: unknown; children?: unknown[] };
  if (value.type === "text" && typeof value.value === "string") return value.value;
  return (value.children ?? []).map(hastText).join("");
}

function firstElement(node: HastElement | undefined, tagName?: string): HastElement | undefined {
  return node?.children.find(
    (child): child is HastElement =>
      child.type === "element" && (tagName === undefined || child.tagName === tagName),
  );
}

function hasProperty(node: HastElement | undefined, name: string): boolean {
  return node?.properties?.[name] !== undefined && node?.properties?.[name] !== null;
}

/* ── Code ─────────────────────────────────────────────────────────────── */

const LANGUAGE_LABELS: Record<string, string> = {
  bash: "Bash",
  sh: "Shell",
  shell: "Shell",
  zsh: "Shell",
  console: "Terminal",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  py: "Python",
  python: "Python",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  md: "Markdown",
  markdown: "Markdown",
  swift: "Swift",
  kotlin: "Kotlin",
  go: "Go",
  rust: "Rust",
  java: "Java",
  csv: "CSV",
};

function languageOf(code: HastElement | undefined): string | null {
  const className = code?.properties?.className;
  const classes = Array.isArray(className) ? className.map(String) : [];
  const language = classes.find((name) => name.startsWith("language-"))?.slice("language-".length);
  if (!language) return null;
  return LANGUAGE_LABELS[language.toLowerCase()] ?? language;
}

/**
 * A fenced block: a header with the language and a copy action, then the code
 * in the platform monospace, scrolling sideways inside its own box so a long
 * line never widens the answer or the page. The header renders from the first
 * streamed line, so the block does not jump when the fence closes.
 */
function AgentCodeBlock({ node }: { node: HastElement | undefined }) {
  const code = firstElement(node, "code");
  const text = hastText(code ?? node).replace(/\n$/, "");
  const language = languageOf(code);
  const { copied, copy } = useCopyConfirmation(text);

  return (
    <div
      data-agent-code-block
      className="my-3 overflow-hidden rounded-2xl border border-[color:var(--agent-md-rule)] bg-[color:var(--agent-md-well)] shadow-[0_1px_4px_rgba(15,23,42,0.04)] first:mt-0 last:mb-0 dark:bg-[#0A0A0C] dark:shadow-none"
    >
      <div className="flex h-9 items-center justify-between border-b border-[color:var(--agent-md-rule)] bg-[color:color-mix(in_srgb,var(--app-accent)_4%,var(--agent-md-well))] px-2.5 dark:bg-white/[0.025]">
        <span
          data-agent-code-language
          className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold tracking-[0.01em] text-[color:var(--agent-md-muted)]"
        >
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-[color:var(--app-accent)]/80"
          />
          {language ?? "Code"}
        </span>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label={copied ? "Code copied" : "Copy code"}
          title={copied ? "Copied" : "Copy code"}
          data-agent-copy-code
          className="relative grid size-7 cursor-pointer place-items-center rounded-full text-[color:var(--agent-md-muted)] transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
        >
          {copied ? (
            <Check aria-hidden className="size-3.5 text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]" />
          ) : (
            <Copy aria-hidden className="size-3.5" />
          )}
          <span aria-live="polite" className="sr-only">
            {copied ? "Code copied to clipboard" : ""}
          </span>
          <MaterialRipple variant="none" effect="glass" />
        </button>
      </div>
      <pre
        data-agent-code-scroll
        role="region"
        aria-label={language ? `${language} code` : "Code"}
        // Keyboard users can scroll a long line into view.
        tabIndex={0}
        className="m-0 overflow-x-auto p-3.5 text-[13px] leading-5 text-foreground [tab-size:2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
      >
        {/* The font sits on <code>: preflight gives every code element the app's
            mono token, which is the product sans, and would undo it on <pre>. */}
        <code className="whitespace-pre font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] [font-variant-ligatures:none]">
          {text}
        </code>
      </pre>
    </div>
  );
}

/* ── Checkboxes in task lists ─────────────────────────────────────────── */

function TaskCheck({ checked }: { checked: boolean }) {
  return (
    <span
      role="checkbox"
      aria-checked={checked}
      aria-disabled="true"
      aria-label={checked ? "Done" : "Not done"}
      data-agent-task-check
      className={cn(
        "mt-1 grid size-4 shrink-0 place-items-center rounded-[4px]",
        checked
          ? "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
          : "shadow-[inset_0_0_0_1.5px_var(--agent-md-muted)]",
      )}
    >
      {checked ? <Check aria-hidden className="size-3" weight="bold" /> : null}
    </span>
  );
}

/* ── Sources (GFM footnotes) ──────────────────────────────────────────── */

/**
 * Footnotes are the answer's sources. Inside that section the label reads
 * "Sources", each entry is one compact numbered row, and the "back to
 * reference" arrows are dropped: the numbered citation in the text already
 * links here, and a row of arrows is clutter.
 */
const SourcesLabel = createContext<string | null>(null);

function headingRenderer(level: 1 | 2 | 3 | 4) {
  // The answer's type scale tops out at 17px, below any page title.
  // Sizes and line boxes live in globals.css: the base layer locks h2-h6 to
  // the app title scale with !important, which no utility class can beat.
  const styles = {
    1: "mb-2 mt-4 flex items-center gap-2 tracking-[-0.018em]",
    2: "mb-1.5 mt-4 flex items-center gap-2 tracking-[-0.015em]",
    3: "mb-1 mt-3 text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)] tracking-[-0.01em]",
    4: "mb-1 mt-2.5 text-[color:var(--agent-md-muted)]",
  } as const;
  const TAGS = { 1: "h2", 2: "h3", 3: "h4", 4: "h5" } as const;
  const Tag = TAGS[level];
  function Heading({ children, id }: { children?: ReactNode; id?: string }) {
    const sources = useContext(SourcesLabel);
    if (sources && level === 2) {
      return (
        <h2 id={id} data-agent-sources-label className="mb-1 text-[color:var(--agent-md-muted)]">
          {children}
        </h2>
      );
    }
    return (
      <Tag dir="auto" className={cn("text-foreground", styles[level], "first:mt-0")}>
        {level === 1 || level === 2 ? (
          <span
            aria-hidden="true"
            className="inline-block h-[13px] w-[3px] shrink-0 rounded-full bg-[color:var(--app-accent)]"
          />
        ) : null}
        <span>{children}</span>
      </Tag>
    );
  }
  return Heading;
}

function Paragraph({ children }: { children?: ReactNode }) {
  const sources = useContext(SourcesLabel);
  if (sources) return <span className="min-w-0">{children}</span>;
  return (
    <p dir="auto" className="my-2 leading-[1.6] tabular-nums first:mt-0 last:mb-0">
      {children}
    </p>
  );
}

function OrderedList({ children, start }: { children?: ReactNode; start?: number }) {
  const sources = useContext(SourcesLabel);
  if (sources) {
    return (
      <ol aria-labelledby={sources} className="agent-md-source-list m-0 list-none space-y-1 p-0">
        {children}
      </ol>
    );
  }
  return (
    <ol
      start={start}
      className="my-2.5 list-decimal space-y-1.5 pl-5 leading-[1.6] tabular-nums marker:font-semibold marker:tabular-nums marker:text-[color:var(--app-accent-deep)] dark:marker:text-[color:var(--app-accent-bright)] first:mt-0 last:mb-0"
    >
      {children}
    </ol>
  );
}

function ListItem({ children, className, id }: { children?: ReactNode; className?: string; id?: string }) {
  const sources = useContext(SourcesLabel);
  if (sources) {
    return (
      <li id={id} className="agent-md-source flex min-w-0 items-start gap-2 text-[14px] leading-6">
        {children}
      </li>
    );
  }
  const task = className?.includes("task-list-item");
  return (
    <li dir="auto" className={cn("pl-1", task && "flex list-none items-start gap-2 pl-0")}>
      {children}
    </li>
  );
}

/* ── Tables ───────────────────────────────────────────────────────────── */

// Keep short labels and numeric figures crisp on one line while allowing
// descriptive cells to wrap cleanly inside the 760px desktop reading column.
const SHORT_LABEL_CHARACTERS = 18;
const NUMERIC_CELL_RE = /^[+-]?(?:\$[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?%?|~?\$[\d,]+(?:\.\d+)?)$/;

function isNumericCell(node: HastElement | undefined): boolean {
  const raw = hastText(node).trim();
  return raw.length > 0 && NUMERIC_CELL_RE.test(raw);
}

function cellClassName(node: HastElement | undefined): string {
  const raw = hastText(node).trim();
  if (isNumericCell(node)) {
    return "whitespace-nowrap text-right font-semibold tabular-nums text-foreground";
  }
  if (raw.length <= SHORT_LABEL_CHARACTERS) {
    return "whitespace-nowrap";
  }
  return "min-w-[8rem] max-w-[16rem] whitespace-normal leading-[1.45]";
}

// Module scope on purpose: a components map rebuilt per render gives every
// node a new component type on every streamed token, so React would remount
// the whole answer (and reset a code block's Copied state) as it streams.
const components: Components = {
  h1: headingRenderer(1),
  h2: headingRenderer(2),
  h3: headingRenderer(3),
  h4: headingRenderer(4),
  h5: headingRenderer(4),
  h6: headingRenderer(4),
  p: Paragraph,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  ul: ({ children, className: listClass }) => (
    <ul
      className={cn(
        "my-2.5 list-disc space-y-1.5 pl-5 leading-[1.6] tabular-nums marker:text-[color:var(--app-accent)] first:mt-0 last:mb-0",
        listClass?.includes("contains-task-list") && "list-none pl-0",
      )}
    >
      {children}
    </ul>
  ),
  ol: ({ children, start }) => <OrderedList start={start}>{children}</OrderedList>,
  li: ({ children, className: itemClass, id }) => (
    <ListItem className={itemClass} id={id}>
      {children}
    </ListItem>
  ),
  input: ({ checked, type }) => (type === "checkbox" ? <TaskCheck checked={Boolean(checked)} /> : null),
  a: ({ children, href, node, id }) => {
    if (hasProperty(node, "dataFootnoteBackref")) return null;
    if (hasProperty(node, "dataFootnoteRef")) {
      const number = hastText(node);
      return (
        <ChatMarkdownLink
          href={href}
          id={id}
          aria-label={`Source ${number}`}
          className="agent-md-citation -my-1 inline-flex h-6 min-w-6 items-center justify-center p-0 align-middle no-underline"
        >
          <span className="grid h-4 min-w-4 place-items-center rounded-full border border-[color:var(--app-accent-border)]/60 bg-[color:var(--app-accent-tint)] px-1 text-[10.5px] font-semibold leading-4 tabular-nums text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
            {number}
          </span>
        </ChatMarkdownLink>
      );
    }
    return (
      <ChatMarkdownLink href={href} id={id}>
        {children}
      </ChatMarkdownLink>
    );
  },
  sup: ({ children, node }) =>
    hasProperty(firstElement(node, "a"), "dataFootnoteRef") ? <>{children}</> : <sup>{children}</sup>,
  section: ({ children, node }) => {
    if (!hasProperty(node, "dataFootnotes")) return <section>{children}</section>;
    const labelId = String(firstElement(node, "h2")?.properties?.id ?? "agent-md-sources");
    return (
      <SourcesLabel.Provider value={labelId}>
        <section
          data-agent-sources
          className="mt-4 pt-3 shadow-[inset_0_1px_0_var(--agent-md-rule)] first:mt-0"
        >
          {children}
        </section>
      </SourcesLabel.Provider>
    );
  },
  // An image in an answer is never fetched: a remote image is a tracking
  // pixel, and model output can quote untrusted mail or pages. It is shown
  // as a link the person can choose to open.
  img: ({ src, alt }) =>
    typeof src === "string" && src ? (
      <ChatMarkdownLink href={src}>{alt?.trim() || "Image"}</ChatMarkdownLink>
    ) : (
      <span>{alt}</span>
    ),
  code: ({ children }) => (
    <code className="rounded-md border border-[color:var(--app-accent-border)]/35 bg-[color:color-mix(in_srgb,var(--app-accent)_5%,var(--agent-md-well))] px-1.5 py-[1px] font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] text-[0.85em] text-foreground [font-variant-ligatures:none] [overflow-wrap:anywhere]">
      {children}
    </code>
  ),
  pre: ({ node }) => <AgentCodeBlock node={node} />,
  blockquote: ({ children }) => (
    <blockquote
      dir="auto"
      className="my-3 rounded-r-2xl border-l-[3px] border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)]/55 py-2.5 pl-3.5 pr-3.5 text-[color:var(--agent-md-quote)] dark:bg-[color:var(--app-accent-tint)]/40 first:mt-0 last:mb-0"
    >
      {children}
    </blockquote>
  ),
  hr: () => (
    <hr className="my-4 h-px border-0 bg-gradient-to-r from-transparent via-[color:var(--app-accent-border)] to-transparent" />
  ),
  table: ({ children }) => (
    <div
      data-agent-table-scroll
      role="region"
      aria-label="Table"
      tabIndex={0}
      className="my-3 max-w-full overflow-x-auto rounded-2xl border border-[color:var(--agent-md-rule)] border-t-[1.5px] border-t-[color:var(--app-accent)]/45 bg-[color:var(--app-card-surface-default-solid)]/90 shadow-[0_2px_10px_-6px_rgba(15,23,42,0.08)] first:mt-0 last:mb-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] dark:bg-[#0A0A0C]/95 dark:shadow-none"
    >
      <table className="agent-md-table w-full min-w-max border-separate border-spacing-0 text-left text-[13px] leading-[19px] tabular-nums [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-[color:var(--app-accent-tint)]/35 [&_tbody_tr:not(:last-child)_td]:border-b [&_tbody_tr:not(:last-child)_td]:border-[color:var(--agent-md-rule)]">
        {children}
      </table>
    </div>
  ),
  th: ({ children, style }) => (
    <th
      dir="auto"
      style={style}
      className="whitespace-nowrap bg-[color:color-mix(in_srgb,var(--app-accent)_7%,var(--agent-md-well))] px-3.5 py-2.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[color:var(--agent-md-muted)] shadow-[inset_0_-1px_0_var(--agent-md-rule)]"
    >
      {children}
    </th>
  ),
  td: ({ children, style, node }) => (
    <td dir="auto" style={style} className={cn("px-3.5 py-2.5 align-top", cellClassName(node))}>
      {children}
    </td>
  ),
};

export const AgentMarkdown = memo(function AgentMarkdown({
  text,
  className,
  onChatAction,
}: {
  text: string;
  className?: string;
  onChatAction?: (prompt: string) => void;
}) {
  // Footnote ids are prefixed per answer, so answer two's [1] can never jump
  // to answer one's source list.
  const clobberPrefix = `am-${useId().replace(/[^a-zA-Z0-9]/g, "")}-`;


  return (
    <AgentChatActionContext.Provider value={onChatAction}>
      <div
        data-slot="markdown"
        className={cn("agent-markdown min-w-0 break-words", className)}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkChatTextSpacing, remarkChatPhoneLinks]}
          remarkRehypeOptions={{
            clobberPrefix,
            footnoteLabel: "Sources",
            footnoteLabelProperties: {},
          }}
          urlTransform={chatUrlTransform}
          components={components}
        >
          {text}
        </ReactMarkdown>
      </div>
    </AgentChatActionContext.Provider>
  );
});
