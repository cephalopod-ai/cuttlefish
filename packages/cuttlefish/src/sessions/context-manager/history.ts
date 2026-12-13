import { createHash } from "node:crypto";
import { redactText } from "../../shared/redact.js";
import type { ContextDropRecord, ContextManagedHistoryMessage as Message } from "./block.js";

// Registry IDs resolve within the current session. For imported history the
// digest allows a caller to look up the original row without logging its text.
export function reference(message: Message) {
  return message.id && /^[a-zA-Z0-9_-]{1,96}$/.test(message.id) && redactText(message.id) === message.id ? message.id
    : createHash("sha256").update(JSON.stringify([message.role, message.timestamp, message.toolId, message.toolCall, message.content])).digest("hex");
}

export function omission(message: Message, reason: ContextDropRecord["reason"]): ContextDropRecord {
  return { reason, role: message.role, chars: message.content.length, ref: reference(message) };
}

const response = (m: Message) => m.role === "tool" || m.role === "tool_result";
const request = (m: Message) => m.role === "tool_request" || (m.role === "assistant" && !!(m.toolId || m.toolCall));

// Native rows with only toolCall are often self-contained tool observations.
// A separate response must match its request, including when one is partial.
export function historyGroups(history: Message[], dropped: ContextDropRecord[], reduce: boolean) {
  const invalid = new Set<number>();
  const pairs = new Map<number, number>();
  const calls = new Map<string, number>();
  for (const [index, row] of history.entries()) {
    if (request(row) && row.toolId) calls.set(row.toolId, index);
    if (!response(row)) continue;
    const at = row.toolId ? calls.get(row.toolId) : index - 1;
    const call = at === undefined ? undefined : history[at];
    if (at === undefined || !call || !request(call) || call.toolId !== row.toolId
      || (call.toolCall && row.toolCall && call.toolCall !== row.toolCall) || pairs.has(at)) {
      invalid.add(index);
      continue;
    }
    pairs.set(at, index);
    pairs.set(index, at);
  }

  const groups: number[][] = [];
  for (const [index, row] of history.entries()) {
    const peer = pairs.get(index);
    if (row.partial || invalid.has(index) || (peer !== undefined && history[peer].partial)
      || (peer === undefined && request(row) && (row.toolId || row.role === "tool_request"))) {
      dropped.push(omission(row, row.partial ? "partial_message" : "incomplete_tool_pair"));
      continue;
    }
    if (peer !== undefined && peer < index) continue;
    if (peer === undefined && reduce && (row.role === "assistant" || row.role === "notification")) {
      const previous = groups.at(-1);
      const prior = history[index - 1];
      if (previous?.length === 1 && previous[0] === index - 1 && prior.role === row.role
        && prior.toolCall === row.toolCall && prior.content === row.content
        && !prior.blocks && !row.blocks && !prior.media && !row.media) {
        groups.pop();
        dropped.push(omission(prior, "duplicate_low_value"));
      }
    }
    groups.push(peer === undefined ? [index] : [index, peer]);
  }
  return groups;
}
