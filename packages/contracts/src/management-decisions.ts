export const CLEF_MODELS = [
  "@cf/cloudflare/clef-2",
  "@cf/cloudflare/clef-flash",
  "@cf/cloudflare/clef-omni",
] as const;

export const MANAGEMENT_DECISION_DEFAULTS = {
  timeoutMs: 10_000,
  minProbability: 0.65,
  maxAttemptsPerHour: 30,
} as const;

export type DecisionTarget =
  | { provider: "clef"; model?: typeof CLEF_MODELS[number] }
  | { provider: "muse"; model?: string };

export type DecisionPolicy =
  | { mode: "existing" | "deterministic" }
  | {
      mode: "shadow" | "advisory" | "compare";
      primary: DecisionTarget;
      secondary?: DecisionTarget;
      timeoutMs?: number;
      minProbability?: number;
      maxAttemptsPerHour?: number;
    };

export interface ManagementDecisionsConfig {
  hr?: DecisionPolicy;
  programManager?: DecisionPolicy;
}

export type DecisionRole = keyof ManagementDecisionsConfig;

type DecisionConfidence = { value: number; source: "native_distribution" | "model_reported" | "calibrated" };

export type DecisionAnswer =
  | { type: "noul"; probabilityYes: number }
  | { type: "noul"; answer: boolean; confidence?: DecisionConfidence }
  | { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence?: DecisionConfidence }
  | { type: "score"; score: number; probabilities?: Record<string, number>; confidence?: DecisionConfidence; legend: Record<string, string> };

export type DecisionFailure =
  | "unavailable" | "unqualified" | "quota" | "provider_error" | "invalid_response"
  | "deadline" | "cancelled" | "circuit_open" | "budget" | "input_limit";

export type DecisionAttempt = {
  provider: DecisionTarget["provider"];
  configuredModel?: string;
  latencyMs: number;
} & (
  | { status: DecisionFailure }
  | {
      status: "answered" | "abstained";
      model: string;
      answers: Record<string, DecisionAnswer>;
      usage?: { inputTokens: number; outputTokens: number; estimatedCostUsd: number };
    }
);

export interface ManagementAssessment {
  id: string;
  originId: string;
  role: DecisionRole;
  rubricVersion: string;
  stateRevision: string;
  policyRevision?: string;
  evaluatedAt: string;
  mode: DecisionPolicy["mode"];
  status: "answered" | "abstained" | "unavailable" | "disagreement" | "deterministic" | "stale";
  recommendation?: string;
  selectedAttempt?: number;
  attempts: DecisionAttempt[];
}

export interface ProjectAssessmentView {
  policy: DecisionPolicy;
  providers: { target: DecisionTarget; availability: "configured" | "unavailable" | "unqualified" }[];
  latest: ManagementAssessment | null;
  lastSuccessfulAt: string | null;
  facts: { sessions: number; working: number; needsAttention: number; linkedTickets: number; blockedTickets: number };
  coverage?: { sessionsSampled: number; ticketsSampled: number; unavailableBoards: number };
  /** Both the project snapshot and decision policy match the assessment. */
  current: boolean;
  assessmentCount: number;
  fallbackCount: number;
}
