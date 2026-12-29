/**
 * Largest-remainder (Hamilton) percentage rounding so displayed allocation slices
 * always sum cleanly to 100.0% instead of drifting to 99.9% or 100.1%.
 */
export function allocateRoundedPercentages(
  values: readonly number[],
  decimals = 1,
  totalOverride?: number,
): number[] {
  if (values.length === 0) return [];
  const safeValues = values.map((v) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0,
  );
  const sum = safeValues.reduce((acc, v) => acc + v, 0);
  const denominator =
    typeof totalOverride === "number" && Number.isFinite(totalOverride) && totalOverride > 0
      ? totalOverride
      : sum;
  if (sum <= 0 || denominator <= 0) {
    return safeValues.map(() => 0);
  }

  const scale = 10 ** Math.max(0, Math.floor(decimals));
  // If slices represent a partial breakdown (totalOverride meaningfully larger than sum),
  // round each slice proportionally without inflating partial shares to 100%.
  const coversWhole = Math.abs(sum - denominator) / denominator <= 0.002;
  if (!coversWhole) {
    return safeValues.map((v) => Math.round((v / denominator) * 100 * scale) / scale);
  }

  const targetUnits = 100 * scale;
  const exactUnits = safeValues.map((v) => (v / sum) * targetUnits);
  const floors = exactUnits.map((u) => Math.floor(u));
  let remainder = targetUnits - floors.reduce((acc, u) => acc + u, 0);

  const ranked = exactUnits
    .map((u, index) => ({
      index,
      frac: u - floors[index]!,
      value: safeValues[index]!,
    }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.frac - a.frac || b.value - a.value || a.index - b.index);

  for (let i = 0; i < ranked.length && remainder > 0; i += 1) {
    floors[ranked[i]!.index]! += 1;
    remainder -= 1;
  }

  return floors.map((units) => units / scale);
}
