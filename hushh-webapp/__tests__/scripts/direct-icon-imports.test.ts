// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { rewriteIconImports } from "../../scripts/testing/direct-icon-imports";

const root = path.resolve(__dirname, "../..");
const directory = path.join(root, "node_modules/@phosphor-icons/react/dist/csr");
const rewrite = (code: string) => rewriteIconImports(code, directory);

describe("direct icon imports", () => {
  it("loads only the named icons and keeps local names and line numbers", () => {
    const code = 'import {\n  Bank, // money\n  HouseIcon as Home,\n  type Icon,\n} from "@phosphor-icons/react";\nuse(Bank, Home);\n';
    expect(rewrite(code)).toBe(
      'import { Bank as Bank } from "@phosphor-icons/react/dist/csr/Bank"; ' +
        'import { HouseIcon as Home } from "@phosphor-icons/react/dist/csr/House";\n\n\n\n\nuse(Bank, Home);\n',
    );
  });

  it("turns a namespace import into the members the file reads", () => {
    expect(rewrite('import * as P from "@phosphor-icons/react";\nuse(P.Bank, P.Bank);\n')).toBe(
      'import { Bank as P_Bank } from "@phosphor-icons/react/dist/csr/Bank"; const P = { Bank: P_Bank };\nuse(P.Bank, P.Bank);\n',
    );
  });

  it.each([
    ["an unknown export", 'import { IconContext } from "@phosphor-icons/react";\n'],
    ["a computed member", 'import * as P from "@phosphor-icons/react";\nuse(P[name], P.Bank);\n'],
    ["a namespace passed on", 'import * as P from "@phosphor-icons/react";\nuse(P, P.Bank);\n'],
    ["a dynamic import", 'const icons = await import("@phosphor-icons/react");\n'],
    ["a type import", 'import type { Icon } from "@phosphor-icons/react";\n'],
    ["the server entry", 'import { Bank } from "@phosphor-icons/react/ssr";\n'],
  ])("leaves %s on the package entry", (_name, code) => {
    expect(rewrite(code)).toBe(code);
  });

  it("covers every icon file in the app, so none loads the whole library", () => {
    const icons = path.join(root, "components/icons");
    const files = readdirSync(icons, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
    const whole = files.filter((file) =>
      /^import (?!type\b)[^;]*from\s*["']@phosphor-icons\/react["']/m.test(rewrite(readFileSync(path.join(icons, file), "utf8"))));
    expect(files.length).toBeGreaterThan(0);
    expect(whole).toEqual([]);
  });
});
