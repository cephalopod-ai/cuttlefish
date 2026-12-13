import { randomUUID } from "node:crypto";
import type { Session } from "../shared/types.js";
import { patchSessionTransportMeta } from "./registry.js";

type ContactOutcome = "attempted" | "accepted" | "failed" | "unknown" | "suppressed";
const META_KEY = "leaderAck";

/** Acknowledgement state for one delegated report, stored on the child session. */
export interface LeaderAckMeta {
  state: "pending" | "acknowledged" | "escalated" | "suppressed" | "escalating" | "needs_attention";
  /** Identifies one report. Records written before IDs existed fall back to `reportedAt`. */
  reportId?: string;
  /** Queue item whose turn read the report. */
  consumedBy?: string;
  reminder?: ContactOutcome;
  escalation?: ContactOutcome;
  parentSessionId: string;
  leaderSessionId: string;
  leaderName: string | null;
  reportKind: "result" | "error";
  reportedAt: string;
  /** Number of direct-supervisor contact attempts for this report. The initial callback is attempt one. */
  contactAttemptCount?: number;
  /** Timestamp of the most recent direct-supervisor contact attempt. */
  lastContactAttemptAt?: string;
  acknowledgedAt?: string | null;
  acknowledgedBy?: string | null;
  escalatedAt?: string | null;
  escalatedTo?: string | null;
  /** Count of automatic escalations already dispatched for this session lineage. Carried forward across re-arms so repeat timeouts can be capped instead of re-paging HR indefinitely. */
  escalationCount?: number;
  boardTicketId?: string | null;
  boardDepartment?: string | null;
}

const SIMPLE_NO_OP_ACK_RE = /^(?:acknowledged|noted|understood|ok|okay|thanks|thank you)(?:[.!])?$/i;
const STALE_NO_OP_RE = /\b(?:stale|no[- ]?op|no remaining work|no further action|no action required|no response required|no response needed|ignore further|ignoring|already recorded|already accepted|accepted as complete|closure acknowledged|audit closed|task is closed|task remains done|review is closed|stand(?:ing)? down)\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for an empty result or one that only acknowledges or closes earlier work. */
export function isLeaderAckNoOpResult(result: string | null | undefined): boolean {
  const text = result?.replace(/\s+/g, " ").trim();
  if (!text) return true;
  return SIMPLE_NO_OP_ACK_RE.test(text) || STALE_NO_OP_RE.test(text);
}

/** Skip the callback for a no-op result once the previous report has been settled. Errors always report. */
export function shouldSuppressLeaderAckCallback(
  session: Pick<Session, "transportMeta"> | null | undefined,
  result: { result?: string | null; error?: string | null },
): boolean {
  if (result.error) return false;
  const current = readLeaderAckMeta(session);
  if (!current || current.state === "pending") return false;
  return isLeaderAckNoOpResult(result.result);
}

/** Parse the stored state, filling defaults for older records. Returns null if it is missing or invalid. */
export function readLeaderAckMeta(session: Pick<Session, "transportMeta"> | null | undefined): LeaderAckMeta | null {
  const meta = session?.transportMeta;
  if (!isRecord(meta)) return null;
  const raw = meta[META_KEY];
  if (!isRecord(raw)) return null;
  if (raw.state !== "pending" && raw.state !== "acknowledged" && raw.state !== "escalated" && raw.state !== "suppressed"
    && raw.state !== "escalating" && raw.state !== "needs_attention") return null;
  if (typeof raw.parentSessionId !== "string" || !raw.parentSessionId.trim()) return null;
  if (typeof raw.leaderSessionId !== "string" || !raw.leaderSessionId.trim()) return null;
  if (raw.reportKind !== "result" && raw.reportKind !== "error") return null;
  if (typeof raw.reportedAt !== "string" || !raw.reportedAt.trim()) return null;
  return {
    state: raw.state,
    reportId: typeof raw.reportId === "string" ? raw.reportId : raw.reportedAt,
    consumedBy: typeof raw.consumedBy === "string" ? raw.consumedBy : undefined,
    reminder: raw.reminder as ContactOutcome | undefined,
    escalation: raw.escalation as ContactOutcome | undefined,
    parentSessionId: raw.parentSessionId,
    leaderSessionId: raw.leaderSessionId,
    leaderName: typeof raw.leaderName === "string" && raw.leaderName.trim() ? raw.leaderName : null,
    reportKind: raw.reportKind,
    reportedAt: raw.reportedAt,
    contactAttemptCount: typeof raw.contactAttemptCount === "number" && raw.contactAttemptCount >= 1 ? raw.contactAttemptCount : 1,
    lastContactAttemptAt: typeof raw.lastContactAttemptAt === "string" && raw.lastContactAttemptAt.trim() ? raw.lastContactAttemptAt : raw.reportedAt,
    acknowledgedAt: typeof raw.acknowledgedAt === "string" ? raw.acknowledgedAt : null,
    acknowledgedBy: typeof raw.acknowledgedBy === "string" ? raw.acknowledgedBy : null,
    escalatedAt: typeof raw.escalatedAt === "string" ? raw.escalatedAt : null,
    escalatedTo: typeof raw.escalatedTo === "string" ? raw.escalatedTo : null,
    escalationCount: typeof raw.escalationCount === "number" && raw.escalationCount >= 0 ? raw.escalationCount : 0,
    boardTicketId: typeof raw.boardTicketId === "string" ? raw.boardTicketId : null,
    boardDepartment: typeof raw.boardDepartment === "string" ? raw.boardDepartment : null,
  };
}

