"use client";

/**
 * ProseMarkdown — the single long-form renderer for the Research & Papers
 * surface (PCHP specification + protocol blog). The webapp has no
 * @tailwindcss/typography plugin, so prose styling is expressed here with the
 * design-system tokens used elsewhere in app-ui. Bodies are authored as
 * GitHub-flavored Markdown strings (see lib/research/*), which keeps the spec
 * and blog easy to edit and easy for external contributors to fork.
 */

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";

export function ProseMarkdown({
  children,
  className,
}: {
  children: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "max-w-none min-w-0 text-one-body text-foreground/90",
        className
      )}
      data-slot="prose-markdown"
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h2: ({ children }) => (
            <h2 className="mt-8 mb-3 scroll-mt-24 text-one-heading font-semibold text-foreground first:mt-0">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mt-6 mb-2 text-one-heading font-semibold text-foreground">
              {children}
            </h3>
          ),
          h4: ({ children }) => (
            <h4 className="mt-5 mb-2 text-one-caption font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              {children}
            </h4>
          ),
          p: ({ children }) => (
            <p className="my-3.5 text-one-body text-foreground/90">{children}</p>
          ),
          ul: ({ children }) => (
            <ul className="my-3.5 ml-5 list-disc space-y-1.5 text-one-body marker:text-muted-foreground/60">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className="my-3.5 ml-5 list-decimal space-y-1.5 text-one-body marker:text-muted-foreground/60">
              {children}
            </ol>
          ),
          li: ({ children }) => <li className="pl-1 text-one-body">{children}</li>,
          a: ({ children, href }) => (
            <a
              href={href}
              className="font-medium text-sky-700 underline decoration-sky-400/40 underline-offset-2 transition-colors hover:decoration-sky-500 dark:text-sky-300"
              {...(href?.startsWith("http")
                ? { target: "_blank", rel: "noopener noreferrer" }
                : {})}
            >
              {children}
            </a>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-foreground">{children}</strong>
          ),
          blockquote: ({ children }) => (
            <blockquote className="my-5 border-l-2 border-sky-400/50 bg-sky-500/[0.04] py-1.5 pl-4 pr-3 text-one-body text-foreground/80 italic dark:border-sky-400/40">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-8 border-border/60" />,
          code: ({ className: codeClass, children }) => {
            const isBlock = Boolean(codeClass);
            if (isBlock) {
              return (
                <code className="block font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-foreground/90">
                  {children}
                </code>
              );
            }
            return (
              <code className="rounded-md border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-foreground break-words">
                {children}
              </code>
            );
          },
          pre: ({ children }) => (
            <div
              data-no-route-swipe
              data-swipe-views-horizontal-scroll
              className="my-5 max-w-full min-w-0 overflow-x-auto overscroll-x-contain rounded-[var(--app-card-radius-feature)] border border-border/60 bg-muted/40 [-webkit-overflow-scrolling:touch]"
            >
              <pre className="w-max min-w-full p-4 font-mono text-[length:var(--one-type-caption-size)] leading-[var(--one-type-caption-line)] text-foreground/90">
                {children}
              </pre>
            </div>
          ),
          table: ({ children }) => (
            <div data-no-route-swipe data-swipe-views-horizontal-scroll className="my-5 max-w-full min-w-0 overflow-x-auto overscroll-x-contain rounded-[var(--app-card-radius-feature)] border border-border/60 [-webkit-overflow-scrolling:touch]">
              <table className="w-full min-w-max border-collapse text-one-body">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-muted/50 text-left">{children}</thead>
          ),
          th: ({ children }) => (
            <th className="border-b border-border/60 px-3 py-2 text-one-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-b border-border/40 px-3 py-2 align-top text-one-body text-foreground/90">
              {children}
            </td>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
