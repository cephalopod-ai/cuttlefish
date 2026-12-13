import { canonicalSha256 } from "../shared/canonical-json.js";
import { redactText } from "../shared/redact.js";
import type { StreamDelta } from "../shared/types.js";

// Worker-reported output is useful for investigation, but is neither a host
// receipt nor tied to a frozen patch. A shell command can contain credentials,
// so retain only its identity and a bounded, redacted diagnostic.
export function reportedFailure(delta: StreamDelta) {
  if (delta.type !== "tool_result" || typeof delta.content !== "string") return;
  const text = delta.content.slice(-4096);
  const exit = /\(exit (-?\d{1,6})\)(?:: |$)/.exec(text);
  if (exit ? Number(exit[1]) === 0 : !/^(?:error|fail(?:ed|ure)?|[\w.-]+ failed)\b/i.test(text)) return;
  const operation = exit ? "command" : delta.toolName && /^[a-zA-Z0-9_.-]{1,64}$/.test(delta.toolName)
    ? redactText(delta.toolName) : "tool";
  const detail = exit ? text.slice(exit.index + exit[0].length) : text;
  return {
    origin: "unverified worker tool result", applicability: "unknown", operation,
    exitCode: exit ? Number(exit[1]) : undefined,
    diagnostic: redactText(detail).slice(0, 512) || "No diagnostic supplied",
    signature: canonicalSha256(text), at: new Date().toISOString(),
  };
}