/** Start a new acknowledgement cycle for a child report. Does nothing without a parent. */
export function markLeaderAckPending(
  session: Pick<Session, "id" | "parentSessionId" | "transportMeta">,
  input: {
    leaderSessionId?: string | null;
    leaderName?: string | null;
    reportKind: "result" | "error";
    now?: string;
  },
): void {
  if (!session.parentSessionId) return;
  const transport = isRecord(session.transportMeta) ? session.transportMeta : {};
  // Carry escalationCount forward across re-arms (a fresh report on this same
  // session lineage does not reset the cap — see
  // sweepLeaderAcknowledgements, which compares it with maxEscalations to stop
  // the repeat-escalation loop).
  const existing = readLeaderAckMeta(session);
  const reportedAt = input.now ?? new Date().toISOString();
  patchSessionTransportMeta(session.id, {
    [META_KEY]: {
      state: "pending",
      reportId: randomUUID(),
      parentSessionId: session.parentSessionId,
      leaderSessionId: input.leaderSessionId?.trim() || session.parentSessionId,
      leaderName: input.leaderName?.trim() || null,
      reportKind: input.reportKind,
      reportedAt,
      contactAttemptCount: 1,
      lastContactAttemptAt: reportedAt,
      acknowledgedAt: null,
      acknowledgedBy: null,
      escalatedAt: null,
      escalatedTo: null,
      escalationCount: existing?.escalationCount ?? 0,
      boardTicketId: typeof transport.boardTicketId === "string" ? transport.boardTicketId : null,
      boardDepartment: typeof transport.boardDepartment === "string" ? transport.boardDepartment : null,
    },
  });
}

/** Record a second contact before it is sent. Returns false unless the report is pending. */
export function beginLeaderReminder(
  sessionId: string,
  existing: Pick<Session, "transportMeta"> | null | undefined,
  input?: { now?: string },
): boolean {
  const current = readLeaderAckMeta(existing);
  if (!current || current.state !== "pending") return false;
  patchSessionTransportMeta(sessionId, {
    [META_KEY]: {
      ...current,
      reminder: "attempted",
      contactAttemptCount: (current.contactAttemptCount ?? 1) + 1,
      lastContactAttemptAt: input?.now ?? new Date().toISOString(),
    },
  });
  return true;
}

/** Mark a pending report as read. Returns false if it was already settled or escalated. */
export function acknowledgeLeaderAck(sessionId: string, existing: Pick<Session, "transportMeta"> | null | undefined, input?: {
  acknowledgedBy?: string | null;
  consumedBy?: string;
  now?: string;
}): boolean {
  const current = readLeaderAckMeta(existing);
  if (!current || current.state !== "pending") return false;
  patchSessionTransportMeta(sessionId, {
    [META_KEY]: {
      ...current,
      state: "acknowledged",
      ...(input?.consumedBy ? { consumedBy: input.consumedBy } : {}),
      acknowledgedAt: input?.now ?? new Date().toISOString(),
      acknowledgedBy: input?.acknowledgedBy?.trim() || current.leaderName || current.leaderSessionId,
    },
  });
  return true;
}

/** Claim a pending report for escalation before dispatch, so a crash cannot send it twice. */
export function beginLeaderEscalation(sessionId: string, existing: Pick<Session, "transportMeta"> | null | undefined, input: {
  escalatedTo: string;
  now?: string;
}): boolean {
  const current = readLeaderAckMeta(existing);
  if (!current || current.state !== "pending") return false;
  patchSessionTransportMeta(sessionId, {
    [META_KEY]: {
      ...current,
      state: "escalating",
      escalation: "attempted",
      escalatedAt: input.now ?? new Date().toISOString(),
      escalatedTo: input.escalatedTo,
      escalationCount: (current.escalationCount ?? 0) + 1,
    },
  });
  return true;
}
