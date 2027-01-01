// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";

/** The person's answers to "Allow One to ...?", kept in a file. */
export class Consent {
  private readonly answers: Record<string, boolean>;
  private readonly asking = new Map<string, Promise<boolean>>();
  private readonly file: string;
  private readonly ask: (what: string) => Promise<boolean>;

  constructor(file: string, ask: (what: string) => Promise<boolean>) {
    this.file = file;
    this.ask = ask;
    this.answers = readAnswers(file);
  }

  /** Undefined until the person was asked. */
  answer(what: string): boolean | undefined {
    return this.answers[what];
  }

  /** Asks once. Two pages asking at the same time share one question. */
  async allows(what: string): Promise<boolean> {
    return this.answers[what] ?? this.askAgain(what);
  }

  askAgain(what: string): Promise<boolean> {
    const open = this.asking.get(what);
    if (open) return open;
    const question = this.ask(what)
      .then((yes) => {
        this.answers[what] = yes;
        fs.writeFileSync(this.file, JSON.stringify(this.answers), { mode: 0o600 });
        return yes;
      })
      .finally(() => this.asking.delete(what));
    this.asking.set(what, question);
    return question;
  }
}

function readAnswers(file: string): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!saved || typeof saved !== "object") return {};
    return Object.fromEntries(
      Object.entries(saved).filter(([, yes]) => typeof yes === "boolean"),
    ) as Record<string, boolean>;
  } catch {
    return {};
  }
}
