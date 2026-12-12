/**
 * HR critique session dispatch (ARC-CF-002).
 *
 * This collaborator owns the *mechanism* of running an HR critique turn:
 * resolving the hr-manager employee + engine, getting-or-creating the reused HR
 * session, building the critique prompt, and dispatching the web-session run.
 *
 * It is kept separate from `hr-steward.ts` (which owns the *domain* logic —
 * guards, classification, the apply path) so the critique strategy (engine
 * choice, how the turn is queued/dispatched) can change without editing the org
 * mutation pipeline. `hr-steward.ts` consumes this as its default `runCritique`
 * dependency, and tests can inject a different runner entirely.
 */
import { readEmployeeYamlText, scanOrg } from "./org.js";
import { HR_EMPLOYEE_NAME, HR_SESSION_KEY } from "./org-policy.js";
import { logger } from "../shared/logger.js";
import {
  createSession,
  getMessages,
  getSession,
  insertMessage,
  updateSession,
} from "../sessions/registry.js";
import { dispatchWebSessionRun } from "./api/session-dispatch.js";
import type { ApiContext } from "./api/context.js";
import type { Employee, OrgChangeRequest } from "../shared/types.js";
import { getReusableHrSession } from "./hr-session.js";
import { assessHrChange, buildHrDecisionInput, formatHrAssessment } from "./hr-management-decision.js";
import { decisionRevision } from "../management-decisions/evaluate.js";
import { getChangeRequest } from "./org-changes.js";

/** Result of an HR critique turn. */
export interface CritiqueResult {
  critique: string | null;
  /** The HR session that produced the critique, if one was spawned. */
  sessionId?: string;
  assessment?: OrgChangeRequest["hrAssessment"];
  humanReviewRequired?: boolean;
}

let hrSessionPromise: Promise<ReturnType<typeof createSession> | NonNullable<ReturnType<typeof updateSession>>> | null = null;

/**
 * Serializes critique turns on the reused HR singleton.
 *
 * `submitOrgChange` runs critiques in the background, so two org changes landing
 * close together would otherwise dispatch concurrently against the same session.
 * Both the settled `status` and the assistant-message count are properties of
 * that one shared session, so under overlap neither correlates with the request
 * that read them: one run's failure can null out the other's good critique, and
 * a run can pick up the sibling's newly appended message as its own verdict —
 * feeding the wrong text into the approval gate. Only session *creation* was
 * guarded before; the turns themselves need the same treatment.
 */
let hrCritiqueTurnChain: Promise<unknown> = Promise.resolve();

function runExclusively<T>(task: () => Promise<T>): Promise<T> {
  const result = hrCritiqueTurnChain.then(task, task);
  // Keep the chain alive regardless of this turn's outcome.
  hrCritiqueTurnChain = result.then(() => undefined, () => undefined);
  return result;
}

/** Runs the configured bounded assessment without entering the conversational session. */
export async function defaultRunCritique(request: OrgChangeRequest, context: ApiContext): Promise<CritiqueResult> {
  const config = context.getConfig();
  const registry = scanOrg();
  const policy = config.managementDecisions?.hr;
  if (!policy || policy.mode === "existing") return runGenerativeCritique(request, context, registry);

  const legacy = policy.mode === "shadow" ? runGenerativeCritique(request, context, registry) : undefined;
  const [assessment, baseline] = await Promise.all([
    assessHrChange(request, registry, policy).catch((error) => {
      if (policy.mode !== "shadow") throw error;
      logger.warn(`HR shadow assessment failed for ${request.id}`);
      return undefined;
    }),
    legacy,
  ]);
  if (!assessment && baseline) return baseline;
  if (!assessment) throw new Error("HR assessment failed");
  const current = getChangeRequest(request.id);
  const latestRevision = current && decisionRevision(buildHrDecisionInput(current, scanOrg()));
  const materialChanged = !current || current.updatedAt !== request.updatedAt
    || (request.beforeYaml ?? null) !== readEmployeeYamlText(request.employeeName)
    || JSON.stringify(context.getConfig().managementDecisions?.hr) !== JSON.stringify(policy);
  const checked = latestRevision === assessment.stateRevision && !materialChanged
    ? assessment
    : { ...assessment, status: "stale" as const, recommendation: undefined, selectedAttempt: undefined };
  if (baseline) return { ...baseline, assessment: checked };
  return {
    critique: formatHrAssessment(checked),
    assessment: checked,
    humanReviewRequired: checked.status !== "answered",
  };
}

