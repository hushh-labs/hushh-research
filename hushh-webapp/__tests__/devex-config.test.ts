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

  it("enforces design-system import boundaries inside components/ui", async () => {
    const eslint = new ESLint({ cwd: webappRoot });

    const forbidden = [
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
    for (const { code, filePath } of forbidden) {
      const [result] = await eslint.lintText(code, { filePath });
      expect(
        result?.messages.some((m) => m.ruleId === "no-restricted-imports"),
        `${filePath}: ${code}`,
      ).toBe(true);
    }

    const [allowedInUi] = await eslint.lintText(
      'import { cn } from "@/lib/utils";\nimport { Button } from "@/components/ui/button";\nexport { cn, Button };',
      { filePath: "components/ui/boundary-probe.tsx" },
    );
    expect(
      allowedInUi?.messages.some((m) => m.ruleId === "no-restricted-imports"),
    ).toBe(false);

    const [allowedOutsideUi] = await eslint.lintText(
      'import { apiFetch } from "@/lib/services/api-client";\nexport { apiFetch };',
      { filePath: "components/app-ui/boundary-probe.tsx" },
    );
    expect(
      allowedOutsideUi?.messages.some(
        (m) => m.ruleId === "no-restricted-imports",
      ),
    ).toBe(false);
  });
});
