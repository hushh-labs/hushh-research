// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Units where more is better. For all others, less is better. */
const MORE_IS_BETTER = new Set(["tokens/s", "% reused"]);
const NOTICEABLE = 0.1;
const ENOUGH = 3;

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export function show(value, unit) {
  if (unit === "ms" && value >= 1_000) return `${(value / 1_000).toFixed(value < 10_000 ? 2 : 1)} s`;
  if (unit === "$") return `$${value.toFixed(4)}`;
  return `${value >= 100 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

export function markdown(head, rows) {
  const widths = head.map((title, at) => Math.max(title.length, ...rows.map((row) => row[at].length)));
  const line = (cells) => `| ${cells.map((cell, at) => cell.padEnd(widths[at])).join(" | ")} |`;
  return [line(head), `|${widths.map((width) => "-".repeat(width + 2)).join("|")}|`, ...rows.map(line)].join("\n");
}

export const metricsTable = (metrics) =>
  markdown(
    ["Area", "Metric", "Median", "Range", "Samples"],
    metrics.map(({ area, name, unit, values }) => [
      area,
      name,
      show(median(values), unit),
      values.length > 1 ? `${show(Math.min(...values), unit)} to ${show(Math.max(...values), unit)}` : "",
      String(values.length),
    ]),
  );

/** Tests that passed before and don't now. */
export function broken(before, after) {
  const key = ({ area, name }) => `${area}, ${name}`;
  const passed = new Set(before.tests.filter(({ status }) => status === "passed").map(key));
  const failed = after.tests.filter(({ status }) => !["passed", "skipped", "known problem"].includes(status));
  return [...new Set(failed.map(key))].filter((name) => passed.has(name));
}

/** Two runs side by side. A change counts only when it is over 10% and the two ranges don't overlap. */
export function comparison(before, after) {
  const key = ({ area, name }) => `${area}\n${name}`;
  const old = new Map(before.metrics.map((metric) => [key(metric), metric]));
  const rows = after.metrics.flatMap((metric) => {
    const was = old.get(key(metric));
    if (!was) return [];
    const [from, to] = [median(was.values), median(metric.values)];
    const change = from ? to / from - 1 : 0;
    const apart =
      Math.min(...metric.values) > Math.max(...was.values) || Math.max(...metric.values) < Math.min(...was.values);
    const better = change > 0 === MORE_IS_BETTER.has(metric.unit);
    const samples = Math.min(was.values.length, metric.values.length);
    const verdict = Math.abs(change) < NOTICEABLE || !apart ? "same" : better ? "better" : "WORSE";
    return [[
      metric.area,
      metric.name,
      show(from, metric.unit),
      show(to, metric.unit),
      `${change > 0 ? "+" : ""}${Math.round(change * 100)}%`,
      verdict !== "same" && samples < ENOUGH ? "too few samples" : verdict,
    ]];
  });
  return markdown(["Area", "Metric", "Before", "After", "Change", "Verdict"], rows);
}
