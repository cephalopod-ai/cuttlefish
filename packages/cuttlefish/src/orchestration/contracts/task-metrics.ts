import type { OrchestrationRunTelemetryRecord } from "../telemetry.js";

export interface CohortPage {
  cutoff: string; offset: number; limit: number; nextOffset: number | null;
  budgetLimited: boolean; partial: boolean;
}

export interface ExpectedTurn {
  sessionId: string | null; taskId: string; coordinatorId: string; contractId: string;
  firstProvider?: string; lastProvider?: string;
  leaseId: string | null; workerId: string | null; runId?: string | null; role?: string;
}

export interface RevisionObservation {
  started: boolean; blocked: boolean; cancelled: boolean; pendingSelection: boolean;
  executionFailed?: boolean; verifiedSession?: string;
  submitted: boolean; status: string; patchAt: number | null; verifiedAt: number | null;
  decision?: string; selected: boolean; missing: boolean; expired: boolean;
  candidatePatches: number; candidateConclusive: number; candidateVerified: number;
  reviewerFindings: number | null; validationMs: number | null;
  turns: ExpectedTurn[];
}

export interface TaskObservation {
  admittedAt: number; revisions: RevisionObservation[]; truncated: boolean;
}

export interface TaskCohort {
  page: CohortPage; tasks: TaskObservation[];
}

export function matchesTurn(expected: ExpectedTurn, record: OrchestrationRunTelemetryRecord) {
  return record.session_id === expected.sessionId && expected.taskId === record.task_id
    && expected.coordinatorId === record.coordinator_id
    && (!expected.leaseId || expected.leaseId === record.lease_id)
    && (!expected.workerId || expected.workerId === record.worker_id)
    && (!expected.role || expected.role === record.role)
    && (!record.run_id || !expected.runId || expected.runId === record.run_id)
    && (!record.contract_id || expected.contractId === record.contract_id);
}

