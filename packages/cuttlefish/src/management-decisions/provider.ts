import type { DecisionAttempt, DecisionFailure, DecisionRole, DecisionTarget } from "@cuttlefish/contracts";

export type DecisionQuestion = { instructions: string } & (
  | { type: "noul" }
  | { type: "choice"; criteria: Record<string, string> }
  | { type: "score"; criteria: readonly string[] }
);

type StateValue = string | number | boolean | null | readonly StateValue[] | { [key: string]: StateValue };

export interface DecisionInput {
  role: DecisionRole;
  originId: string;
  rubricVersion: string;
  /** Optional hash of local source material omitted from the provider payload. */
  materialRevision?: string;
  state: Record<string, StateValue>;
  questions: Record<string, DecisionQuestion>;
}

export type ProviderResult = Extract<DecisionAttempt, { answers: unknown }>;
export type DecisionProvider = (
  target: DecisionTarget,
  input: DecisionInput,
  signal: AbortSignal,
) => Promise<Pick<ProviderResult, "model" | "answers" | "usage">>;

export class DecisionProviderError extends Error {
  constructor(readonly reason: DecisionFailure) {
    super(reason);
  }
}
