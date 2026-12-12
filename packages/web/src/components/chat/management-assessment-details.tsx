import type { ManagementAssessment } from "@cuttlefish/contracts"

const outcomeLabels: Record<ManagementAssessment["status"], string> = {
  answered: "Assessment completed",
  abstained: "More evidence needed",
  unavailable: "Assessment unavailable",
  disagreement: "Providers disagreed",
  deterministic: "Deterministic checks only",
  stale: "Assessment is stale",
}

export function ManagementAssessmentDetails({ assessment }: { assessment: ManagementAssessment }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary>{outcomeLabels[assessment.status]}{assessment.mode === "shadow" ? " (shadow)" : ""}</summary>
      <p>{assessment.rubricVersion} · {new Date(assessment.evaluatedAt).toLocaleString()}</p>
      <ul className="max-h-40 space-y-2 overflow-auto">
        {assessment.attempts.map((attempt) => (
          <li key={attempt.provider}>
            <p>
              {attempt.provider} {"model" in attempt ? attempt.model : attempt.configuredModel}
              {" · "}{attempt.status.replaceAll("_", " ")}{" · "}{attempt.latencyMs} ms
            </p>
            {"usage" in attempt && attempt.usage ? (
              <p>{attempt.usage.inputTokens} input tokens · {attempt.usage.outputTokens} output tokens · {"$" + attempt.usage.estimatedCostUsd.toFixed(6)} estimated</p>
            ) : null}
            {"answers" in attempt ? (
              <ul>
                {Object.entries(attempt.answers).map(([id, answer]) => (
                  <li key={id}>
                    {id} · {answer.type === "noul"
                      ? ("probabilityYes" in answer ? (answer.probabilityYes * 100).toFixed(1) + "% yes" : String(answer.answer))
                      : Object.entries(answer.probabilities ?? {}).map(([key, value]) =>
                        `${(answer.type === "score" ? answer.legend[key] : key).replaceAll("_", " ")} ${(value * 100).toFixed(1)}%`,
                      ).join(", ")}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  )
}
