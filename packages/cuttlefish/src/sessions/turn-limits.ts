import { checkBudget } from "../gateway/budgets.js";
import { isExecutionDepthBlocked } from "../gateway/employee-execution.js";
import { assertEngineLaunchAllowed } from "../shared/engine-launch.js";
import { runWithEngineEnvironment } from "../shared/engine-env.js";
import { isInterruptibleEngine, type CuttlefishConfig, type Engine, type EngineResult, type Session } from "../shared/types.js";
import { accumulateSessionCost, getSession, getSessionRuntimeMs } from "./registry.js";

/** A completed turn counts once even when the engine omits usage metadata. */
export function recordSuccessfulWebSessionTurn(
  sessionId: string,
  result: Pick<EngineResult, "cost" | "numTurns" | "error">,
  durationMs = 0,
  billingEmployee?: string,
): void {
  if (result.error) return;
  accumulateSessionCost(sessionId, result.cost ?? 0, result.numTurns ?? 1, durationMs, billingEmployee);
}

/**
 * Gate each invocation, including recovery attempts. Active time excludes
 * queueing, human checkpoints and quota waits. Costs arrive after execution,
 * so the last charge can cross a limit.
 */
export async function runSessionEngine(
  session: Session,
  engine: Engine,
  config: CuttlefishConfig,
  environment: Record<string, string>,
  run: (mayRecover: () => boolean) => Promise<EngineResult>,
): Promise<EngineResult> {
  assertEngineLaunchAllowed();
  // Internal reviewer and revision sessions have no org identity of their own.
  const billingEmployee = session.employee ?? (session.parentSessionId && isExecutionDepthBlocked(session.transportMeta)
    ? getSession(session.parentSessionId)?.employee : undefined) ?? undefined;
  const budgets = config.budgets?.employees;
  if (billingEmployee && budgets && checkBudget(billingEmployee, budgets) === "paused") {
    throw new Error(`Budget limit exceeded for employee "${billingEmployee}". Session blocked.`);
  }
  const costCap = config.sessions?.maxCostUsd;
  const timeCap = config.sessions?.maxDurationMinutes;
  const timeoutError = `Session duration limit (${timeCap} minutes) exceeded`;
  const costError = `Session cost limit ($${costCap}) reached`;
  if (costCap && session.totalCost >= costCap) throw new Error(costError);
  const remaining = timeCap ? timeCap * 60_000 - getSessionRuntimeMs(session.id) : Infinity;
  if (remaining <= 0) throw new Error(timeoutError);

  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  if (Number.isFinite(remaining) && isInterruptibleEngine(engine)) {
    const arm = (ms: number) => {
      timer = setTimeout(() => {
        const left = remaining - (Date.now() - start);
        if (left > 0) return arm(left);
        timedOut = true;
        engine.kill(session.id, timeoutError);
      }, Math.min(ms, 2_147_483_647));
      timer.unref();
    };
    arm(remaining);
  }
  let result: EngineResult | undefined;
  let overCost = false;
  try {
    result = await runWithEngineEnvironment(environment, () => run(() => !timedOut && !overCost));
  } catch (err) {
    if (timedOut) throw new Error(timeoutError, { cause: err });
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    const elapsed = Math.max(0, Date.now() - start);
    timedOut ||= elapsed >= remaining;
    overCost = !!costCap && session.totalCost + (result?.cost ?? 0) > costCap;
    if (result && !result.error && !timedOut) {
      recordSuccessfulWebSessionTurn(session.id, result, elapsed, billingEmployee);
    } else {
      // Failed attempts still consume active time and any reported spend.
      accumulateSessionCost(session.id, result?.cost ?? 0, 0, elapsed, billingEmployee);
    }
  }
  if (timedOut) throw new Error(timeoutError);
  if (overCost) throw new Error(costError);
  return result;
}
