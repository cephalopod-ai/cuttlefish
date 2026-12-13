import type { DecisionPolicy, ManagementAssessment, ProjectAssessmentView } from "@cuttlefish/contracts";
import { buildProjectGraph, type ProjectGraphEntry } from "./project-graph.js";
import { isEmployeeActive, PROGRAM_MANAGER_RECIPIENT_ID } from "./recipient-resolution.js";
import type { ApiContext } from "../gateway/api/context.js";
import { buildSessionJobStateMap } from "../gateway/api/serialize-session.js";
import { readBoardState } from "../gateway/board-service.js";
import { readEmployeeYamlText, scanOrg } from "../gateway/org.js";
import {
  decisionAvailability, decisionRevision, decisionTargets, managementEvaluator,
} from "../management-decisions/evaluate.js";
import type { DecisionInput } from "../management-decisions/provider.js";
import { getRunLedger } from "../run-ledger/index.js";
import { listSessions } from "../sessions/registry.js";
import { sha256Hex } from "../shared/audit-log.js";
import { isPlainObject } from "../shared/plain-object.js";
import { ORG_DIR } from "../shared/paths.js";
import type { Employee, Session } from "../shared/types.js";

const SOURCE = "management-assessment";
const RECENT_LIMIT = 25;
const runningProjects = new Set<string>();
const TICKET_STATUSES: readonly string[] = ["backlog", "todo", "in_progress", "review", "done", "blocked"];
const TICKET_LEVELS: readonly string[] = ["low", "medium", "high"];

function knownValue(value: unknown, allowed: readonly string[]): string | null {
  return typeof value === "string" && allowed.includes(value) ? value : null;
}

/** Anonymous slots show concurrent assignments without sending employee identities. */
export function sampledStaffing(sessions: Session[]) {
  const slots = new Map<string, number>();
  return sessions.slice(0, 35).map(session => {
    const employee = session.employee;
    if (employee && !slots.has(employee)) slots.set(employee, slots.size + 1);
    const tokens = session.lastContextTokens;
    return {
      staffSlot: employee ? slots.get(employee)! : null,
      lastContextTokens: tokens != null && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
    };
  });
}

function projectSnapshot(
  project: ProjectGraphEntry<Session>, employees: Map<string, Employee>, manager: Employee, context: ApiContext,
): { input: DecisionInput; facts: ProjectAssessmentView["facts"]; coverage: ProjectAssessmentView["coverage"] } {
  const jobStates = buildSessionJobStateMap(project.sessions, context);
  const sessions = [...project.sessions].sort((a, b) => a.id.localeCompare(b.id));
  const sessionIds = new Set(sessions.map((session) => session.id));
  const departments = [...new Set(sessions.flatMap((session) => {
    const department = session.employee && employees.get(session.employee)?.department;
    return department && /^[a-z0-9][a-z0-9-]{0,79}$/i.test(department) ? [department] : [];
  }))].sort();
  let unavailableBoardCount = 0;
  const tickets = departments.flatMap((department) => {
    try {
      const board = readBoardState(ORG_DIR, department, { readOnly: true });
      return (board?.tickets ?? []).filter((ticket) => ticket?.sessionId && sessionIds.has(ticket.sessionId));
    } catch {
      unavailableBoardCount += 1;
      return [];
    }
  }).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const facts = {
    sessions: sessions.length,
    working: [...jobStates.values()].filter((state) => state === "working").length,
    needsAttention: [...jobStates.values()].filter((state) => state === "needs_attention" || state === "failed").length,
    linkedTickets: tickets.length,
    blockedTickets: tickets.filter((ticket) => ticket.status === "blocked").length,
  };
  const staffing = sampledStaffing(sessions);
  const input: DecisionInput = {
    role: "programManager",
    originId: project.rootSessionId,
    rubricVersion: "program-project/2",
    materialRevision: sha256Hex(readEmployeeYamlText(manager.name) ?? ""),
    state: {
      ...facts,
      unavailableBoardCount,
      sessionsSampled: Math.min(sessions.length, 35),
      ticketsSampled: Math.min(tickets.length, 35),
      sessionsState: sessions.slice(0, 35).map((session, index) => ({
        ...staffing[index],
        sessionRef: session.id,
        parentRef: session.parentSessionId,
        jobState: jobStates.get(session.id) ?? null,
        lastActivity: session.lastActivity,
        completedTurns: session.totalTurns,
      })),
      tickets: tickets.slice(0, 35).map((ticket) => ({
        ticketRef: sha256Hex(String(ticket.id)).slice(0, 16),
        sessionRef: ticket.sessionId ?? null,
        status: knownValue(ticket.status, TICKET_STATUSES),
        priority: knownValue(ticket.priority, TICKET_LEVELS),
        complexity: knownValue(ticket.complexity, TICKET_LEVELS),
        manualOnly: ticket.manualOnly === true,
        updatedAt: typeof ticket.updatedAt === "string" && Number.isFinite(Date.parse(ticket.updatedAt))
          ? new Date(ticket.updatedAt).toISOString()
          : null,
      })),
    },
    questions: {
      recommendation: {
        type: "choice",
        instructions: "Recommend a review step using only the supplied indicators. Check parent and child progress, blockers, and whether repeated staff slots suggest splitting or reassigning work for operator review. Last context tokens measure the latest input only. Finished work is not acceptance. Use insufficient_evidence when a gap prevents a recommendation.",
        criteria: {
          continue: "Observed execution is progressing and no blocker warrants intervention.",
          review: "Review linked work or verify deliverables before proceeding.",
          pause: "Pause new assignments while repeated or unresolved failures are investigated.",
          escalate: "An observed blocker or staffing issue needs operator attention.",
          insufficient_evidence: "Evidence is too incomplete or stale for a recommendation.",
        },
      },
      milestoneRisk: {
        type: "score",
        instructions: "How much schedule risk is indicated by waiting, error and blocked statuses?",
        criteria: ["No visible risk", "Moderate risk", "High risk"],
      },
      readiness: { type: "noul", instructions: "Do the recorded session and ticket statuses support starting the next work item?" },
      needsReview: { type: "noul", instructions: "Is there evidence that deliverables or blocked work need an additional review?" },
    },
  };
  return { input, facts, coverage: {
    sessionsSampled: Math.min(sessions.length, 35), ticketsSampled: Math.min(tickets.length, 35), unavailableBoards: unavailableBoardCount,
  } };
}

