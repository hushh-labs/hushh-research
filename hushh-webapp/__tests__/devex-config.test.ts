import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import packageJson from "../package.json";
import tsconfig from "../tsconfig.json";

const webappRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

describe("DevEx configuration integrity", () => {
  it("keeps the package typecheck script aligned with the TypeScript project config", () => {
    expect(packageJson.scripts.typecheck).toBe("tsc --noEmit");

    expect(tsconfig.compilerOptions.noEmit).toBe(true);
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.compilerOptions.moduleResolution).toBe("bundler");
    expect(tsconfig.include).toEqual(
      expect.arrayContaining(["app/**/*.ts", "lib/**/*.ts"]),
    );
  });

  it("rejects a hardcoded Puppy connect command outside its one owner", async () => {
    const eslint = new ESLint({ cwd: webappRoot });
    const banned = (messages: { ruleId: string | null; message: string }[]) =>
      messages.some(
        (m) => m.ruleId === "no-restricted-syntax" && m.message.includes("puppyConnectCommand"),
      );
    for (const code of [
      'export const a = "Run /hussh-one connect in Hermes.";',
      "export const b = (lane: string) => `Run /hussh-one connect ${lane}.`;",
      "export const J = () => <code>/hussh-one connect</code>;",
    ]) {
      const [result] = await eslint.lintText(code, { filePath: "components/agent/probe.tsx" });
      expect(banned(result?.messages ?? []), code).toBe(true);
    }
    const [other] = await eslint.lintText('export const c = "Run /hussh-one status.";', {
      filePath: "components/agent/probe.tsx",
    });
    expect(banned(other?.messages ?? [])).toBe(false);
    const [owner] = await eslint.lintText('export const d = "/hussh-one connect dev";', {
      filePath: "lib/services/puppy-one-service.ts",
    });
    expect(banned(owner?.messages ?? [])).toBe(false);
    // The app-source block must keep the general bans it re-declares.
    const [direct] = await eslint.lintText('export const e = () => fetch("/x");', {
      filePath: "components/agent/probe.tsx",
    });
    expect(direct?.messages.some((m) => m.message.startsWith("Direct fetch()"))).toBe(true);
  });

  it("enforces design-system import boundaries inside components/ui", async () => {
    const eslint = new ESLint({ cwd: webappRoot });
    const boundaryRules = new Set([
      "no-restricted-imports",
      "import/no-restricted-paths",
    ]);

    const forbiddenStatic = [
      {
        code: 'import { apiFetch } from "@/lib/services/api-client";',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'import Home from "@/app/page";',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'import { BootSurface } from "@/components/app-ui/boot-surface";',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'import { BootSurface } from "../app-ui/boot-surface";',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'import { BootSurface } from "../../app-ui/boot-surface";',
        filePath: "components/ui/nested/boundary-probe.tsx",
      },
      {
        code: 'import Home from "../../../app/page";',
        filePath: "components/ui/nested/boundary-probe.tsx",
      },
    ];
    for (const { code, filePath } of forbiddenStatic) {
      const [result] = await eslint.lintText(code, { filePath });
      expect(
        result?.messages.some((m) => m.ruleId === "no-restricted-imports"),
        `${filePath}: ${code}`,
      ).toBe(true);
    }

    const forbiddenDynamic = [
      {
        code: 'export const load = () => import("@/lib/services/api-service");',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'export const load = () => import("@/app/page");',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'export const load = () => import("@/components/app-ui/hushh-loader");',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'export const load = () => import("../../lib/services/api-service");',
        filePath: "components/ui/boundary-probe.tsx",
      },
      {
        code: 'export const load = () => import("../../../app/page");',
        filePath: "components/ui/nested/boundary-probe.tsx",
      },
      {
        code: 'export const load = () => import("../../app-ui/hushh-loader");',
        filePath: "components/ui/nested/boundary-probe.tsx",
      },
    ];
    for (const { code, filePath } of forbiddenDynamic) {
      const [result] = await eslint.lintText(code, { filePath });
      expect(
        result?.messages.some((m) => m.ruleId === "import/no-restricted-paths"),
        `${filePath}: ${code}`,
      ).toBe(true);
    }

    const [allowedInUi] = await eslint.lintText(
      'import { cn } from "@/lib/utils";\nimport { Button } from "@/components/ui/button";\nexport const loadUtils = () => import("@/lib/utils");\nexport { cn, Button };',
      { filePath: "components/ui/boundary-probe.tsx" },
    );
    expect(
      allowedInUi?.messages.some((m) => boundaryRules.has(m.ruleId ?? "")),
    ).toBe(false);

    const [allowedOutsideUi] = await eslint.lintText(
      'import { ApiService } from "@/lib/services/api-service";\nexport const loadApi = () => import("@/lib/services/api-service");\nexport { ApiService };',
      { filePath: "components/app-ui/boundary-probe.tsx" },
    );
    expect(
      allowedOutsideUi?.messages.some((m) => boundaryRules.has(m.ruleId ?? "")),
    ).toBe(false);
  });
});
