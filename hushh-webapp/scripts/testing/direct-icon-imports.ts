// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vitest/config";

const PACKAGE = "@phosphor-icons/react";
const NAMED = /^import\s*\{([^}]*)\}\s*from\s*["']@phosphor-icons\/react["'];?/gm;
const NAMESPACE = /^import\s*\*\s*as\s+(\w+)\s+from\s*["']@phosphor-icons\/react["'];?/gm;

/** The package's own file for one exported icon, or null for anything else it exports. */
function iconFile(directory: string, name: string): string | null {
  for (const file of [name, name.replace(/Icon$/, "")]) {
    if (file && existsSync(path.join(directory, `${file}.es.js`))) return `${PACKAGE}/dist/csr/${file}`;
  }
  return null;
}

/**
 * The package entry loads every icon, once per test file. Point each import at
 * the icons it names, as Next's optimizePackageImports does for the app. Any
 * form this does not recognise keeps the package entry: correct, only slower.
 */
export function rewriteIconImports(code: string, directory: string): string {
  const statement = (names: [imported: string, local: string][], original: string, tail = "") => {
    const imports: string[] = [];
    for (const [imported, local] of names) {
      const file = iconFile(directory, imported);
      if (!file) return original;
      imports.push(`import { ${imported} as ${local} } from "${file}";`);
    }
    // Keep the line count, so stack traces still point at the source.
    return imports.join(" ") + tail + "\n".repeat(original.split("\n").length - 1);
  };
  return code
    .replace(NAMED, (original: string, list: string) => {
      const names = list.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").split(",").map((name) => name.trim())
        .filter((name) => name && !name.startsWith("type "));
      return statement(names.map((name) => {
        const [imported = "", local = imported] = name.split(/\s+as\s+/);
        return [imported, local];
      }), original);
    })
    .replace(NAMESPACE, (original: string, space: string) => {
      const rest = code.replace(original, "");
      if (new RegExp(`\\b${space}\\s*[^\\s.\\w]|typeof\\s+${space}\\b`).test(rest)) return original;
      const names = [...new Set([...rest.matchAll(new RegExp(`\\b${space}\\.(\\w+)`, "g"))].map((match) => match[1]!))];
      return statement(names.map((name) => [name, `${space}_${name}`]), original,
        ` const ${space} = { ${names.map((name) => `${name}: ${space}_${name}`).join(", ")} };`);
    });
}

export function directIconImports(root: string): Plugin {
  const directory = path.join(root, "node_modules", PACKAGE, "dist/csr");
  return {
    name: "direct-icon-imports",
    enforce: "pre",
    transform(code, id) {
      if (id.includes("/node_modules/") || !code.includes(PACKAGE)) return null;
      const next = rewriteIconImports(code, directory);
      return next === code ? null : { code: next, map: null };
    },
  };
}