function activeProgramManager(employees: Map<string, Employee>): Employee | undefined {
  const employee = employees.get(PROGRAM_MANAGER_RECIPIENT_ID);
  return employee && (employee.rank === "manager" || employee.rank === "executive") && isEmployeeActive(employee)
    ? employee : undefined;
}

type ProjectAssessmentResponse =
  | { statusCode: 200; body: ProjectAssessmentView | null }
  | { statusCode: 404 | 409; body: { error: string } };

function assessmentHistory(rootSessionId: string): ManagementAssessment[] {
  const ledger = getRunLedger();
  return ledger.listRuns({ source: SOURCE, sourceRef: rootSessionId, limit: RECENT_LIMIT }).flatMap((run) => {
    const assessment = ledger.listEvents(run.runId).find((event) => event.toState === "completed")?.payload?.assessment;
    return isPlainObject(assessment) ? [assessment as unknown as ManagementAssessment] : [];
  });
}

function assessmentView(
  policy: DecisionPolicy, snapshot: ReturnType<typeof projectSnapshot>, history: ManagementAssessment[],
): ProjectAssessmentView {
  const latest = history[0] ?? null;
  return {
    policy,
    providers: decisionTargets(policy).map((target) => ({ target, availability: decisionAvailability(target) })),
    latest,
    lastSuccessfulAt: history.find((result) => result.status === "answered")?.evaluatedAt ?? null,
    facts: snapshot.facts,
    coverage: snapshot.coverage,
    current: latest !== null && latest.status !== "stale" && latest.stateRevision === decisionRevision(snapshot.input)
      && latest.policyRevision === sha256Hex(JSON.stringify(policy)),
    assessmentCount: history.length,
    fallbackCount: history.filter((result) => result.mode !== "compare" && result.attempts.length > 1).length,
  };
}

/** Projects are looked up again after the provider returns so changed state cannot appear current. */
export async function projectAssessment(
  rootSessionId: string, context: ApiContext, evaluate: boolean, signal?: AbortSignal,
): Promise<ProjectAssessmentResponse> {
  const policy = structuredClone(context.getConfig().managementDecisions?.programManager);
  if (!policy || policy.mode === "existing") return { statusCode: 200, body: null };
  const readProject = () => buildProjectGraph(listSessions()).projectBySessionId.get(rootSessionId);
  const project = readProject();
  if (!project || project.rootSessionId !== rootSessionId) return { statusCode: 404, body: { error: "Project not found" } };
  const employees = scanOrg();
  const manager = activeProgramManager(employees);
  if (!manager) return { statusCode: 200, body: null };
  if (project.integrity !== "valid") return { statusCode: 409, body: { error: "Project hierarchy is invalid" } };
  const snapshot = projectSnapshot(project, employees, manager, context);
  if (!evaluate) return { statusCode: 200, body: assessmentView(policy, snapshot, assessmentHistory(rootSessionId)) };
  if (runningProjects.has(rootSessionId)) return { statusCode: 409, body: { error: "This project is already being assessed" } };

  runningProjects.add(rootSessionId);
  try {
    let result = await managementEvaluator.evaluate(snapshot.input, policy, signal);
    const current = readProject();
    const currentEmployees = scanOrg();
    const currentManager = activeProgramManager(currentEmployees);
    const latestSnapshot = currentManager && current?.integrity === "valid" && current.rootSessionId === rootSessionId
      ? projectSnapshot(current, currentEmployees, currentManager, context)
      : null;
    if (!latestSnapshot || decisionRevision(latestSnapshot.input) !== result.stateRevision
      || JSON.stringify(context.getConfig().managementDecisions?.programManager) !== JSON.stringify(policy)) {
      result = { ...result, status: "stale", recommendation: undefined, selectedAttempt: undefined };
    }
    const ledger = getRunLedger();
    ledger.transaction(() => {
      ledger.createRun({
        runId: result.id,
        source: SOURCE,
        sourceRef: rootSessionId,
        engine: "decision",
        title: "Program Manager assessment",
        createdAt: result.evaluatedAt,
      });
      ledger.transitionRun({ runId: result.id, nextState: "completed", payload: { assessment: { ...result, policyRevision: sha256Hex(JSON.stringify(policy)) } } });
    });
    return { statusCode: 200, body: assessmentView(policy, latestSnapshot ?? snapshot, assessmentHistory(rootSessionId)) };
  } finally {
    runningProjects.delete(rootSessionId);
  }
}
