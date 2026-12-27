import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (relativePath: string) =>
  readFileSync(join(process.cwd(), relativePath), "utf8");

describe("Morphy TaskAlertDialogContent confirmation footer contract", () => {
  it("omits the footer top border on short confirmation dialogs without a scrollable body", () => {
    const css = read("packages/morphy/src/ui/task-surfaces.module.css");
    const tsx = read("packages/morphy/src/ui/task-surfaces.tsx");

    expect(tsx).toContain('data-task-surface="confirmation"');
    expect(css).toContain(
      '.frame[data-task-surface="confirmation"]:not(:has([data-task-region="body"])) :global([data-slot="alert-dialog-footer"]) { border-top: 0; }',
    );
  });

  it("keeps Goals confirmation dialogs on the shared Morphy primitive without per-feature !important overrides", () => {
    for (const file of [
      "components/goals/chat-saved-goals-card.tsx",
      "components/goals/goals-workspace.tsx",
    ]) {
      const source = read(file);
      expect(source).toContain('<TaskAlertDialogContent taskSize="confirm">');
      expect(source).not.toContain("border-t-0!");
      expect(source).not.toContain("!border-t-0");
    }
  });
});
