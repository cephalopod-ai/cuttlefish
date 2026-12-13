import { wrapUntrustedMessage } from "../untrusted-input.js";
import { redactText } from "../../shared/redact.js";
import { historyGroups, omission, reference } from "./history.js";
import type {
  ContextDropRecord,
  ContextManagedHistoryMessage,
  ContextSlotUsage,
  ContextSummaryRecord,
} from "./block.js";
import { estimateMessageTokens, estimateTokens } from "./budget.js";

export interface SelectContextMessagesInput {
  systemPrompt: string;
  prompt: string;
  historyMessages: ContextManagedHistoryMessage[];
  availableInputTokens: number;
}

export interface SelectContextMessagesResult {
  messages: ContextManagedHistoryMessage[];
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  estimatedOverflowTokens: number;
  slots: ContextSlotUsage[];
  dropped: ContextDropRecord[];
  summarized: ContextSummaryRecord[];
}

const LONG_LOW_VALUE_CHARS = 4_000;
const TRUNCATED_LOW_VALUE_CHARS = 2_000;
const SUMMARY_EXCERPT_CHARS = 160;
const SUMMARY_MAX_CHARS = 1_200;

export function selectContextMessages(input: SelectContextMessagesInput): SelectContextMessagesResult {
  const dropped: ContextDropRecord[] = [];
  const summarized: ContextSummaryRecord[] = [];
  const baseTokens = estimateTokens(input.systemPrompt) + estimateTokens(input.prompt);
  const history = input.historyMessages;
  const estimatedTokensBefore = baseTokens + estimateMessageTokens(history.filter(m => !m.partial));
  const reduce = estimatedTokensBefore > input.availableInputTokens;
  const groups = historyGroups(history, dropped, reduce);
  const indexes = groups.flat().sort((a, b) => a - b);
  const latest = (predicate: (message: ContextManagedHistoryMessage) => boolean) => {
    for (let i = indexes.length - 1; i >= 0; i--) {
      if (predicate(history[indexes[i]])) return indexes[i];
    }
  };
  const objective = latest(m => m.role === "user" && m.content.trim() === input.prompt.trim()) ?? latest(m => m.role === "user");
  const assistant = latest(m => m.role === "assistant");
  const diagnostic = reduce ? latest(m => isLowValue(m) && DIAGNOSTIC.test(m.content)) : undefined;
  const pinned = new Set([objective, assistant, diagnostic]);
  const candidates = history.slice();
  if (reduce) {
    const objectiveTokens = objective === undefined ? 0 : estimateTokens(history[objective].content);
    const pinnedRows = groups.filter(group => group.some(i => pinned.has(i))).flat().filter(i => i !== objective);
    const charsPerRow = Math.floor((input.availableInputTokens - baseTokens - objectiveTokens) * 4 / Math.max(1, pinnedRows.length));
    // Reserve space for the data boundary and reference. If the protected
    // objective and minimum diagnostic still overflow, report the estimate.
    const pinnedLimit = Math.max(80, Math.min(TRUNCATED_LOW_VALUE_CHARS, charsPerRow - 256));
    for (const i of indexes) {
      const m = history[i];
      const protectedRow = pinnedRows.includes(i);
      if (i === objective || !isLowValue(m) || m.content.length <= (protectedRow ? Math.min(charsPerRow, LONG_LOW_VALUE_CHARS) : LONG_LOW_VALUE_CHARS)) continue;
      if (protectedRow && m.content.length <= pinnedLimit + 256) continue;
      const text = redactText(m.content);
      const limit = protectedRow ? pinnedLimit : TRUNCATED_LOW_VALUE_CHARS;
      const excerpt = i === diagnostic ? diagnosticExcerpt(text, limit) : text.slice(0, limit);
      const ref = reference(m);
      const content = wrapUntrustedMessage(`${excerpt}\n\n[truncated by context manager] [source ${ref}]`, { source: "truncated history" });
      summarized.push({ reason: "long_tool_output_truncated", originalMessages: 1, summaryChars: content.length, refs: [ref] });
      candidates[i] = { ...m, role: m.role === "system" ? "assistant" : m.role, content };
    }
  }

  const selectedIndexes = new Set<number>();
  let used = baseTokens;
  for (const required of [true, false]) {
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (group.some(index => pinned.has(index)) !== required) continue;
      const tokens = group.reduce((sum, index) => sum + estimateTokens(candidates[index].content), 0);
      if (required || used + tokens <= input.availableInputTokens) {
        for (const index of group) selectedIndexes.add(index);
        used += tokens;
      }
    }
  }

  const omitted = indexes.filter(i => !selectedIndexes.has(i)).map(i => history[i]);
  for (const message of omitted) dropped.push(omission(message, "over_budget"));
  const selected = candidates.filter((_, index) => selectedIndexes.has(index));
  const summary = buildExtractiveSummary(omitted, input.availableInputTokens - used);
  if (summary) {
    selected.unshift(summary);
    summarized.push({ reason: "older_messages_extract", originalMessages: omitted.length,
      summaryChars: summary.content.length, refs: omitted.slice(-4).map(reference) });
  }
  const estimatedTokensAfter = baseTokens + estimateMessageTokens(selected);
  const slots = slotUsage(input.systemPrompt, selected);
  const estimatedOverflowTokens = Math.max(0, estimatedTokensAfter - input.availableInputTokens);
  return { messages: selected, estimatedTokensBefore, estimatedTokensAfter, estimatedOverflowTokens, slots, dropped, summarized };
}

