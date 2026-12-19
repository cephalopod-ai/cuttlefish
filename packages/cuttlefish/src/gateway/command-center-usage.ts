import type { Employee, Session } from "../shared/types.js";
import { getEmployeeUsageSince } from "../sessions/registry.js";

type CommandCenterRangeKey = "day" | "week" | "month";

interface CommandCenterUsageBucket {
  range: CommandCenterRangeKey;
  sessionCount: number;
  totalCostUsd: number;
  totalTurns: number;
  totalTokens: number;
}

interface CommandCenterAgentUsage {
  employee: string;
  displayName: string;
  rank: string;
  department: string | null;
  engine: string;
  model: string;
  running: boolean;
  usage: Record<CommandCenterRangeKey, CommandCenterUsageBucket>;
}

const COMMAND_CENTER_RANGES: Array<{ key: CommandCenterRangeKey; ms: number }> = [
  { key: "day", ms: 24 * 60 * 60 * 1000 },
  { key: "week", ms: 7 * 24 * 60 * 60 * 1000 },
  { key: "month", ms: 30 * 24 * 60 * 60 * 1000 },
];

function roundCurrency(value: number): number {
  return Number(value.toFixed(4));
}

/** Roll up reported charges in their completion window, even for older chats. */
export function commandCenterUsage(employees: Employee[], sessions: Session[], runningEmployees: Set<string>, now: number) {
  const usageByEmployee = new Map<string, CommandCenterAgentUsage>();
  for (const employee of employees) {
    usageByEmployee.set(employee.name, {
      employee: employee.name,
      displayName: employee.displayName,
      rank: employee.rank,
      department: employee.department || null,
      engine: employee.engine,
      model: employee.model,
      running: runningEmployees.has(employee.name),
      usage: Object.fromEntries(
        COMMAND_CENTER_RANGES.map(({ key }) => [
          key,
          {
            range: key,
            sessionCount: 0,
            totalCostUsd: 0,
            totalTurns: 0,
            totalTokens: 0,
          },
        ]),
      ) as Record<CommandCenterRangeKey, CommandCenterUsageBucket>,
    });
  }

  const byId = new Map(sessions.map(session => [session.id, session]));
  for (const { key, ms } of COMMAND_CENTER_RANGES) {
    const since = new Date(now - ms).toISOString();
    const counted = new Set<string>();
    for (const usage of getEmployeeUsageSince(since)) {
      const bucket = usageByEmployee.get(usage.employee)?.usage[key];
      if (!bucket) continue;
      counted.add(usage.sessionId);
      bucket.sessionCount++;
      bucket.totalCostUsd += usage.cost;
      bucket.totalTurns += usage.turns;
      bucket.totalTokens += byId.get(usage.sessionId)?.lastContextTokens ?? 0;
    }
    // Include newly opened sessions that have not completed a turn yet.
    for (const session of sessions) {
      if (!session.employee || counted.has(session.id) || session.createdAt < since) continue;
      const bucket = usageByEmployee.get(session.employee)?.usage[key];
      if (!bucket) continue;
      bucket.sessionCount++;
      bucket.totalTokens += session.lastContextTokens ?? 0;
    }
    for (const agent of usageByEmployee.values()) {
      agent.usage[key].totalCostUsd = roundCurrency(agent.usage[key].totalCostUsd);
    }
  }

  return usageByEmployee;
}
