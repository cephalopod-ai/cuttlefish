/**
 * Deny per-employee `cliFlags` that widen the child engine's authority or inject
 * new executables/config (audit A-F2 / F-10, confirmed live in the playtest:
 * onboarding accepted `cliFlags: ["--dangerously-skip-permissions", ...]`).
 *
 * `cliFlags` come from repo/org YAML and are appended to the engine argv AFTER
 * the security flags, so a permission-bypass or `--mcp-config` here escalates the
 * agent's privileges with no explicit trust decision. This policy is applied both
 * at config-load/validation (so a dangerous flag is never persisted) and on the
 * actual spawn path (so a pre-existing config cannot smuggle one through).
 *
 * ARC-CF-001: also denies the Claude CLI headless-bypass flags (`-p`/`--print`,
 * `--json`, `--headless`, `--output-format`) that let the CLI skip its
 * interactive permission/sandbox prompts entirely. This guard previously only
 * existed in `orchestration/adapter/real-adapter.ts`, which has no production
 * caller — folded in here so it's enforced on the actual production paths
 * (spawn-time in `engines/claude-interactive-args.ts`, config-load-time in
 * `gateway/org-validation.ts`).
 */

/** Exact flag names that must never appear in per-employee cliFlags. */
const DISALLOWED_CLI_FLAGS = new Set<string>([
  "--dangerously-skip-permissions",
  "--mcp-config",
  "--mcp-server",
  "--permission-mode",
  "--permission-prompt-tool",
  "--allowedtools",
  "--disallowedtools",
  "--add-dir",
  "--settings",
  "--yolo",
  "--sandbox-bypass",
  "-p",
  "--print",
  "--json",
  "--headless",
  "--output-format",
]);

/** Any flag beginning with one of these (case-insensitive) is disallowed. */
const DISALLOWED_PREFIXES = ["--dangerously"];

/** Values that lift an engine's sandbox whichever flag carries them, for example
 *  Codex `--sandbox danger-full-access` or `-c sandbox_mode="danger-full-access"`. */
const DISALLOWED_VALUE = "danger-full-access";

/** Normalize `--flag=value` / `--Flag` to a comparable bare flag token. */
function bareFlag(flag: string): string {
  return flag.split("=")[0].trim().toLowerCase();
}

interface FlagGroup {
  tokens: string[];
  disallowed: boolean;
}

/** Pair each flag with the separate values that follow it, so that both are judged
 *  and removed together. */
function groupFlags(flags: readonly string[]): FlagGroup[] {
  const groups: FlagGroup[] = [];
  for (const token of flags) {
    const current = groups.at(-1);
    const isValue = !token.startsWith("-") && current !== undefined;
    const group = isValue ? current : { tokens: [], disallowed: false };
    if (!isValue) groups.push(group);
    group.tokens.push(token);
    const bare = bareFlag(token);
    group.disallowed ||= token.toLowerCase().includes(DISALLOWED_VALUE)
      || DISALLOWED_CLI_FLAGS.has(bare)
      || DISALLOWED_PREFIXES.some((prefix) => bare.startsWith(prefix));
  }
  return groups;
}

/** Returns the first disallowed flag in the list, or undefined if all are allowed. */
export function findDisallowedCliFlag(flags: readonly string[]): string | undefined {
  return groupFlags(flags).find((group) => group.disallowed)?.tokens[0];
}

/** Drop any disallowed flags and their values (spawn-path defense-in-depth). Returns
 *  the kept flags. A value left behind would reach the CLI as a positional prompt. */
export function stripDisallowedCliFlags(flags: readonly string[]): string[] {
  return groupFlags(flags).filter((group) => !group.disallowed).flatMap((group) => group.tokens);
}