// Admission, not a role callback, supplies the denominator. Reconstruct outcomes
// even when the entire telemetry log has rolled off. Charge all observed roles
// (including reviewers and losing lanes) but never extrapolate a missing bill.
export function measureTasks(cohort: TaskCohort, turns: Iterable<OrchestrationRunTelemetryRecord>) {
  const bySession = new Map<string, OrchestrationRunTelemetryRecord>();
  const ambiguous = new Set<string>();
  for (const turn of turns) {
    if (!turn.session_id) continue;
    if (bySession.has(turn.session_id)) ambiguous.add(turn.session_id);
    bySession.set(turn.session_id, turn);
  }
  const claimed = new Set<string>();
  const eligible = cohort.tasks.length;
  const accepted = (r: RevisionObservation) => r.submitted && r.status === "passed" && !r.executionFailed;
  let started = 0, submitted = 0, blocked = 0, cancelled = 0, firstResolved = 0, firstAttemptResolved = 0;
  let eventualResolved = 0, recoveryAttempts = 0, recovered = 0, revisions = 0, reworked = 0, pendingSelection = 0;
  let patches = 0, conclusive = 0, verified = 0, stale = 0, missingEvidence = 0, expiredEvidence = 0;
  let candidatePatches = 0, candidateConclusive = 0, candidateVerified = 0, selected = 0;
  let humanInterventions = 0, reviewerFindings = 0, reviewSamples = 0, regressed = 0, regressionSamples = 0;
  let timeToPatchMs = 0, patchSamples = 0, timeToVerifiedMs = 0, verifiedSamples = 0, validationTotal = 0, validationSamples = 0;
  let retryProviderChanges = 0, retryProviderComparisons = 0;
  let incompleteBills = 0, expectedTurns = 0, joinedTurns = 0, costSamples = 0, measuredCost = 0, incompleteTasks = 0;
  const decisions: Record<string, number> = {};
  for (const task of cohort.tasks) {
    const history = task.revisions;
    if (task.truncated) incompleteTasks++;
    if (history.some(r => r.started)) started++;
    if (history.some(r => r.blocked)) blocked++;
    if (history.some(r => r.cancelled)) cancelled++;
    if (history.some(r => r.decision)) humanInterventions++;
    if (history.at(-1)?.pendingSelection) pendingSelection++;
    if (history.length > 1) {
      reworked++;
      revisions += history.length - 1;
      if (!accepted(history[0])) recoveryAttempts++;
    }
    const first = history.find(r => r.submitted);
    if (first) {
      submitted++;
      if (accepted(first)) {
        firstResolved++;
        if (first === history[0]) firstAttemptResolved++;
      }
      if (first.patchAt != null && first.patchAt >= task.admittedAt) {
        timeToPatchMs += first.patchAt - task.admittedAt;
        patchSamples++;
      }
    }
    let resolved = false, regressionObserved = false, regression = false;
    let previous = new Map<string, string>();
    for (const r of history) {
      // Compare the same role across adjacent revisions. A reviewer or
      // concurrent candidate is not a replacement for its implementer.
      const current = new Map<string, string>();
      for (const role of r.turns) {
        if (!role.role || r.status === "stale") continue;
        const before = previous.get(role.role);
        if (before && role.firstProvider) {
          retryProviderComparisons++;
          if (before !== role.firstProvider) retryProviderChanges++;
        }
        if (role.lastProvider) current.set(role.role, role.lastProvider);
      }
      previous = current;
      if (r.submitted) {
        patches++;
        if (r.status === "passed" || r.status === "failed") conclusive++;
        // A failed worker can leave a patch that passes independent checks.
        // That is a conclusive patch observation, not a resolved task.
        if (r.status === "passed") verified++;
        if (accepted(r)) {
          if (!resolved && r.verifiedAt != null && r.verifiedAt >= task.admittedAt) {
            timeToVerifiedMs += r.verifiedAt - task.admittedAt;
            verifiedSamples++;
          }
          resolved = true;
        }
      }
      if (r.status === "stale") stale++;
      if (r.missing) missingEvidence++;
      if (r.expired) expiredEvidence++;
      if (r.decision) decisions[r.decision] = (decisions[r.decision] ?? 0) + 1;
      if (r.selected) selected++;
      candidatePatches += r.candidatePatches;
      candidateConclusive += r.candidateConclusive;
      candidateVerified += r.candidateVerified;
      if (r.reviewerFindings != null) { reviewerFindings += r.reviewerFindings; reviewSamples++; }
      if (r.validationMs != null) { validationTotal += r.validationMs; validationSamples++; }
      for (const expected of r.turns) {
        expectedTurns++;
        const id = expected.sessionId;
        if (!id || ambiguous.has(id) || claimed.has(id)) continue;
        const turn = bySession.get(id);
        if (!turn || !matchesTurn(expected, turn)) continue;
        claimed.add(id);
        joinedTurns++;
        if (turn.billing_complete === false) incompleteBills++;
        if (turn.cost != null) { measuredCost += turn.cost; costSamples++; }
        // Only a later observation of this accepted implementation qualifies.
        // Reviewer notes and candidate-vs-base failures are different metrics.
        if (accepted(r) && id === r.verifiedSession && turn.regressions != null) {
          regressionObserved = true;
          if (turn.regressions > 0) regression = true;
        }
      }
    }
    if (resolved) {
      eventualResolved++;
      if (!accepted(history[0])) recovered++;
      if (regressionObserved) regressionSamples++;
      if (regression) regressed++;
    }
  }
  const missingTurns = expectedTurns - joinedTurns;
  const page = { ...cohort.page, partial: cohort.page.partial || !!(missingTurns || incompleteTasks || missingEvidence || stale || expiredEvidence) };
  return {
    retryProviderComparisons, retryProviderChanges: retryProviderComparisons ? retryProviderChanges : null,
    page, eligible, started, submitted, noPatch: eligible - submitted, blocked, cancelled, firstResolved, firstAttemptResolved,
    eventualResolved, recoveryAttempts, recovered, revisions, reworked, pendingSelection, patches, verified, conclusive,
    stale, missingEvidence, expiredEvidence, incompleteTasks, candidatePatches, candidateConclusive, candidateVerified, selected,
    humanInterventions, decisions, reviewerFindings: reviewSamples ? reviewerFindings : null, reviewSamples, regressed, regressionSamples, patchSamples, verifiedSamples,
    validationSamples, validationMs: validationSamples ? validationTotal : null,
    expectedTurns, joinedTurns, missingTurns, costSamples, measuredCost: costSamples ? measuredCost : null,
    initiationRate: ratio(started, eligible), submissionRate: ratio(submitted, eligible),
    firstPassResolution: ratio(firstResolved, eligible), firstSubmissionSuccess: ratio(firstResolved, submitted),
    coverage: ratio(conclusive, patches), passRate: ratio(verified, conclusive), eventualResolution: ratio(eventualResolved, eligible),
    recoveryRate: ratio(recovered, recoveryAttempts), regressionRate: ratio(regressed, regressionSamples),
    humanInterventionRate: ratio(humanInterventions, eligible),
    avgTimeToPatchMs: ratio(timeToPatchMs, patchSamples), avgTimeToVerifiedMs: ratio(timeToVerifiedMs, verifiedSamples),
    costPerVerifiedTask: !cohort.page.budgetLimited && !incompleteTasks && !missingEvidence && !stale && !expiredEvidence
      && !incompleteBills && costSamples && costSamples === expectedTurns ? ratio(measuredCost, eventualResolved) : null,
  };
}

export type TaskMetrics = ReturnType<typeof measureTasks>;

function ratio(numerator: number, denominator: number) {
  return denominator ? numerator / denominator : null;
}
