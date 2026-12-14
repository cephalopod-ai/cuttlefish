import type { TaskMetrics, TaskPage, TelemetryBucket, ValidationCheck } from "@/lib/orchestration-api"

export function CheckDetail({ check, lane }: { check: ValidationCheck; lane?: string }) {
  const tests = check.tests
  return (
    <div className="break-words text-[length:var(--text-caption1)]">
      {lane && `${lane} candidate · `}{check.id} · {check.disposition ?? check.status}
      {check.profile && ` · ${check.profile}`}
      {check.profileRevision && ` · revision ${check.profileRevision}`}
      {check.file && ` · ${check.file}${check.line ? ":" + check.line : ""}`}
      {check.testId && ` · ${check.testId}`}
      {check.comparison && ` · baseline ${check.baseline?.status ?? "unknown"} (${check.comparison})`}
      {Object.entries(check.testChanges ?? {}).map(([kind, ids]) =>
        ids.length > 0 && <div key={kind}>{kind} · {ids.join(", ")}</div>)}
      {check.diagnostic && ` · ${check.diagnostic}`}
      {tests && <div>{tests.discovered} discovered, {tests.executed} executed, {tests.passed} passed, {tests.failed} failed, {tests.skipped} skipped, {tests.incomplete} incomplete</div>}
    </div>
  )
}

function rate(value: number | null, count: number, total: number) {
  return `${value == null ? "Unknown" : Number((100 * value).toFixed(2)) + "%"} (${count}/${total})`
}

export function dollars(value?: number | null) {
  return value == null ? "Unknown" : "$" + value.toFixed(4)
}

function Metrics({ values }: { values: Record<string, string | number | null | undefined> }) {
  return (
    <dl className="grid gap-3 grid-cols-2 md:grid-cols-3 xl:grid-cols-4 py-2">
      {Object.entries(values).map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-[length:var(--text-caption1)] text-[var(--text-secondary)]">{label}</dt>
          <dd className="font-[var(--weight-semibold)] tabular-nums break-words">{value ?? "Unknown"}</dd>
        </div>
      ))}
    </dl>
  )
}

