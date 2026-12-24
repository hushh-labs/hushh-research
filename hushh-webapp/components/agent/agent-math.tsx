"use client";

import { memo, useEffect, useState } from "react";

type KatexModule = typeof import("katex");

let katexPromise: Promise<KatexModule> | null = null;
let cachedKatex: KatexModule | null = null;

function loadKatex(): Promise<KatexModule> {
  if (!katexPromise) {
    katexPromise = import("katex").then((mod) => {
      cachedKatex = mod;
      return mod;
    });
  }
  return katexPromise;
}

function renderMathMl(katex: KatexModule, expression: string, displayMode: boolean): string {
  const api = katex.default ?? katex;
  // Use native MathML output: zero remote font fetches, crisp scaling in
  // Chromium + WebKit, native accessibility, and strict trust: false safety.
  return api.renderToString(expression, {
    displayMode,
    output: "mathml",
    throwOnError: false,
    strict: "ignore",
    trust: false,
  });
}

/**
 * Lazy-loaded KaTeX MathML renderer for inline (`$...$`) and display (`$$...$$`) math.
 */
export const AgentMath = memo(function AgentMath({
  expression,
  display,
}: {
  expression: string;
  display: boolean;
}) {
  const [html, setHtml] = useState<string | null>(() =>
    cachedKatex ? renderMathMl(cachedKatex, expression, display) : null,
  );

  useEffect(() => {
    let cancelled = false;
    if (cachedKatex) {
      setHtml(renderMathMl(cachedKatex, expression, display));
      return;
    }
    void loadKatex()
      .then((mod) => {
        if (cancelled) return;
        setHtml(renderMathMl(mod, expression, display));
      })
      .catch(() => {
        if (!cancelled) setHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [expression, display]);

  if (display) {
    return (
      <div
        data-agent-math-rendered="block"
        role="region"
        aria-label="Math equation"
        tabIndex={0}
        className="agent-md-math-block my-3 overflow-x-auto rounded-2xl border border-[color:var(--agent-md-rule)] bg-[color:var(--agent-md-well)] px-4 py-3 text-center leading-6 text-foreground first:mt-0 last:mb-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] dark:bg-[#0A0A0C]"
      >
        {html ? (
          <span
            className="inline-block"
            // Rendered locally by KaTeX with `trust: false` and `output: "mathml"`.
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          <code className="font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] text-[13px] leading-5">
            {expression}
          </code>
        )}
      </div>
    );
  }

  return (
    <span
      data-agent-math-rendered="inline"
      className="agent-md-math-inline inline-block px-1 align-baseline text-foreground"
    >
      {html ? (
        <span
          // Rendered locally by KaTeX with `trust: false` and `output: "mathml"`.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <code className="font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] text-[0.88em]">
          {expression}
        </code>
      )}
    </span>
  );
});
