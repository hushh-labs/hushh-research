"use client";

import { createContext, memo, useContext, useId, useMemo, type ReactNode } from "react";
import { remarkReplyPresentation, type ReplyPresentation } from "@/lib/agent/reply-presentation";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { AgentMath } from "@/components/agent/agent-math";
import { AgentMermaidBlock } from "@/components/agent/agent-mermaid-block";
import { AgentChatActionContext, ChatMarkdownLink, useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { ONE_CHAT_MUSE_SURFACE_CLASSNAME } from "@/components/agent/chat-message-styles";
import { MailRowActions } from "@/components/agent/mail-answer-rows";
import { MailRowNumberContext, useMailRows } from "@/components/agent/mail-rows-context";
import {
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  Info,
  Lightbulb,
  ShieldAlert,
  TriangleAlert,
} from "@/components/icons";
import { chatUrlTransform, remarkChatPhoneLinks } from "@/lib/agent/chat-links";
import { remarkChatTextSpacing } from "@/lib/agent/chat-text-spacing";
import { tokenizeCode } from "@/lib/agent/code-highlight";
import { mailRowNumber } from "@/lib/agent/mail-rows";
import {
  remarkCalloutAdmonitions,
  remarkSafeMath,
  remarkSoftLineBreaks,
  splitMarkdownCollapsibles,
  type CalloutKind,
} from "@/lib/agent/markdown-extensions";
import {
  getUnclosedFenceInfo,
  stabilizeStreamingMarkdown,
  type UnclosedFenceInfo,
} from "@/lib/agent/streaming-markdown";
import { rehypeTableFit } from "@/lib/agent/table-fit";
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

function stringProperty(node: HastElement | undefined, name: string): string | null {
  const props = node?.properties;
  if (!props) return null;
  const direct = props[name];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const kebab = name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  const alt = props[kebab];
  return typeof alt === "string" && alt.length > 0 ? alt : null;
}

/**
 * The code block still being written, if any. A diagram waits for its closing
 * fence, and Copy waits too, so nobody copies half a command.
 */
const UnclosedFenceContext = createContext<UnclosedFenceInfo | null>(null);

/* ── Code & Mermaid ───────────────────────────────────────────────────── */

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
  xml: "XML",
  css: "CSS",
  md: "Markdown",
  markdown: "Markdown",
  swift: "Swift",
  kotlin: "Kotlin",
  kt: "Kotlin",
  go: "Go",
  rust: "Rust",
  rs: "Rust",
  java: "Java",
  csv: "CSV",
  mermaid: "Mermaid",
};

function rawLanguageOf(code: HastElement | undefined): string | null {
  const className = code?.properties?.className;
  const classes = Array.isArray(className) ? className.map(String) : [];
  const language = classes.find((name) => name.startsWith("language-"))?.slice("language-".length);
  return language ? language.toLowerCase() : null;
}

function languageLabelOf(rawLang: string | null): string | null {
  if (!rawLang) return null;
  return LANGUAGE_LABELS[rawLang] ?? rawLang;
}

/**
 * A fenced block: a header with the language and a copy action, then syntax-highlighted
 * code in the platform monospace, scrolling sideways inside its own box so a long
 * line never widens the answer or the page. The header renders from the first
 * streamed line, so the block does not jump when the fence closes.
 */