// Tool text is never proof of validation. Keep the last actionable lines
// even when a diagnostic occurs after thousands of characters of progress.
const DIAGNOSTIC = /\b(?:error|failed|failure|fail|exception|unresolved|blocked)\b/i;
function diagnosticExcerpt(text: string, limit: number) {
  const lines = text.split("\n");
  let index = lines.length - 1;
  while (index >= 0 && !DIAGNOSTIC.test(lines[index])) index--;
  if (index < 0) return text.slice(-limit);
  const start = Math.max(0, lines[index].search(DIAGNOSTIC) - Math.min(128, Math.floor(limit / 4)));
  return lines.slice(index, index + 8).join("\n").slice(start, start + limit);
}

function buildExtractiveSummary(omitted: ContextManagedHistoryMessage[], remainingTokens: number): ContextManagedHistoryMessage | null {
  const title = "Older conversation omitted by context manager.";
  const available = Math.min(SUMMARY_MAX_CHARS, 4 * remainingTokens - wrapUntrustedMessage("", { source: "history" }).length);
  if (omitted.length === 0 || available < title.length) return null;
  const roleCounts = omitted.reduce<Record<string, number>>((acc, message) => {
    acc[message.role] = (acc[message.role] ?? 0) + 1;
    return acc;
  }, {});
  const roleText = Object.entries(roleCounts).map(([role, count]) => `${role}: ${count}`).join(", ");
  const excerpts = omitted.slice(-4).map((message) => {
    const oneLine = redactText(message.content).replace(/\s+/g, " ").trim().slice(0, SUMMARY_EXCERPT_CHARS);
    return `- ${message.role} [source ${reference(message)}]: ${oneLine}`;
  });
  const content = [
    title,
    `Omitted messages: ${omitted.length} (${roleText}).`,
    "Extractive excerpts:",
    ...excerpts,
  ].join("\n").slice(0, available);
  const wrapped = wrapUntrustedMessage(content, { source: "history" });
  if (estimateTokens(wrapped) > remainingTokens) return null;
  return {
    role: "assistant",
    content: wrapped,
    timestamp: Math.min(...omitted.map((message) => message.timestamp ?? Date.now())) - 1,
  };
}

function slotUsage(systemPrompt: string, messages: ContextManagedHistoryMessage[]): ContextSlotUsage[] {
  let recentConversation = 0;
  let olderConversationSummary = 0;
  let recentToolResults = 0;
  let summarizedToolResults = 0;
  for (const message of messages) {
    const tokens = estimateTokens(message.content);
    if (message.role === "assistant" && message.content.includes("Older conversation omitted by context manager.")) {
      olderConversationSummary += tokens;
    } else if (message.content.includes("[truncated by context manager]")) {
      summarizedToolResults += tokens;
    } else if (isLowValue(message)) {
      recentToolResults += tokens;
    } else {
      recentConversation += tokens;
    }
  }
  return [
    { slot: "system_prompt", estimatedTokens: estimateTokens(systemPrompt) },
    { slot: "recent_conversation", estimatedTokens: recentConversation },
    { slot: "older_conversation_summary", estimatedTokens: olderConversationSummary },
    { slot: "recent_tool_results", estimatedTokens: recentToolResults },
    { slot: "summarized_tool_results", estimatedTokens: summarizedToolResults },
    { slot: "retrieved_memory", estimatedTokens: 0 },
  ];
}

function isLowValue(message: ContextManagedHistoryMessage): boolean {
  return message.role === "assistant" || message.role === "notification" || message.role === "tool"
    || message.role === "tool_result" || message.role === "tool_request" || Boolean(message.toolCall);
}
