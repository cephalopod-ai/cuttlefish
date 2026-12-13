import { expect, test } from "@playwright/test"

test("Task outcomes keep the admission cutoff across pages and distinguish replacement providers", async ({ page }) => {
  const cutoff = "2026-12-13T15:00:00.000Z"
  await page.route("**/api/orchestration/telemetry/summary*", async route => {
    const url = new URL(route.request().url())
    const offset = Number(url.searchParams.get("offset") ?? 0)
    const eligible = offset === 0 ? 2 : 1
    const response = await route.fetch()
    const json = await response.json()
    json.summary.tasks = {
      page: { cutoff, offset, limit: 2, nextOffset: offset ? null : 2, partial: true, budgetLimited: false },
      eligible, started: 1, submitted: 1, noPatch: eligible - 1, blocked: eligible - 1, cancelled: 0,
      firstResolved: 0, firstAttemptResolved: 0, eventualResolved: 1, patches: 2, conclusive: 2, verified: 1,
      revisions: 1, reworked: 1, recovered: 1, recoveryAttempts: 1, pendingSelection: 0,
      retryProviderChanges: 1, retryProviderComparisons: 2,
      candidateConclusive: 0, candidateVerified: 0, candidatePatches: 0, selected: 0,
      stale: 0, expiredEvidence: 0, missingEvidence: 0, incompleteTasks: 0, reviewSamples: 2, measuredCost: null,
      reviewerFindings: 0, humanInterventions: 1, regressed: 0, regressionSamples: 0, costSamples: 0,
      joinedTurns: 4, expectedTurns: 4, initiationRate: 1 / eligible, submissionRate: 1 / eligible,
      firstPassResolution: 0, firstSubmissionSuccess: 0, coverage: 1, passRate: 0.5,
      eventualResolution: 1 / eligible, recoveryRate: 1, regressionRate: null, humanInterventionRate: 1 / eligible,
      costPerVerifiedTask: null, avgTimeToPatchMs: 20, avgTimeToVerifiedMs: 80, validationMs: 15,
    }
    await route.fulfill({ response, json })
  })
  await page.goto("/orchestration?tab=Telemetry")
  await expect(page.getByText("0% (0/2)", { exact: true })).toBeVisible()
  await expect(page.getByText("0% (0/1)", { exact: true })).toBeVisible()
  await page.getByText("Revisions, human review, candidate checks and task costs").click()
  await expect(page.getByText("1 (2 samples)", { exact: true })).toBeVisible()
  const next = page.waitForRequest(req => new URL(req.url()).searchParams.get("offset") === "2")
  await page.getByRole("button", { name: "Next tasks" }).click()
  expect(new URL((await next).url()).searchParams.get("cutoff")).toBe(cutoff)
  await expect(page.getByText("Task outcomes · 1 eligible on this page")).toBeVisible()
  await expect(page.getByRole("button", { name: "Next tasks" })).toBeDisabled()
})
