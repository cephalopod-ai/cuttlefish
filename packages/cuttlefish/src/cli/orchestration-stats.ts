import type { OrchestrationTelemetrySummary } from "../orchestration/telemetry.js";
import type { TaskMetrics } from "../orchestration/contracts/task-metrics.js";

function rate(value: number | null, count: number, total: number) {
  return `${value == null ? "unknown" : Number((100 * value).toFixed(2)) + "%"} (${count}/${total})`;
}

function cost(amount: number | null) {
  return amount == null ? "unknown" : "$" + amount.toFixed(4);
}

function taskLines(t: TaskMetrics): string[] {
  const { cutoff, offset, limit, nextOffset, partial, budgetLimited } = t.page;
  return [
    `Task page at ${cutoff} · offset ${offset} · limit ${limit}${partial ? " · partial" : ""}${budgetLimited ? " · evidence budget exhausted" : ""}`,
    `Eligible ${t.eligible} · No patch ${t.noPatch} · Blocked ${t.blocked} · Cancelled ${t.cancelled}`,
    `Initiation ${rate(t.initiationRate, t.started, t.eligible)} · Submission ${rate(t.submissionRate, t.submitted, t.eligible)}`,
    `First-pass resolution ${rate(t.firstPassResolution, t.firstResolved, t.eligible)} · First-submission success ${rate(t.firstSubmissionSuccess, t.firstResolved, t.submitted)}`,
    `Verification coverage ${rate(t.coverage, t.conclusive, t.patches)} · Verified patch pass rate ${rate(t.passRate, t.verified, t.conclusive)}`,
    `Eventual resolution ${rate(t.eventualResolution, t.eventualResolved, t.eligible)} · Recovery ${rate(t.recoveryRate, t.recovered, t.recoveryAttempts)}`,
    `Provider changes on retry ${t.retryProviderChanges ?? "unknown"} · Matched roles ${t.retryProviderComparisons}`,
    `Resolved on first attempt ${t.firstAttemptResolved} · Reworked tasks ${t.reworked} · Revisions ${t.revisions} · Regression rate ${rate(t.regressionRate, t.regressed, t.regressionSamples)}`,
    `Human intervention ${rate(t.humanInterventionRate, t.humanInterventions, t.eligible)} · Reviewer findings ${observed(t.reviewerFindings, t.reviewSamples)}`,
    `Candidate checks ${t.candidateConclusive}/${t.candidatePatches} · Candidate passes ${t.candidateVerified} · Selected ${t.selected} · Pending selection ${t.pendingSelection}`,
    `Stale ${t.stale} · Expired evidence ${t.expiredEvidence} · Missing evidence ${t.missingEvidence} · Incomplete tasks ${t.incompleteTasks} · Joined turns ${t.joinedTurns}/${t.expectedTurns} · Reported cost ${observed(cost(t.measuredCost), t.costSamples)}`,
    `Average time to patch (ms) ${t.avgTimeToPatchMs ?? "unknown"} · To verified (ms) ${t.avgTimeToVerifiedMs ?? "unknown"}`,
    `Validation (ms) ${t.validationMs ?? "unknown"} · Cost per verified task ${cost(t.costPerVerifiedTask)}`,
    ...(nextOffset == null ? [] : [`Next task page: --cutoff ${cutoff} --offset ${nextOffset} --limit ${limit}`]),
  ];
}

function observed(value: number | string | null, samples: number) {
  return samples && value != null ? `${value} (${samples} ${samples === 1 ? "sample" : "samples"})` : "unknown";
}

export function formatTelemetrySummary(summary: OrchestrationTelemetrySummary): string {
  const { totals: b, tasks } = summary;
  const lines = tasks ? taskLines(tasks) : [];
  if (!b.count && !summary.logTruncated) {
    lines.push(`No orchestration telemetry records.${summary.skippedLines ? ` Skipped corrupt lines: ${summary.skippedLines}.` : ""}`);
    return lines.join("\n");
  }
  if (!tasks) lines.push("Task outcomes unavailable.");
  lines.push(
    `Role turns in log ${b.count}${summary.logTruncated ? " · truncated" : ""} · Skipped corrupt lines ${summary.skippedLines}`,
    `Reported cost ${observed(cost(b.totalCost), b.costSamples)} · Estimated cost ${observed(cost(b.estimatedCost), b.estimateSamples)}`,
    `Input tokens ${observed(b.inputTokens, b.inputSamples)} · Cached input ${observed(b.cachedInputTokens, b.cachedInputSamples)}`,
    `Output tokens ${observed(b.outputTokens, b.outputSamples)} · Reasoning ${observed(b.reasoningTokens, b.reasoningSamples)}`,
    `Peak context (tokens) ${b.peakContextTokens ?? "unknown"} · Agent turns ${observed(b.agentTurns, b.turnSamples)} · Tool calls ${observed(b.toolCalls, b.toolSamples)}`,
    `Auxiliary calls ${observed(b.auxiliaryCalls, b.auxiliarySamples)} · Provider transitions ${observed(b.providerTransitions, b.transitionSamples)}`,
    `Latest subscription utilization (%) ${b.latestSubscriptionUtilization ?? "unknown"} · Headroom (%) ${b.latestSubscriptionHeadroom ?? "unknown"}`,
    `Capacity reset ${b.latestCapacityResetAt ?? "unknown"} · Turns with unknown billing route ${b.unknownBilling}`,
    `Rate-limit events ${observed(b.rateLimitEvents, b.rateLimitSamples)} · Latest reset ${b.latestResetAt ?? "unknown"}`,
    `Local compute (ms) ${observed(b.localComputeMs, b.computeSamples)} · Average latency (ms) ${b.avgLatencyMs ?? "unknown"} · End to end (ms) ${observed(b.totalEndToEndMs, b.endToEndSamples)}`,
    `Review blockers ${b.reviewBlockers} · Regressions ${observed(b.regressions, b.regressionSamples)}`,
  );
  if (tasks) lines.push("Provider checks and selections cover only turns joined to this task page.");
  if (b.usagePartial) lines.push(`Partially reported usage in ${b.usagePartial} records.`);
  for (const [group, buckets] of Object.entries({
    provider: summary.byProvider, family: summary.byFamily, role: summary.byRole, worker: summary.byWorker,
  })) {
    lines.push(`By ${group}:`);
    for (const [name, entry] of Object.entries(buckets).sort(([a], [b]) => a.localeCompare(b))) {
      const outcomes = tasks
        ? `, candidate passes ${entry.candidateVerified}/${entry.candidateConclusive} checked, selected ${entry.selected}, final passes ${entry.verified}/${entry.conclusive} checked`
        : "";
      lines.push(`- ${name}: ${entry.count} turns, score ${entry.score}, cost ${observed(cost(entry.totalCost), entry.costSamples)}${outcomes}`);
    }
  }
  return lines.join("\n");
}
