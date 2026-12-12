import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ProjectAssessmentView } from "@cuttlefish/contracts"
import { ProjectAssessment } from "../project-assessment"

const api = vi.hoisted(() => ({ getProjectAssessment: vi.fn(), assessProject: vi.fn() }))
vi.mock("@/lib/api", () => ({ api }))

const base: ProjectAssessmentView = {
  policy: { mode: "advisory", primary: { provider: "clef" } },
  latest: null, current: false, lastSuccessfulAt: null,
  assessmentCount: 0, fallbackCount: 0, providers: [],
  facts: { sessions: 3, working: 1, needsAttention: 1, linkedTickets: 1, blockedTickets: 1 },
}

describe("Program Manager assessment", () => {
  it("shows that an earlier recommendation is stale after an assessment changes", async () => {
    api.getProjectAssessment.mockResolvedValue(base)
    api.assessProject.mockResolvedValue({
      ...base,
      latest: { id: "assessment", originId: "project", role: "programManager", mode: "advisory", status: "stale",
        recommendation: "continue", rubricVersion: "program-project/1", evaluatedAt: "2026-12-12T12:00:00.000Z",
        stateRevision: "old", attempts: [] },
      assessmentCount: 1,
    })
    const client = new QueryClient()
    render(<QueryClientProvider client={client}><ProjectAssessment projectId="project" /></QueryClientProvider>)
    fireEvent.click(await screen.findByRole("button", { name: "Assess project" }))
    expect(await screen.findByText(/Project state changed/)).toBeTruthy()
    expect(screen.queryByText("Continue current work")).toBeNull()
    expect(api.assessProject).toHaveBeenCalledWith("project")
  })
})

it("exposes an initial read failure and allows retry", async () => {
  api.getProjectAssessment.mockRejectedValueOnce(new Error("read failed")).mockResolvedValue(base)
  const client = new QueryClient()
  render(<QueryClientProvider client={client}><ProjectAssessment projectId="unavailable" /></QueryClientProvider>)
  expect((await screen.findByRole("alert")).textContent).toContain("read failed")
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  expect(await screen.findByRole("button", { name: "Assess project" })).toBeTruthy()
})