/** Reuses the hr-manager employee's existing engine and singleton session. */
async function runGenerativeCritique(
  request: OrgChangeRequest, context: ApiContext, registry: Map<string, Employee>,
): Promise<CritiqueResult> {
  const config = context.getConfig();
  const hr = registry.get(HR_EMPLOYEE_NAME);
  if (!hr) {
    logger.warn(`HR critique skipped: "${HR_EMPLOYEE_NAME}" employee not found`);
    return { critique: null };
  }
  const engineName = hr.engine || config.engines.default;
  const engine = context.sessionManager.getEngine(engineName);
  if (!engine) {
    logger.warn(`HR critique skipped: engine "${engineName}" not available`);
    return { critique: null };
  }

  const prompt = buildCritiquePrompt(request, registry);
  const now = new Date().toISOString();

  // One turn at a time on the singleton: the count anchor and the status check
  // below are both readings of shared session state, and they only describe THIS
  // request while no sibling turn is in flight against the same session.
  return runExclusively(async () => {
    const session = await getOrCreateHrSession({
      engineName,
      hr,
      now,
      prompt,
      portalName: config.portal?.portalName,
    });
    insertMessage(session.id, "user", prompt);
    // The HR session is reused and `dispatchWebSessionRun` never rejects — it
    // catches every engine error, marks the session `error`, and resolves.
    // Reading "the last assistant message" unconditionally would therefore
    // return the PREVIOUS change request's critique whenever this turn fails,
    // attributing a stale verdict to a change it never reviewed (and feeding it
    // to the approval card and the autonomous verdict prompt). Anchor on the
    // message count taken before dispatch so only a message this turn actually
    // produced can be accepted.
    const assistantCountBefore = countAssistantMessages(session.id);
    await dispatchWebSessionRun(session, prompt, engine, config, context);
    const settled = getSession(session.id);
    if (settled?.status === "error") {
      logger.warn(`HR critique turn for "${request.employeeName}" ended in error: ${settled.lastError ?? "unknown error"}`);
      return { critique: null, sessionId: session.id };
    }
    const critique = readNewAssistantMessage(session.id, assistantCountBefore);
    if (critique === null) {
      logger.warn(`HR critique for "${request.employeeName}" produced no new assistant message; recording no critique`);
    }
    return { critique, sessionId: session.id };
  });
}

async function getOrCreateHrSession(input: {
  engineName: string;
  hr: Employee;
  now: string;
  prompt: string;
  portalName: string | undefined;
}) {
  if (hrSessionPromise) return hrSessionPromise;
  hrSessionPromise = Promise.resolve().then(() => {
    const existing = getReusableHrSession();
    return existing
      ? (updateSession(existing.id, {
          engine: input.engineName,
          model: input.hr.model ?? null,
          effortLevel: input.hr.effortLevel ?? null,
          status: "running",
          lastActivity: input.now,
          lastError: null,
        }) ?? existing)
      : createSession({
          engine: input.engineName,
          source: "web",
          sourceRef: HR_SESSION_KEY,
          connector: "web",
          sessionKey: HR_SESSION_KEY,
          replyContext: { source: "web" },
          employee: HR_EMPLOYEE_NAME,
          model: input.hr.model,
          effortLevel: input.hr.effortLevel,
          prompt: input.prompt,
          portalName: input.portalName,
        });
  }).finally(() => {
    hrSessionPromise = null;
  });
  return hrSessionPromise;
}

function countAssistantMessages(sessionId: string): number {
  return getMessages(sessionId).filter((m) => m.role === "assistant" && !m.partial).length;
}

/** The last assistant message, but only if this turn actually appended one. */
function readNewAssistantMessage(sessionId: string, countBefore: number): string | null {
  const assistant = getMessages(sessionId).filter((m) => m.role === "assistant" && !m.partial);
  if (assistant.length <= countBefore) return null;
  return assistant[assistant.length - 1].content;
}

function buildCritiquePrompt(request: OrgChangeRequest, registry: Map<string, Employee>): string {
  const roster = [...registry.values()]
    .map(
      (e) =>
        `- ${e.name} (${e.displayName}) — ${e.rank} in ${e.department}, ${e.engine}/${e.model}` +
        (e.lifecycle && e.lifecycle !== "active" ? ` [${e.lifecycle}]` : ""),
    )
    .join("\n");

  return [
    `A **${request.changeType}** change has been proposed for "${request.employeeName}".`,
    request.rationale ? `\nStated rationale: ${request.rationale}` : "",
    `\n## Proposed change`,
    `\n### Before\n${request.beforeYaml ?? "(new employee — nothing exists yet)"}`,
    `\n### After\n${request.afterYaml ?? "(none)"}`,
    `\n## Current roster\n${roster || "(empty)"}`,
    `\n## Your task`,
    `Critique this change against your invariants. Lead with a verdict — recommend, revise, or argue against —`,
    `then cover: redundancy vs the roster, scope (narrow & measurable?), model & cost fit, structure`,
    `(department/rank/reportsTo, no cycles), guardrails (minimal tool grants, forbidden actions, escalation),`,
    `and a rollback path. Be concise and decisive. This is an automatic pre-decision review; the operator`,
    `will read your critique before approving.`,
  ].join("\n");
}