export function TaskOutcomes({ tasks: t, onPage, busy }: {
  tasks?: TaskMetrics | null
  onPage: (page: TaskPage) => void
  busy: boolean
}) {
  if (!t) return <p>Task outcomes unavailable.</p>
  const { cutoff, offset, limit, nextOffset, partial, budgetLimited } = t.page
  const button = "focus-ring h-8 px-3 rounded-[var(--radius-sm)] border border-[var(--separator)] disabled:opacity-45"
  return (
    <section className="rounded-[var(--radius-md)] border border-[var(--separator)] p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-[var(--weight-semibold)]">Task outcomes · {t.eligible} eligible on this page</h3>
        <div className="flex gap-2">
          <button className={button} disabled={busy || !offset} onClick={() => onPage({ cutoff, limit, offset: Math.max(0, offset - limit) })}>Previous tasks</button>
          <button className={button} disabled={busy || nextOffset == null} onClick={() => nextOffset != null && onPage({ cutoff, limit, offset: nextOffset })}>Next tasks</button>
        </div>
      </div>
      <p className="mt-1 break-words">Admission cutoff {cutoff} · Offset {offset} · Limit {limit}</p>
      {(partial || budgetLimited) && <p className="text-[var(--system-orange)]">Partial results{budgetLimited && " · Evidence budget exhausted"}</p>}
      <p>Joined turns {t.joinedTurns}/{t.expectedTurns} · Stale {t.stale} · Expired evidence {t.expiredEvidence} · Missing evidence {t.missingEvidence} · Incomplete tasks {t.incompleteTasks}</p>
      <Metrics values={{
        "Initiation": rate(t.initiationRate, t.started, t.eligible),
        "Submission": rate(t.submissionRate, t.submitted, t.eligible),
        "First-pass resolution": rate(t.firstPassResolution, t.firstResolved, t.eligible),
        "First-submission success": rate(t.firstSubmissionSuccess, t.firstResolved, t.submitted),
        "Verification coverage": rate(t.coverage, t.conclusive, t.patches),
        "Verified patch pass rate": rate(t.passRate, t.verified, t.conclusive),
        "Eventual resolution": rate(t.eventualResolution, t.eventualResolved, t.eligible),
        "Recovery": rate(t.recoveryRate, t.recovered, t.recoveryAttempts),
      }} />
      <p className="mb-2 text-[length:var(--text-caption1)] text-[var(--text-secondary)]">
        First-pass resolution counts successful first submissions across all eligible tasks. First-submission success uses only tasks that produced a patch.
      </p>
      <details>
        <summary>Revisions, human review, candidate checks and task costs</summary>
        <Metrics values={{
          "No patch": t.noPatch, Blocked: t.blocked, Cancelled: t.cancelled,
          "Regression rate": rate(t.regressionRate, t.regressed, t.regressionSamples),
          "Resolved on first attempt": t.firstAttemptResolved,
          "Reworked tasks": t.reworked, Revisions: t.revisions,
          "Provider changes on retry": observed(t.retryProviderChanges, t.retryProviderComparisons),
          "Human intervention": rate(t.humanInterventionRate, t.humanInterventions, t.eligible),
          "Reviewer findings": observed(t.reviewerFindings, t.reviewSamples),
          "Candidates checked": `${t.candidateConclusive}/${t.candidatePatches}`,
          "Candidate passes": t.candidateVerified, Selected: t.selected, "Pending selection": t.pendingSelection,
          "Avg time to patch (ms)": t.avgTimeToPatchMs, "Avg time to verified (ms)": t.avgTimeToVerifiedMs,
          "Validation (ms)": t.validationMs, "Cost per verified task": dollars(t.costPerVerifiedTask),
          "Reported task charges": observed(dollars(t.measuredCost), t.costSamples),
        }} />
      </details>
    </section>
  )
}

function observed(value?: number | string | null, samples?: number) {
  return samples && value != null ? `${value} (${samples} ${samples === 1 ? "sample" : "samples"})` : "Unknown"
}

export function Resources({ bucket: b }: { bucket: TelemetryBucket }) {
  return (
    <details className="text-sm">
      <summary>Resource usage by reported sample{b.usagePartial ? ` · ${b.usagePartial} partial records` : ""}</summary>
      <Metrics values={{
        "Input tokens": observed(b.inputTokens, b.inputSamples),
        "Cached input tokens": observed(b.cachedInputTokens, b.cachedInputSamples),
        "Output tokens": observed(b.outputTokens, b.outputSamples),
        "Reasoning tokens": observed(b.reasoningTokens, b.reasoningSamples),
        "Peak context (tokens)": b.peakContextTokens,
        "Agent turns": observed(b.agentTurns, b.turnSamples),
        "Tool calls": observed(b.toolCalls, b.toolSamples),
        "Auxiliary calls": observed(b.auxiliaryCalls, b.auxiliarySamples),
        "Provider transitions": observed(b.providerTransitions, b.transitionSamples),
        "Latest subscription utilization (%)": b.latestSubscriptionUtilization,
        "Latest headroom (%)": b.latestSubscriptionHeadroom,
        "Rate-limit events": observed(b.rateLimitEvents, b.rateLimitSamples),
        "Latest reset": b.latestResetAt,
        "Capacity reset": b.latestCapacityResetAt,
        "Turns with unknown billing route": b.unknownBilling,
        "Local compute (ms)": observed(b.localComputeMs, b.computeSamples),
        "Avg latency (ms)": b.avgLatencyMs,
        "End to end (ms)": observed(b.totalEndToEndMs, b.endToEndSamples),
        "Reported charges": observed(dollars(b.totalCost), b.costSamples),
        "Estimated charges": observed(dollars(b.estimatedCost), b.estimateSamples),
      }} />
    </details>
  )
}
