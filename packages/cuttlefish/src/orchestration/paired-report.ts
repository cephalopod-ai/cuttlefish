export interface Trial {
  id: string; repeat: number; strategy: string; frozen: string; model: string;
  passed: boolean | null; cost: number | null;
}

// A repeat is a new run, not a new independent task. Use a conservative
// bounded-difference interval over the task means, never over engine turns.
export function pairedReport(pairs: Array<[Trial, Trial | null]>) {
  const tasks = new Map<string, number[]>();
  const seen = new Set<string>();
  const regressions = new Set<string>();
  const improvements = new Set<string>();
  let observed = 0;
  let totalCost: number | null = 0;
  const first = pairs[0]?.[0];
  for (const [base, treatment] of pairs) {
    const key = JSON.stringify([base.id, base.repeat]);
    if (seen.has(key) || base.model !== first.model || base.strategy !== first.strategy
      || (treatment && (base.id !== treatment.id || base.repeat !== treatment.repeat || base.frozen !== treatment.frozen
        || base.model !== treatment.model || base.strategy !== treatment.strategy))) throw Error("Pair identity mismatch");
    seen.add(key);
    if (base.cost == null || treatment?.cost == null) totalCost = null;
    else if (totalCost !== null) totalCost += base.cost + treatment.cost;
    if (base.passed == null || treatment?.passed == null) continue;
    observed++;
    const delta = Number(treatment.passed) - Number(base.passed);
    if (delta < 0) regressions.add(base.id);
    if (delta > 0) improvements.add(base.id);
    const values = tasks.get(base.id) ?? [];
    values.push(delta);
    tasks.set(base.id, values);
  }
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const difference = tasks.size ? mean([...tasks.values()].map(mean)) : null;
  const radius = Math.sqrt(2 * Math.log(40) / tasks.size);
  return { strategy: first?.strategy, model: first?.model, eligible: pairs.length, observed, tasks: tasks.size,
    coverage: pairs.length ? observed / pairs.length : null, difference,
    interval95: difference === null ? null : [Math.max(-1, difference - radius), Math.min(1, difference + radius)],
    regressions: [...regressions], improvements: [...improvements], totalCost, recommendation: "shadow" };
}
