import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

import postcss from "postcss";
import { describe, expect, it } from "vitest";

const namespace = /^--(?:app|morphy)-[\w-]+$/;
const references = /var\(\s*(--(?:app|morphy)-[\w-]+)\s*([,)])/gi;

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.isFile() && /\.(?:css|[cm]?[jt]sx?|mdx|svg|json)$/.test(path) ? [path] : [];
  });
}

/** Check literal token names, not the cascade or the validity of computed colors. */
function missingTokens(paths: string[], read: (path: string) => string) {
  const global = new Set<string>();
  const visited = new Set<string>();
  const required: { path: string; line: number; name: string; local: Set<string> }[] = [];

  function visit(path: string, shared = false) {
    if (visited.has(path)) return;
    visited.add(path);
    const source = read(path);
    const local = shared ? global : new Set<string>();

    function scan(value: string, firstLine: number) {
      let line = firstLine;
      let cursor = 0;
      for (const match of value.matchAll(references)) {
        // Optional native/layout overrides are safe only with a nonempty fallback.
        // Stop at the comma so a nested var() still gets checked independently.
        if (match[2] === "," && /^\s*[^\s),]/.test(value.slice(match.index + match[0].length))) continue;
        line += value.slice(cursor, match.index).split("\n").length - 1;
        cursor = match.index;
        required.push({ path, line, name: match[1]!, local });
      }
    }

    if (path.endsWith(".css")) {
      const sheet = postcss.parse(source, { from: path });
      sheet.walkAtRules("import", (rule) => {
        const relative = /^(?:url\(\s*)?["'](\.[^"']+\.css)["']/.exec(rule.params)?.[1];
        if (relative) visit(join(dirname(path), relative), shared);
      });
      sheet.walkDecls((decl) => {
        if (namespace.test(decl.prop) && decl.value.trim()) local.add(decl.prop);
        scan(decl.value, decl.source?.start?.line ?? 1);
      });
      return;
    }

    if (!source.includes("--app-") && !source.includes("--morphy-")) return;
    const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, (comment) => comment.replace(/[^\n]/g, " "));
    // The app provider supplies inherited shell offsets. A component's inline
    // style or a scoped module must not hide a missing token on another page.
    const assignments = path === normalize("app/providers.tsx") ? global : local;
    for (const match of code.matchAll(/["'](--(?:app|morphy)-[\w-]+)["']\s*:/g)) {
      assignments.add(match[1]!);
    }
    for (const match of code.matchAll(/\.setProperty\(\s*["'](--(?:app|morphy)-[\w-]+)["']\s*,/g)) {
      assignments.add(match[1]!);
    }
    scan(code, 1);
  }

  const layout = normalize("app/layout.tsx");
  // Only side-effect CSS imports at the root provide app-wide definitions.
  for (const match of read(layout).matchAll(/^\s*import\s*["'](\.\.?\/[^"']+\.css)["']/gm)) {
    visit(join(dirname(layout), match[1]!), true);
  }
  for (const path of paths) visit(path);
  return required
    .filter(({ name, local }) => !global.has(name) && !local.has(name))
    .map(({ path, line, name }) => `${path}:${line} ${name}`)
    .sort();
}

describe("App and Morphy CSS custom properties", () => {
  it("resolves every required token in app and components", () => {
    const paths = [...sources("app"), ...sources("components")];
    expect(missingTokens(paths, (path) => readFileSync(path, "utf8"))).toEqual([]);
  });

  it("checks nested fallbacks, ignores comments and keeps module definitions local", () => {
    const fixture = new Map([
      ["app/layout.tsx", 'import "./globals.css";'],
      ["app/globals.css", '@import "../motion.css"; :root { --app-label: black; /* --app-ghost: red; */ }'],
      ["motion.css", ":root { --morphy-speed: 150ms; }"],
      ["app/providers.tsx", 'const style = { "--app-offset": "1px" };'],
      ["a.module.css", ".a { --app-local: red; color: var(--app-local); transition-duration: var(--morphy-speed); }"],
      ["b.module.css", ".b { color: var(--app-local); background: var(--app-ghost); }"],
      ["row.tsx", [
        'root.style.setProperty("--app-row", "1px");',
        'const ok = "var(--app-row) var(--app-offset) var(--app-optional, var(--app-label))";',
        '// "--app-typo": "red"',
        'const bad = "shadow-[0_0_var(--app-typo)] var(--app-empty, ) var(--app-opt, var( --morphy-typo ))";',
      ].join("\n")],
    ]);
    expect(missingTokens([...fixture.keys()], (path) => fixture.get(path.replaceAll("\\", "/"))!)).toEqual([
      "b.module.css:1 --app-ghost",
      "b.module.css:1 --app-local",
      "row.tsx:4 --app-empty",
      "row.tsx:4 --app-typo",
      "row.tsx:4 --morphy-typo",
    ]);
  });
});
