import { immutableRevision } from "./provenance.js";

export interface Trial {
  // A live comparison must identify a fixed deployment and budget. "frozen"
  // binds the task, starting source, permissions and held-out oracle together.
  pilot?: { provider: string; modelRevision: string; adapterVersion: string; budgetHash: string };
  inputTokens?: number | null;
  outputTokens?: number | null;
  agentTurns?: number | null;
  humanInterventions?: number | null;
  id: string; repeat: number; strategy: string; frozen: string; model: string;
  passed: boolean | null; cost: number | null;
  cluster?: string;
  durationMs?: number | null;
  authorityViolations?: number;
}

type Pair = [Trial, Trial | null];
const counters = ["inputTokens", "outputTokens", "agentTurns", "humanInterventions", "authorityViolations"] as const;

function deployment(trial: Trial) {
  if (!trial.pilot) return;
  const { provider, modelRevision, adapterVersion, budgetHash } = trial.pilot;
  if (!provider?.trim() || !adapterVersion?.trim() || !immutableRevision(modelRevision)
    || !/^[a-f0-9]{64}$/.test(budgetHash) || !/^[a-f0-9]{64}$/.test(trial.frozen)) throw Error("Missing pilot identity");
  return JSON.stringify([provider, modelRevision, adapterVersion, budgetHash]);
}

function mean(values: number[]) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

// A missing cost invalidates the total, including the cost of failed attempts.
// Restrict success rates to matched pairs, but show coverage for each arm.
function summarize(trials: (Trial | null)[], rates: number[]) {
  const total = (field: "cost" | "durationMs" | typeof counters[number]) => {
    if (!trials.length) return null;
    let sum = 0;
    for (const trial of trials) {
      const value = trial?.[field];
      if (value == null) return null;
      sum += value;
    }
    return sum;
  };
  const totalCost = total("cost");
  const verified = trials.filter(t => t?.passed === true).length;
  return {
    assigned: trials.length, unresolved: trials.length - verified, failed: trials.filter(t => t?.passed === false).length,
    unknown: trials.filter(t => t?.passed == null).length, resolutionRate: trials.length ? verified / trials.length : null,
    durationMs: total("durationMs"), agentTurns: total("agentTurns"), humanInterventions: total("humanInterventions"),
    inputTokens: total("inputTokens"), outputTokens: total("outputTokens"),
    rate: mean(rates), verified, totalCost,
    costPerVerifiedSuccess: totalCost === null || !verified ? null : totalCost / verified,
    authorityViolations: total("authorityViolations"),
    coverage: trials.length ? trials.filter(t => t?.passed != null).length / trials.length : null,
  };
}

// A repeat is a new run, not a new independent task. Use a conservative
// bounded-difference interval over the task means, never over engine turns.
export function pairedReport(pairs: Pair[]) {
  const groups = new Map<string, Pair[]>();
  const seen = new Set<string>();
  const regressions = new Set<string>();
  const improvements = new Set<string>();
  const first = pairs[0]?.[0];
  const identity = first && deployment(first);
  for (const pair of pairs) {
    const [base, treatment] = pair;
    const key = JSON.stringify([base.id, base.repeat]);
    const group = groups.get(base.id) ?? [];
    if (seen.has(key) || base.model !== first.model || base.strategy !== first.strategy
      || !Number.isSafeInteger(base.repeat) || base.repeat < 0 || !base.id || !base.frozen
      || (group.length && (group[0][0].frozen !== base.frozen || group[0][0].cluster !== base.cluster))
      || (treatment && (base.id !== treatment.id || base.repeat !== treatment.repeat || base.frozen !== treatment.frozen
        || base.cluster !== treatment.cluster || base.model !== treatment.model || base.strategy !== treatment.strategy))) throw Error("Pair identity mismatch");
    for (const trial of pair) {
      if (!trial) continue;
      if (deployment(trial) !== identity) throw Error("Pilot identity mismatch");
      const usage = [trial.cost, trial.durationMs];
      if (usage.some(value => value != null && (!Number.isFinite(value) || value < 0))
        || counters.some(k => trial[k] != null && (!Number.isSafeInteger(trial[k]) || trial[k] < 0))) throw Error("Invalid trial usage");
    }
    seen.add(key);
    group.push(pair);
    groups.set(base.id, group);
  }
  const taskOutcomes = [...groups].map(([id, repeats]) => {
    const basePasses: number[] = [];
    const treatmentPasses: number[] = [];
    const elapsed: number[] = [];
    for (const [base, treatment] of repeats) {
      if (base.durationMs != null && treatment?.durationMs != null) elapsed.push(treatment.durationMs - base.durationMs);
      if (base.passed == null || treatment?.passed == null) continue;
      if (base.passed && !treatment.passed) regressions.add(id);
      if (!base.passed && treatment.passed) improvements.add(id);
      basePasses.push(Number(base.passed));
      treatmentPasses.push(Number(treatment.passed));
    }
    const baseline = mean(basePasses);
    const treatment = mean(treatmentPasses);
    return { id, cluster: repeats[0][0].cluster ?? id, eligible: repeats.length, observed: basePasses.length, baseline, treatment,
      difference: treatment === null || baseline === null ? null : treatment - baseline,
      latencyPairs: elapsed.length, latencyDifferenceMs: mean(elapsed) };
  });
  const values = (field: "baseline" | "treatment" | "difference" | "latencyDifferenceMs") =>
    taskOutcomes.map(row => row[field]).filter(value => value !== null);
  const baseline = summarize(pairs.map(pair => pair[0]), values("baseline"));
  const treatment = summarize(pairs.map(pair => pair[1]), values("treatment"));
  const deltas = values("difference");
  const difference = mean(deltas);
  // Keep the arithmetic mean over distinct tasks, allowing arbitrary dependence
  // inside each template family. Weighted Hoeffding uses the sum of squared
  // family weights, reducing to 1/n only when every task has its own family.
  const clusters = new Map<string, number>();
  for (const row of taskOutcomes) {
    if (row.observed) clusters.set(row.cluster, (clusters.get(row.cluster) ?? 0) + 1);
  }
  const weights = [...clusters.values()].map(count => count / deltas.length);
  const radius = Math.sqrt(2 * Math.log(40) * weights.reduce((sum, w) => sum + w * w, 0));
  const observed = taskOutcomes.reduce((sum, row) => sum + row.observed, 0);
  return {
    ...(first?.pilot && { pilot: first.pilot }),
    strategy: first?.strategy, model: first?.model, eligible: pairs.length, observed, tasks: deltas.length, clusters: clusters.size,
    eligibleTasks: groups.size, missing: pairs.filter(pair => !pair[1]).length, incomplete: pairs.length - observed,
    coverage: pairs.length ? observed / pairs.length : null, baseline, treatment, difference,
    relativeDifference: baseline.rate && difference !== null ? difference / baseline.rate : null,
    interval95: difference === null ? null : [Math.max(-1, difference - radius), Math.min(1, difference + radius)],
    regressions: [...regressions], improvements: [...improvements], taskOutcomes,
    totalCost: baseline.totalCost === null || treatment.totalCost === null ? null : baseline.totalCost + treatment.totalCost,
    costDifference: baseline.totalCost === null || treatment.totalCost === null ? null : treatment.totalCost - baseline.totalCost,
    latencyDifferenceMs: mean(values("latencyDifferenceMs")), recommendation: "shadow",
  };
}
