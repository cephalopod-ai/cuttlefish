import { MANAGEMENT_DECISION_DEFAULTS } from "@cuttlefish/contracts"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { ManagementAssessmentDetails } from "./management-assessment-details"

const recommendations: Record<string, string> = {
  continue: "Continue current work",
  review: "Review linked work",
  pause: "Consider pausing new assignments",
  escalate: "Ask the operator to review the blocker",
}

export function ProjectAssessment({ projectId }: { projectId: string }) {
  const client = useQueryClient()
  const queryKey = ["collaboration", "project-assessment", projectId]
  const query = useQuery({
    queryKey,
    queryFn: () => api.getProjectAssessment(projectId),
    retry: false,
    refetchInterval: 30_000,
  })
  const run = useMutation({
    mutationFn: () => api.assessProject(projectId),
    onSuccess: (result) => client.setQueryData(queryKey, result),
  })
  const view = query.data
  if (query.error) return <p role="alert" className="p-3 text-sm text-destructive">
    Could not read the Program Manager assessment. {query.error.message}{" "}
    <Button size="sm" variant="outline" onClick={() => void query.refetch()}>Retry</Button>
  </p>
  if (!view) return null

  return (
    <section aria-label="Program Manager assessment" className="shrink-0 border-b px-4 py-2 text-xs sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">Program Manager assessment</h2>
        <Button size="sm" variant="outline" disabled={run.isPending} onClick={() => run.mutate()}>
          {run.isPending ? "Assessing…" : "Assess project"}
        </Button>
      </div>
      <p className="text-muted-foreground">
        {view.facts.sessions} sessions, {view.facts.working} working, {view.facts.needsAttention} need attention,
        {" "}{view.facts.blockedTickets} of {view.facts.linkedTickets} linked tickets blocked
      </p>
      {view.coverage ? <p className="text-muted-foreground">
        Current sample includes {view.coverage.sessionsSampled} of {view.facts.sessions} sessions and{" "}
        {view.coverage.ticketsSampled} of {view.facts.linkedTickets} tickets.
        {view.coverage.unavailableBoards ? ` Unavailable boards: ${view.coverage.unavailableBoards}.` : null}
      </p> : null}
      {run.error ? <p role="alert" className="text-destructive">{run.error.message}</p> : null}
      {view.latest ? (
        <div role="status" className="mt-1">
          {view.current ? (view.latest.recommendation ? recommendations[view.latest.recommendation] : null)
            : <p>Project state changed or the policy no longer matches. Run a new assessment for a current recommendation.</p>}
          <ManagementAssessmentDetails assessment={view.latest} />
        </div>
      ) : null}
      <details className="mt-1 text-muted-foreground">
        <summary>Providers and usage</summary>
        <div>{view.policy.mode} mode</div>
        {view.providers.map(({ target, availability }, index) => (
          <div key={target.provider}>
            {index === 0 ? "Primary" : "Secondary"} {target.provider} {target.model ?? (target.provider === "clef" ? "Clef 2" : "engine default")} · {availability}
          </div>
        ))}
        {"primary" in view.policy ? (
          <div>{view.policy.timeoutMs ?? MANAGEMENT_DECISION_DEFAULTS.timeoutMs} ms deadline · {view.policy.maxAttemptsPerHour ?? MANAGEMENT_DECISION_DEFAULTS.maxAttemptsPerHour} attempts per hour · {view.policy.minProbability ?? MANAGEMENT_DECISION_DEFAULTS.minProbability} minimum probability</div>
        ) : null}
        <div>{view.fallbackCount} fallbacks across {view.assessmentCount} recent assessments</div>
        {view.lastSuccessfulAt ? <div>Last successful assessment {new Date(view.lastSuccessfulAt).toLocaleString()}</div> : null}
      </details>
    </section>
  )
}
