import { wrapUntrustedMessage } from "../sessions/untrusted-input.js";
import { renderHandoff, type HandoffEvidence } from "../sessions/handoff.js";
import { redactText } from "../shared/redact.js";
import fs from "node:fs";
import path from "node:path";
import { CUTTLEFISH_HOME } from "../shared/paths.js";
import { safeWriteFile } from "../shared/safe-write.js";
import type { EngineFailureReason, EngineHistoryMessage, Session } from "../shared/types.js";
import type { ModelFallbackCandidate } from "../shared/model-fallback.js";

// Only this legacy continuation needs the original transcript. A queued
// handoff can contain older document formats without a Markdown heading.
export const fallbackWithoutHandoff = "Continue this conversation and respond to the last USER message after an operator-approved model fallback.";

export function isQueuedHandoff(queueItemId: string | undefined, prompt: string) {
  return queueItemId?.startsWith("fallback:") && prompt !== fallbackWithoutHandoff;
}

function safe(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "fallback";
}

function isoStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "").replace("Z", "Z");
}

export function createModelFallbackHandoff(opts: {
  session: Session;
  employeeName?: string | null;
  fromEngine: string;
  fromModel?: string | null;
  target: ModelFallbackCandidate;
  failureReason: EngineFailureReason;
  prompt: string;
  recentMessages: EngineHistoryMessage[];
  detail?: string;
  evidence?: HandoffEvidence;
}): { path: string; relativePath: string; markdown: string } {
  const dir = path.join(CUTTLEFISH_HOME, "handoffs", "model-fallback", opts.session.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = isoStamp() + "_" + safe(opts.fromEngine) + "-to-" + safe(opts.target.engine) + ".md";
  const full = path.join(dir, file);
  const md = [
    "# Model Fallback Handoff",
    wrapUntrustedMessage(redactText(JSON.stringify({ session: opts.session.id, from: opts.fromEngine, fromModel: opts.fromModel,
      target: opts.target.engine, model: opts.target.model, via: opts.target.via, source: opts.target.source,
      reason: opts.failureReason, createdAt: new Date().toISOString() })).slice(0, 1024), { source: "fallback metadata" }),
    renderHandoff({ sessionId: opts.session.id, prompt: opts.prompt, messages: opts.recentMessages,
      interruption: opts.detail || opts.failureReason, evidence: opts.evidence,
      constraint: opts.session.executionBoundary?.requirement }),
  ].join("\n\n");

  // Atomic + audited: handoff packets are a rare, security-relevant record of a
  // model fallback the operator may later approve (F1), so they enter the ledger.
  safeWriteFile(full, md, { audit: { actor: "gateway", op: "model-fallback.handoff" } });
  return { path: full, relativePath: path.relative(CUTTLEFISH_HOME, full), markdown: md };
}