function AgentCodeBlock({ node }: { node: HastElement | undefined }) {
  const code = firstElement(node, "code");
  const text = hastText(code ?? node).replace(/\n$/, "");
  const rawLang = rawLanguageOf(code);
  const unclosedFence = useContext(UnclosedFenceContext);
  const writing =
    unclosedFence !== null &&
    unclosedFence.lang === (rawLang ?? "") &&
    unclosedFence.content.trim() === text.trim();
  const language = languageLabelOf(rawLang);
  const { copied, copy } = useCopyConfirmation(text);

  const tokens = useMemo(() => tokenizeCode(text, rawLang), [text, rawLang]);

  if (rawLang === "mermaid") {
    return <AgentMermaidBlock code={text} streaming={writing} />;
  }

  return (
    <div
      data-agent-code-block
      data-agent-code-lang={rawLang ?? undefined}
      className="my-3 overflow-hidden rounded-2xl border border-[color:var(--agent-md-rule)] bg-[color:var(--agent-md-well)] shadow-[0_1px_4px_rgba(15,23,42,0.04)] first:mt-0 last:mb-0 dark:bg-[#0A0A0C] dark:shadow-none"
    >
      <div className="flex h-10 items-center justify-between border-b border-[color:var(--agent-md-rule)] bg-[color:color-mix(in_srgb,var(--app-accent)_4%,var(--agent-md-well))] px-3 dark:bg-white/[0.025]">
        <span
          data-agent-code-language
          className="inline-flex items-center gap-2 text-[12px] font-semibold leading-5 tracking-[0.01em] text-[color:var(--agent-md-muted)]"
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
          disabled={writing}
          aria-label={copied ? "Code copied" : "Copy code"}
          title={copied ? "Copied" : "Copy code"}
          data-agent-copy-code
          className="relative grid size-8 cursor-pointer place-items-center rounded-full text-[color:var(--agent-md-muted)] transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] disabled:pointer-events-none disabled:opacity-0"
        >
          {copied ? (
            <Check aria-hidden className="size-4 text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]" />
          ) : (
            <Copy aria-hidden className="size-4" />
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
        className="m-0 overflow-x-auto p-4 text-[13px] leading-5 text-foreground [tab-size:2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
      >
        {/* The font sits on <code>: preflight gives every code element the app's
            mono token, which is the product sans, and would undo it on <pre>. */}
        <code className="whitespace-pre font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] [font-variant-ligatures:none]">
          {tokens.map((token, idx) =>
            token.kind === "plain" ? (
              token.value
            ) : (
              <span key={idx} className={`agent-md-tok-${token.kind}`}>
                {token.value}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}

/* ── Callouts / Admonitions ───────────────────────────────────────────── */

const CALLOUT_META: Record<
  CalloutKind,
  { label: string; Icon: typeof Info }
> = {
  note: { label: "Note", Icon: Info },
  tip: { label: "Tip", Icon: Lightbulb },
  important: { label: "Important", Icon: CircleAlert },
  warning: { label: "Warning", Icon: TriangleAlert },
  caution: { label: "Caution", Icon: ShieldAlert },
};

function AgentBlockquote({ children, node }: { children?: ReactNode; node: HastElement | undefined }) {
  const rawCallout = stringProperty(node, "dataCallout");
  const calloutKind =
    rawCallout && rawCallout in CALLOUT_META ? (rawCallout as CalloutKind) : null;

  if (calloutKind) {
    const { label, Icon } = CALLOUT_META[calloutKind];
    return (
      <aside
        dir="auto"
        data-agent-callout={calloutKind}
        aria-label={label}
        className={cn(
          "agent-md-callout my-3 rounded-2xl border px-4 py-3 first:mt-0 last:mb-0",
          `agent-md-callout-${calloutKind}`,
        )}
      >
        <div className="agent-md-callout-title mb-1 flex items-center gap-2 text-[13px] font-semibold leading-5">
          <Icon aria-hidden className="size-4 shrink-0" />
          <span>{label}</span>
        </div>
        <div className="min-w-0 leading-6 text-foreground/90">{children}</div>
      </aside>
    );
  }

  return (
    <blockquote
      dir="auto"
      className="my-3 rounded-r-2xl border-l-[3px] border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)]/55 px-4 py-3 leading-6 text-[color:var(--agent-md-quote)] dark:bg-[color:var(--app-accent-tint)]/40 first:mt-0 last:mb-0"
    >
      {children}
    </blockquote>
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
        "absolute start-0 mt-1 grid size-4 place-items-center rounded-[4px]",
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

function headingRenderer(level: 1 | 2 | 3 | 4 | 5 | 6) {
  // The answer's type scale tops out at 18px, below any page title.
  // Sizes and 4px-grid line boxes live in globals.css: the base layer locks
  // h2-h6 to the app title scale with !important, which no utility class can beat.
  const sectionTitle = "mb-2 mt-6 border-b border-[color:var(--agent-md-rule)] pb-1 text-foreground";
  const styles = {
    1: sectionTitle,
    2: sectionTitle,
    3: "mb-2 mt-4 text-[color:var(--agent-md-link)]",
    4: "mb-1 mt-4 text-foreground",
    5: "mb-1 mt-3 text-[color:var(--agent-md-muted)]",
    6: "mb-1 mt-3 text-[color:var(--agent-md-muted)]",
  } as const;
  const TAGS = { 1: "h2", 2: "h3", 3: "h4", 4: "h5", 5: "h6", 6: "h6" } as const;
  const Tag = TAGS[level];
  function Heading({ children, id }: { children?: ReactNode; id?: string }) {
    const sources = useContext(SourcesLabel);
    if (sources && level === 2) {
      return (
        <h2 id={id} data-agent-sources-label className="mb-2 text-[color:var(--agent-md-muted)]">
          {children}
        </h2>
      );
    }
    return (
      <Tag
        dir="auto"
        data-md-heading-level={String(level)}
        className={cn(styles[level], "first:mt-0 last:mb-0")}
      >
        {children}
      </Tag>
    );
  }
  return Heading;
}

/** A line that lists one email, in an answer that can open its emails. */
function useMailRowNumber(node: HastElement | undefined): number | null {
  const rows = useMailRows();
  return useMemo(() => (rows ? mailRowNumber(node) : null), [rows, node]);
}

function Paragraph({ children, node }: { children?: ReactNode } & ExtraProps) {
  const sources = useContext(SourcesLabel);
  const email = useMailRowNumber(node);
  if (sources) return <span className="min-w-0">{children}</span>;
  if (email !== null) {
    return (
      <MailRowNumberContext.Provider value={email}>
        <div className="my-3 first:mt-0 last:mb-0">
          <p dir="auto" className="leading-6 tabular-nums">{children}</p>
          <MailRowActions number={email} />
        </div>
      </MailRowNumberContext.Provider>
    );
  }
  return (
    <p dir="auto" className="my-3 leading-6 tabular-nums first:mt-0 last:mb-0">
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
      className="my-3 list-decimal space-y-2 pl-7 leading-6 tabular-nums marker:font-semibold marker:tabular-nums marker:text-[color:var(--app-accent-deep)] dark:marker:text-[color:var(--app-accent-bright)] first:mt-0 last:mb-0"
    >
      {children}
    </ol>
  );
}

function ListItem({ children, className, id, node }: { children?: ReactNode; className?: string; id?: string } & ExtraProps) {
  const sources = useContext(SourcesLabel);
  const email = useMailRowNumber(node);
  if (sources) {
    return (
      <li id={id} className="agent-md-source flex min-w-0 items-start gap-2 text-[14px] leading-6">
        {children}
      </li>
    );
  }
  const task = className?.includes("task-list-item");
  return (
    <li
      dir="auto"
      // The box hangs in the margin, so bold words, links and nested points flow normally.
      className={cn("leading-6", task ? "relative list-none ps-6" : "pl-1")}
    >
      {email === null ? children : (
        <MailRowNumberContext.Provider value={email}>
          {children}
          <MailRowActions number={email} />
        </MailRowNumberContext.Provider>
      )}
    </li>
  );
}

/* ── Tables ───────────────────────────────────────────────────────────── */

// Keep short labels and numeric figures crisp on one line while allowing
// descriptive cells to wrap cleanly inside the 760px desktop reading column.
const SHORT_LABEL_CHARACTERS = 18;
const LONG_WORD_CHARACTERS = 26;
const NUMERIC_CELL_RE = /^[+-]?(?:\$[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?%?|~?\$[\d,]+(?:\.\d+)?)$/;

function isNumericCell(node: HastElement | undefined): boolean {
  const raw = hastText(node).trim();
  return raw.length > 0 && NUMERIC_CELL_RE.test(raw);
}

function resolveCellAlignment(
  style: React.CSSProperties | undefined,
  node: HastElement | undefined,
): "left" | "center" | "right" | null {
  const fromStyle = style?.textAlign;
  if (fromStyle === "left" || fromStyle === "center" || fromStyle === "right") {
    return fromStyle;
  }
  const fromProp = stringProperty(node, "align");
  if (fromProp === "left" || fromProp === "center" || fromProp === "right") {
    return fromProp;
  }
  return null;
}

const ALIGN_CLASS: Record<"left" | "center" | "right", string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

function cellClassName(
  node: HastElement | undefined,
  explicitAlign: "left" | "center" | "right" | null,
): string {
  const raw = hastText(node).trim();
  const alignClass = explicitAlign ? ALIGN_CLASS[explicitAlign] : null;

  if (isNumericCell(node)) {
    return cn(
      "whitespace-nowrap font-semibold tabular-nums text-foreground",
      alignClass ?? "text-right",
    );
  }
  if (raw.length <= SHORT_LABEL_CHARACTERS) {
    return cn("whitespace-nowrap", alignClass);
  }
  // An address or link keeps to one line where there is room for it.
  const longWord = raw.split(/\s+/).some((word) => word.length > LONG_WORD_CHARACTERS);
  return cn("min-w-[5.5rem] whitespace-normal break-words leading-5", !longWord && "max-w-[14rem]", alignClass);
}

// Module scope on purpose: a components map rebuilt per render gives every
// node a new component type on every streamed token, so React would remount
// the whole answer (and reset a code block's Copied state) as it streams.
const components: Components = {
  h1: headingRenderer(1),
  h2: headingRenderer(2),
  h3: headingRenderer(3),
  h4: headingRenderer(4),
  h5: headingRenderer(5),
  h6: headingRenderer(6),
  p: Paragraph,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic text-foreground/95">{children}</em>,
  del: ({ children }) => (
    <del className="text-[color:var(--agent-md-muted)] line-through decoration-[color:var(--agent-md-muted)]/75">
      {children}
    </del>
  ),
  ul: ({ children, className: listClass }) => (
    <ul
      className={cn(
        "my-3 list-disc space-y-2 pl-5 leading-6 tabular-nums marker:text-[color:var(--app-accent)] first:mt-0 last:mb-0",
        listClass?.includes("contains-task-list") && "list-none pl-0",
      )}
    >
      {children}
    </ul>
  ),
  ol: ({ children, start }) => <OrderedList start={start}>{children}</OrderedList>,
  li: ({ children, className: itemClass, id, node }) => (
    <ListItem className={itemClass} id={id} node={node}>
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
  div: ({ children, node, className }) => {
    const mathKind = stringProperty(node, "dataAgentMath");
    const mathExpr = stringProperty(node, "dataMathExpr");
    if (mathKind === "block" && mathExpr) {
      return <AgentMath expression={mathExpr} display />;
    }
    return <div className={className}>{children}</div>;
  },
  span: ({ children, node, className }) => {
    const mathKind = stringProperty(node, "dataAgentMath");
    const mathExpr = stringProperty(node, "dataMathExpr");
    if (mathKind === "inline" && mathExpr) {
      return <AgentMath expression={mathExpr} display={false} />;
    }
    return <span className={className}>{children}</span>;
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
    <code className="rounded-md border border-[color:var(--app-accent-border)]/35 bg-[color:color-mix(in_srgb,var(--app-accent)_5%,var(--agent-md-well))] px-1 py-0 font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] text-[0.85em] text-foreground [font-variant-ligatures:none] [overflow-wrap:anywhere]">
      {children}
    </code>
  ),
  pre: ({ node }) => <AgentCodeBlock node={node} />,
  blockquote: ({ children, node }) => <AgentBlockquote node={node}>{children}</AgentBlockquote>,
  hr: () => (
    <hr className="my-4 h-px border-0 bg-gradient-to-r from-transparent via-[color:var(--app-accent-border)] to-transparent" />
  ),
  table: ({ children, node }) => {
    const stack = stringProperty(node, "dataStack") ?? undefined;
    // A reply shrinks to its content. Stacked-always tables align to the shared
    // 32rem Muse card width; tables that stay tabular on desktop keep the full
    // reading track so columns are never squeezed.
    return (
      <div
        className={cn(
          "my-3 first:mt-0 last:mb-0",
          stack && (stack === "always" ? "grid grid-cols-[minmax(0,32rem)]" : "grid grid-cols-[minmax(0,46rem)]"),
        )}
      >
        <div
          data-agent-table-scroll
          data-stack={stack}
          role="region"
          aria-label="Table"
          tabIndex={0}
          className={cn(
            "max-w-full scroll-mt-[max(calc(var(--one-chat-top-bar-height,56px)_+_var(--agent-chat-header-safe-top,0px)_+_1.5rem),calc(var(--agent-chat-header-height,67px)_+_1.5rem))] overflow-x-auto [--agent-md-muted:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--agent-md-rule:color-mix(in_oklab,var(--foreground)_10%,transparent)] [--agent-md-surface:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--agent-md-well:color-mix(in_oklab,var(--foreground)_10%,var(--background))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]",
            ONE_CHAT_MUSE_SURFACE_CLASSNAME,
            stack && "@container",
          )}
        >
          <table role="table" className="agent-md-table w-full border-separate border-spacing-0 text-left text-[13px] leading-5 tabular-nums [&_tbody_tr]:transition-colors">
            {children}
          </table>
        </div>
      </div>
    );
  },
  tr: ({ children }) => <tr role="row">{children}</tr>,
  th: ({ children, style, node }) => {
    const explicitAlign = resolveCellAlignment(style, node);
    return (
      <th
        role="columnheader"
        dir="auto"
        style={explicitAlign ? { ...style, textAlign: explicitAlign } : style}
        className={cn(
          "max-w-[14rem] whitespace-normal bg-[color:var(--agent-md-well)] px-3 py-2 text-[11px] font-semibold uppercase leading-4 tracking-[0.05em] text-[color:var(--agent-md-muted)] shadow-[inset_0_-1px_0_var(--agent-md-rule)]",
          explicitAlign ? ALIGN_CLASS[explicitAlign] : null,
        )}
      >
        {children}
      </th>
    );
  },
  td: ({ children, style, node }) => {
    const explicitAlign = resolveCellAlignment(style, node);
    const hasContent = hastText(node).trim().length > 0 || (node?.children?.length ?? 0) > 0;
    return (
      <td
        role="cell"
        data-label={stringProperty(node, "dataLabel") ?? undefined}
        dir="auto"
        style={explicitAlign ? { ...style, textAlign: explicitAlign } : style}
        className={cn("px-3 py-2 align-top leading-5", cellClassName(node, explicitAlign))}
      >
        {hasContent ? <span className="agent-md-cell-value">{children}</span> : null}
      </td>
    );
  },
};

const REMARK_PLUGINS = [
  remarkGfm,
  remarkCalloutAdmonitions,
  remarkSafeMath,
  remarkChatTextSpacing,
  remarkChatPhoneLinks,
  remarkSoftLineBreaks,
];

const REHYPE_PLUGINS = [rehypeTableFit];

export const ReplyPresentationContext = createContext<ReplyPresentation | null>(null);

// Finished parts of a reply stay as they are while its last lines stream in.
const AgentMarkdownSection = memo(function AgentMarkdownSection({
  content,
  clobberPrefix,
}: {
  content: string;
  clobberPrefix: string;
}) {
  const presentation = useContext(ReplyPresentationContext);
  const plugins = useMemo(() => presentation
    ? [...REMARK_PLUGINS, () => remarkReplyPresentation(presentation)]
    : REMARK_PLUGINS, [presentation]);
  return (
    <ReactMarkdown
      remarkPlugins={plugins}
      rehypePlugins={REHYPE_PLUGINS}
      remarkRehypeOptions={{
        clobberPrefix,
        footnoteLabel: "Sources",
        footnoteLabelProperties: {},
      }}
      urlTransform={chatUrlTransform}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
});

function AgentDetailsBlock({
  summary,
  body,
  defaultOpen,
  clobberPrefix,
}: {
  summary: string;
  body: string;
  defaultOpen: boolean;
  clobberPrefix: string;
}) {
  return (
    <details
      open={defaultOpen}
      data-agent-details
      className="agent-md-details my-3 overflow-hidden rounded-2xl border border-[color:var(--agent-md-rule)] bg-[color:var(--agent-md-well)]/60 first:mt-0 last:mb-0 dark:bg-[#0A0A0C]/80"
    >
      <summary
        data-agent-details-summary
        className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-[14px] font-semibold leading-5 text-foreground transition-colors hover:bg-foreground/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
      >
        <span className="min-w-0 break-words">{summary}</span>
        <ChevronDown
          aria-hidden
          data-agent-details-chevron
          className="size-4 shrink-0 text-[color:var(--agent-md-muted)] transition-transform"
        />
      </summary>
      {body ? (
        <div
          data-agent-details-body
          className="border-t border-[color:var(--agent-md-rule)] px-4 py-3 leading-6"
        >
          <AgentMarkdownSection content={body} clobberPrefix={clobberPrefix} />
        </div>
      ) : null}
    </details>
  );
}

export const AgentMarkdown = memo(function AgentMarkdown({
  text,
  className,
  onChatAction,
  isStreaming = false,
}: {
  text: string;
  isStreaming?: boolean;
  className?: string;
  onChatAction?: (prompt: string) => void;
}) {
  // Footnote ids are prefixed per answer, so answer two's [1] can never jump
  // to answer one's source list.
  const clobberPrefix = `am-${useId().replace(/[^a-zA-Z0-9]/g, "")}-`;

  const { segments, unclosedFence } = useMemo(() => {
    const stabilized = isStreaming ? stabilizeStreamingMarkdown(text) : text;
    return {
      segments: splitMarkdownCollapsibles(stabilized),
      unclosedFence: isStreaming ? getUnclosedFenceInfo(text) : null,
    };
  }, [text, isStreaming]);

  return (
    <AgentChatActionContext.Provider value={onChatAction}>
      <UnclosedFenceContext.Provider value={unclosedFence}>
        <div
          data-slot="markdown"
          className={cn("agent-markdown min-w-0 break-words", className)}
        >
          {segments.length === 1 && segments[0]!.type === "markdown" ? (
            <AgentMarkdownSection content={segments[0]!.content} clobberPrefix={clobberPrefix} />
          ) : (
            segments.map((segment, index) =>
              segment.type === "details" ? (
                <AgentDetailsBlock
                  key={`details-${index}`}
                  summary={segment.summary}
                  body={segment.body}
                  defaultOpen={segment.defaultOpen}
                  clobberPrefix={`${clobberPrefix}d${index}-`}
                />
              ) : (
                <AgentMarkdownSection
                  key={`md-${index}`}
                  content={segment.content}
                  clobberPrefix={`${clobberPrefix}m${index}-`}
                />
              ),
            )
          )}
        </div>
      </UnclosedFenceContext.Provider>
    </AgentChatActionContext.Provider>
  );
});
