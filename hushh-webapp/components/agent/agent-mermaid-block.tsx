"use client";

import { memo, useEffect, useId, useState } from "react";

import { useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { Check, Code2, Copy } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";

type MermaidModule = typeof import("mermaid");

let mermaidPromise: Promise<MermaidModule> | null = null;
let lastInitializedTheme: "dark" | "neutral" | null = null;

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid");
  }
  return mermaidPromise;
}

function readIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

/**
 * Error-isolated Mermaid diagram renderer.
 *
 * - While `streaming` is true (fence unclosed), shows a quiet neutral
 *   placeholder so half-streamed syntax never flashes broken SVGs.
 * - Lazy-loads `mermaid` once the fence closes, syncs Light/Dark theme,
 *   and offers Source/Diagram toggle plus Copy source.
 */
export const AgentMermaidBlock = memo(function AgentMermaidBlock({
  code,
  streaming = false,
}: {
  code: string;
  streaming?: boolean;
}) {
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [isDark, setIsDark] = useState<boolean>(readIsDarkTheme);
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const { copied, copy } = useCopyConfirmation(code);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setIsDark(document.documentElement.classList.contains("dark"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (streaming || !code.trim()) {
      setSvg(null);
      setFailed(false);
      return;
    }

    let cancelled = false;
    const renderId = `agent-mermaid-${rawId}-${isDark ? "dark" : "light"}`;

    void loadMermaid()
      .then(async (mod) => {
        if (cancelled) return;
        const mermaid = mod.default;
        const targetTheme = isDark ? "dark" : "neutral";
        if (lastInitializedTheme !== targetTheme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            suppressErrorRendering: true,
            theme: targetTheme,
            fontFamily: "inherit",
            flowchart: { useMaxWidth: true, htmlLabels: false },
            sequence: { useMaxWidth: true },
          });
          lastInitializedTheme = targetTheme;
        }
        const rendered = await mermaid.render(renderId, code);
        if (!cancelled) {
          setSvg(rendered.svg);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSvg(null);
          setFailed(true);
        }
        // Clean up any detached error container Mermaid may have inserted.
        if (typeof document !== "undefined") {
          document.getElementById(`d${renderId}`)?.remove();
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, isDark, rawId, streaming]);

  return (
    <div
      data-agent-mermaid-block
      data-agent-mermaid-state={streaming ? "streaming" : failed ? "fallback" : svg ? "rendered" : "loading"}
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
          Mermaid
        </span>
        <div className="flex items-center gap-1">
          {!streaming && svg ? (
            <button
              type="button"
              onClick={() => setShowSource((prev) => !prev)}
              aria-pressed={showSource}
              aria-label={showSource ? "Show rendered diagram" : "Show Mermaid source"}
              title={showSource ? "Show diagram" : "View source"}
              data-agent-mermaid-toggle
              className="relative grid size-8 cursor-pointer place-items-center rounded-full text-[color:var(--agent-md-muted)] transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
            >
              <Code2 aria-hidden className="size-4" />
              <MaterialRipple variant="none" effect="glass" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={copied ? "Code copied" : "Copy code"}
            title={copied ? "Copied" : "Copy diagram source"}
            data-agent-copy-code
            className="relative grid size-8 cursor-pointer place-items-center rounded-full text-[color:var(--agent-md-muted)] transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
          >
            {copied ? (
              <Check aria-hidden className="size-4 text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]" />
            ) : (
              <Copy aria-hidden className="size-4" />
            )}
            <span aria-live="polite" className="sr-only">
              {copied ? "Diagram source copied to clipboard" : ""}
            </span>
            <MaterialRipple variant="none" effect="glass" />
          </button>
        </div>
      </div>

      {streaming ? (
        <div
          data-agent-mermaid-placeholder
          className="p-4 text-[13px] leading-5 text-[color:var(--agent-md-muted)]"
        >
          Preparing diagram...
        </div>
      ) : showSource || failed || !svg ? (
        <pre
          data-agent-code-scroll
          role="region"
          aria-label="Mermaid source"
          tabIndex={0}
          className="m-0 overflow-x-auto p-4 text-[13px] leading-5 text-foreground [tab-size:2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
        >
          <code className="whitespace-pre font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] [font-variant-ligatures:none]">
            {code}
          </code>
        </pre>
      ) : (
        <div
          data-agent-mermaid-canvas
          role="region"
          aria-label="Mermaid diagram"
          tabIndex={0}
          className="agent-md-mermaid overflow-x-auto p-4 leading-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
          // Rendered locally by Mermaid with `securityLevel: "strict"`.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
    </div>
  );
});
