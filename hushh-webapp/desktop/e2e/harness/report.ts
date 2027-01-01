// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { run } from "./run";
import { markdown, metricsTable } from "./table.mjs";

interface Metric {
  area: string;
  name: string;
  unit: string;
  values: number[];
}

const AI = { "@no-ai": "none", "@local-ai": "this computer, free", "@cloud-ai": "CLOUD, PAID" };
const areaOf = (test: TestCase) => path.basename(test.location.file, ".spec.ts");
const aiOf = ({ tags }: TestCase) => tags.find((tag) => tag in AI) as keyof typeof AI;

/** Writes results.json and summary.md, and prints the numbers. With --list, only what there is. */
export default class Report implements Reporter {
  private readonly metrics = new Map<string, Metric>();
  private readonly tests: { area: string; name: string; status: string; seconds: number; ai: string }[] = [];

  onBegin(_config: unknown, suite: Suite) {
    if (!run.about.listOnly) return;
    const areas = Map.groupBy(suite.allTests(), areaOf);
    const rows = [...areas].map(([area, tests]) => [area, AI[aiOf(tests[0])], String(tests.length)]);
    console.log(`\n${markdown(["Area", "AI it uses", "Tests"], rows)}\n`);
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const area = areaOf(test);
    const known = result.status === "failed" && test.expectedStatus === "failed";
    this.tests.push({
      area,
      name: test.title,
      status: known ? "known problem" : result.status,
      seconds: Math.round(result.duration / 100) / 10,
      ai: AI[aiOf(test)],
    });
    for (const { type, description } of result.annotations) {
      if (type === "answers on") run.about[type] = description!;
      if (type !== "metric") continue;
      const { name, value, unit } = JSON.parse(description!);
      const key = `${area}\n${name}`;
      if (!this.metrics.has(key)) this.metrics.set(key, { area, name, unit, values: [] });
      this.metrics.get(key)!.values.push(value);
    }
  }

  onEnd({ status, duration }: FullResult) {
    if (run.about.listOnly) return;
    const metrics = [...this.metrics.values()];
    const count = (wanted: string) => this.tests.filter((test) => test.status === wanted).length;
    const known = this.tests.filter((test) => test.status === "known problem");
    const failed = this.tests.filter((test) => !["passed", "skipped", "known problem"].includes(test.status));
    const cost = metrics.filter(({ unit }) => unit === "$").flatMap(({ values }) => values);
    const result = { status, seconds: Math.round(duration / 1000), about: run.about, tests: this.tests, metrics };
    writeFileSync(path.join(run.folder, "results.json"), JSON.stringify(result, null, 2));
    const summary = [
      `${count("passed")} passed, ${failed.length} failed, ${count("skipped")} skipped in ${result.seconds} s. Cloud AI: ${cost.length ? `$${cost.reduce((sum, one) => sum + one, 0).toFixed(4)}` : "none, $0"}.`,
      ...failed.map(({ area, name }) => `- Failed: ${area}, ${name}`),
      ...known.map(({ area, name }) => `- Known problem, not counted: ${area}, ${name}`),
      Object.entries(run.about)
        .filter(([name]) => name !== "listOnly")
        .map(([name, value]) => `${name}: ${value}`)
        .join(", "),
      ...(metrics.length ? [metricsTable(metrics)] : []),
    ].join("\n\n");
    writeFileSync(path.join(run.folder, "summary.md"), `${summary}\n`);
    console.log(`\n${summary}\n\nSaved in ${run.folder}`);
  }
}
