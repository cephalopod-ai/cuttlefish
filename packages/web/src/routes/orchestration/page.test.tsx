import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { runAxe, formatViolations } from "@/test/axe"
import OrchestrationPage from "./page"
import {
  applyDualLaneWinner,
  loadOrchestrationDashboard,
  pauseOrchestrationQueue,
  retryContinuation,
  resumeOrchestrationQueue,
  selectDualLaneWinner,
  stopOrchestrationLease,
  type OrchestrationDashboardData,
} from "@/lib/orchestration-api"

vi.mock("@/components/page-layout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ToolbarActions: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/lib/orchestration-api", () => ({
  applyDualLaneWinner: vi.fn(async () => ({ ok: true })),
  loadOrchestrationDashboard: vi.fn(),
  pauseOrchestrationQueue: vi.fn(async () => ({ ok: true })),
  retryContinuation: vi.fn(async () => ({ ok: true })),
  resumeOrchestrationQueue: vi.fn(async () => ({ ok: true })),
  selectDualLaneWinner: vi.fn(async () => ({ ok: true })),
  stopOrchestrationLease: vi.fn(async () => ({ ok: true })),
}))

const loadMock = vi.mocked(loadOrchestrationDashboard)
const applyMock = vi.mocked(applyDualLaneWinner)
const pauseQueueMock = vi.mocked(pauseOrchestrationQueue)
const retryMock = vi.mocked(retryContinuation)
const resumeQueueMock = vi.mocked(resumeOrchestrationQueue)
const selectMock = vi.mocked(selectDualLaneWinner)
const stopLeaseMock = vi.mocked(stopOrchestrationLease)

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  window.history.replaceState({}, "", "/orchestration")
})

describe("OrchestrationPage", () => {
  it("renders disabled runtime state and empty operational sections", async () => {
    loadMock.mockResolvedValueOnce(sampleData({
      status: {
        enabled: false,
        runtimeBound: false,
        degraded: false,
        queuePaused: false,
        pausedAt: null,
        pauseReason: null,
        disabledReason: "orchestration is disabled",
        degradedReason: null,
        counts: { workers: 0, runningLeases: 0, queueItems: 0, allocations: 0, continuations: 0, activeWork: false },
      },
      workers: [],
    }))

    render(<OrchestrationPage />)

    expect(await screen.findByText("Disabled by gateway configuration")).toBeTruthy()
    expect(screen.getByText("orchestration is disabled")).toBeTruthy()
    expect((screen.getAllByRole("button", { name: "Pause queue" })[0] as HTMLButtonElement).disabled).toBe(true)
    activateTab("Workers")
    expect(await screen.findByText("No workers match this search.")).toBeTruthy()
  })

  it("renders paused state and resumes the global queue", async () => {
    loadMock.mockResolvedValue(sampleData({
      status: {
        enabled: true,
        runtimeBound: true,
        degraded: false,
        queuePaused: true,
        pausedAt: "2026-06-24T10:00:00.000Z",
        pauseReason: "operator hold",
        disabledReason: null,
        degradedReason: null,
        counts: { workers: 1, runningLeases: 0, queueItems: 1, allocations: 0, continuations: 1, activeWork: true },
      },
      queue: [{ taskId: "queued-task", coordinatorId: "coord", state: "blocked_resource" }],
    }))

    render(<OrchestrationPage />)

    expect(await screen.findByText("Queue paused, 0 running lease(s)")).toBeTruthy()
    expect(screen.getByText("Queue paused: operator hold")).toBeTruthy()
    fireEvent.click(screen.getAllByRole("button", { name: "Resume queue" })[0])

    await waitFor(() => expect(resumeQueueMock).toHaveBeenCalled())
  })

  it("shows stop only for running leases and surfaces stop failures", async () => {
    stopLeaseMock.mockRejectedValueOnce(new Error("mapped session engine is not interruptible"))
    loadMock.mockResolvedValue(sampleData({
      status: {
        enabled: true,
        runtimeBound: true,
        degraded: false,
        queuePaused: false,
        pausedAt: null,
        pauseReason: null,
        disabledReason: null,
        degradedReason: null,
        counts: { workers: 1, runningLeases: 1, queueItems: 0, allocations: 1, continuations: 0, activeWork: true },
      },
      leases: [
        { leaseId: "lease-run", taskId: "task-run", coordinatorId: "coord", workerId: "worker-1", role: "seniorImplementer", state: "running", leaseExpiresAt: "2026-06-24T10:05:00.000Z" },
        { leaseId: "lease-old", taskId: "task-old", coordinatorId: "coord", workerId: "worker-1", role: "seniorImplementer", state: "released" },
      ],
    }))

    render(<OrchestrationPage />)

    const stopButtons = await screen.findAllByRole("button", { name: "Stop lease" })
    expect(stopButtons).toHaveLength(1)
    fireEvent.click(stopButtons[0])

    await waitFor(() => expect(stopLeaseMock).toHaveBeenCalledWith("lease-run", "Stopped from dashboard"))
    expect(await screen.findByText("mapped session engine is not interruptible")).toBeTruthy()
  })

  it("distinguishes task denominators, partial evidence and observed resources", async () => {
    const data = sampleData()
    const cutoff = "2026-05-01T00:00:00.000Z"
    data.telemetry.summary.tasks = {
      page: { cutoff, offset: 0, limit: 100, nextOffset: 100, partial: true, budgetLimited: true },
      eligible: 100, started: 80, submitted: 60, noPatch: 40, blocked: 10, cancelled: 10,
      firstResolved: 45, firstAttemptResolved: 43, eventualResolved: 45, patches: 60, conclusive: 50, verified: 45,
      revisions: 0, reworked: 0, recovered: 0, recoveryAttempts: 0, pendingSelection: 1,
      candidateConclusive: 2, candidateVerified: 1, candidatePatches: 2, selected: 0,
      stale: 2, expiredEvidence: 4, missingEvidence: 7, incompleteTasks: 0, reviewSamples: 5, measuredCost: 0.02, reviewerFindings: 3, humanInterventions: 0,
      regressed: 0, regressionSamples: 0, costSamples: 2, joinedTurns: 50, expectedTurns: 80,
      initiationRate: 0.8, submissionRate: 0.6, firstPassResolution: 0.45, firstSubmissionSuccess: 0.75,
      coverage: 50 / 60, passRate: 0.9, eventualResolution: 0.45, recoveryRate: null, regressionRate: null,
      humanInterventionRate: 0, costPerVerifiedTask: null, avgTimeToPatchMs: 500,
      avgTimeToVerifiedMs: 650, validationMs: 115,
    }
    data.telemetry.summary.totals = {
      ...bucket(50), costSamples: 0, estimatedCost: 0.005, estimateSamples: 1, peakContextTokens: 450,
      cachedInputTokens: 0, cachedInputSamples: 2, usagePartial: 7, unknownBilling: 3, latestCapacityResetAt: cutoff,
    }
    data.telemetry.summary.logTruncated = true
    loadMock.mockResolvedValue(data)
    render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Telemetry" })
    activateTab("Telemetry")

    expect((await screen.findByText("First-pass resolution")).nextElementSibling?.textContent).toBe("45% (45/100)")
    expect(screen.getByText("60% (60/100)")).toBeTruthy()
    expect(screen.getByText("75% (45/60)")).toBeTruthy()
    expect(screen.getByText(/Evidence budget exhausted/)).toBeTruthy()
    expect(screen.getByText(/Expired evidence 4/)).toBeTruthy()
    expect(screen.getByText(/Truncated role log/)).toBeTruthy()
    expect(screen.getByText("Turns with unknown billing route").nextElementSibling?.textContent).toBe("3")
    expect(screen.getByText("Capacity reset").nextElementSibling?.textContent).toBe(cutoff)
    expect(screen.getByText("Reported charges").nextElementSibling?.textContent).toBe("Unknown")
    expect(screen.getByText("Estimated charges").nextElementSibling?.textContent).toBe("$0.0050 (1 sample)")
    expect(screen.getByText("Cached input tokens").nextElementSibling?.textContent).toBe("0 (2 samples)")
    expect(screen.getByText("Peak context (tokens)").nextElementSibling?.textContent).toBe("450")
    fireEvent.click(screen.getByRole("button", { name: "Next tasks" }))
    await waitFor(() => expect(loadMock).toHaveBeenLastCalledWith({ cutoff, offset: 100, limit: 100 }))
  })

  it("withholds task resolution for older gateway summaries", async () => {
    const data = sampleData()
    data.telemetry.summary.totals = { ...bucket(5), firstResolved: 5, firstSubmitted: 5 }
    loadMock.mockResolvedValue(data)
    render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Telemetry" })
    activateTab("Telemetry")
    expect(await screen.findByText("Task outcomes unavailable.")).toBeTruthy()
    expect(screen.queryByText("First-pass resolution")).toBeNull()
  })

  it("shows retry only for failed continuations and runs the retry action", async () => {
    loadMock.mockResolvedValue(sampleData({
      continuations: [
        { taskId: "failed-task", coordinatorId: "coord", mode: "single_worker", state: "failed", retryCount: 1, updatedAt: "2026-06-24T10:00:00.000Z", execution: "completed", verification: {
          status: "failed",
          checks: [{ id: "unit", diagnostic: "mismatch", status: "failed", file: "src/a.ts", line: 3, baseline: { status: "passed" }, comparison: "introduced",
            tests: { discovered: 2, executed: 1, passed: 0, failed: 1, skipped: 1, incomplete: 0 } },
            { id: "regression", status: "failed", diagnostic: "mismatch",
              testChanges: { introduced: ["div"], persistent: ["mul"], resolved: ["sub"] } }],
        }, lastError: "engine failed" },
        { taskId: "queued-task", coordinatorId: "coord", mode: "single_worker", state: "queued", retryCount: 0, updatedAt: "2026-06-24T10:00:00.000Z" },
      ],
    }))

    render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Continuations" })
    activateTab("Continuations")

    const retryButtons = await screen.findAllByRole("button", { name: "Retry" })
    expect(screen.getByText(/Execution completed · Verification failed/)).toBeTruthy()
    expect(screen.getByText(/src\/a.ts:3 · baseline passed \(introduced\)/)).toBeTruthy()
    expect(screen.getByText(/2 discovered, 1 executed/)).toBeTruthy()
    expect(screen.getByText("introduced · div")).toBeTruthy()
    expect(screen.getByText("persistent · mul")).toBeTruthy()
    expect(screen.getByText("resolved · sub")).toBeTruthy()
    expect(retryButtons).toHaveLength(2)
    expect((retryButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((retryButtons[1] as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(retryButtons[0])

    await waitFor(() => expect(retryMock).toHaveBeenCalledWith("failed-task", "coord"))
  })

  it("keeps historical candidate passes distinct from stale final evidence", async () => {
    const run = dualLaneRun("applied-task", "selected")
    run.comparisonReport.laneSummaries[0].checks = [{ id: "test", status: "passed", diagnostic: "ok" }]
    run.appliedAttemptId = "applied"
    run.finalVerification = { status: "stale", reason: "Stale evidence, recheck needed" }
    loadMock.mockResolvedValue(sampleData({ dualLane: [run] }))
    render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Dual-lane" })
    activateTab("Dual-lane")
    expect(await screen.findByText(/Historical comparison .* Current evidence unchecked/)).toBeTruthy()
    expect(screen.getByText(/openai candidate · test · passed/)).toBeTruthy()
    expect(screen.getByText(/Applied · Final verification stale/)).toBeTruthy()
    expect(screen.getByText("Stale evidence, recheck needed")).toBeTruthy()
  })

  it("enables selection only for selection_required dual-lane manifests", async () => {
    loadMock.mockResolvedValue(sampleData({
      dualLane: [
        dualLaneRun("select-task", "selection_required"),
        dualLaneRun("done-task", "selected"),
      ],
    }))

    render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Dual-lane" })
    activateTab("Dual-lane")

    const openaiButtons = await screen.findAllByRole("button", { name: "Select openai" })
    expect(openaiButtons).toHaveLength(2)
    expect((openaiButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((openaiButtons[1] as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(openaiButtons[0])

    await waitFor(() => expect(selectMock).toHaveBeenCalledWith("select-task", "dual-coord", "openai"))
  })

  it("applies only the explicitly selected lane after confirmation", async () => {
    loadMock.mockResolvedValue(sampleData({ dualLane: [dualLaneRun("selected-task", "selected")] }))
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)

    render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Dual-lane" })
    activateTab("Dual-lane")

    const applyButtons = await screen.findAllByRole("button", { name: "Apply" })
    expect(applyButtons).toHaveLength(2)
    expect((applyButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((applyButtons[1] as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(applyButtons[0])
    expect(applyMock).not.toHaveBeenCalled()
    fireEvent.click(applyButtons[0])
    await waitFor(() => expect(applyMock).toHaveBeenCalledWith("selected-task", "dual-coord", "openai"))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("/tmp/repo"))
  })

  it("saves and reapplies a Workers DataView filter", async () => {
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("Mock workers")
    loadMock.mockResolvedValue(sampleData())
    render(<OrchestrationPage />)

    await screen.findByRole("tab", { name: "Workers" })
    activateTab("Workers")
    const search = await screen.findByRole("searchbox", { name: "Search workers" })
    fireEvent.change(search, { target: { value: "mock" } })
    openSavedViews()
    fireEvent.click(await screen.findByText("Save current view…"))
    expect(prompt).toHaveBeenCalledWith("Name this view")

    fireEvent.change(search, { target: { value: "no-match" } })
    expect(await screen.findByText("No workers match this search.")).toBeTruthy()
    openSavedViews()
    fireEvent.click(await screen.findByText("Mock workers"))
    expect((search as HTMLInputElement).value).toBe("mock")
    prompt.mockRestore()
  })

  it("restores a shared Workers view and exposes its presence and assignment inspector", async () => {
    window.history.replaceState(
      {},
      "",
      "/orchestration?tab=Workers&workersSearch=openai&workersSort=provider&workersDirection=desc&workersColumns=capabilities&worker=worker-2",
    )
    loadMock.mockResolvedValue(sampleData({
      workers: [
        {
          id: "worker-2",
          provider: "openai",
          family: "openai",
          tier: "frontier",
          capabilities: ["repo_edit", "review"],
          tools: ["filesystem"],
          maxConcurrentTasks: 2,
          costClass: "medium",
          workspacePolicy: "isolated_worktree",
        },
      ],
      leases: [{
        leaseId: "lease-2",
        taskId: "task-2",
        coordinatorId: "coord-2",
        workerId: "worker-2",
        role: "implementer",
        state: "running",
        leaseExpiresAt: "2026-07-20T12:00:00.000Z",
      }],
      holds: [{
        holdId: "hold-2",
        managerName: "Release manager",
        state: "active",
        roles: [],
        workerIds: ["worker-2"],
        taskId: null,
        coordinatorId: null,
        reason: "Reserve review capacity",
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        expiresAt: "2026-07-20T13:00:00.000Z",
      }],
    }))

    render(<OrchestrationPage />)

    expect((await screen.findByRole("searchbox", { name: "Search workers" }) as HTMLInputElement).value).toBe("openai")
    const inspector = await screen.findByRole("complementary", { name: "Worker inspector" })
    expect(inspector.textContent).toContain("Working")
    expect(inspector.textContent).toContain("Coordinator assignments")
    expect(inspector.textContent).toContain("task-2")
    expect(inspector.textContent).toContain("coord-2 · implementer")
    expect(inspector.textContent).toContain("Reserve review capacity")

    fireEvent.click(screen.getByRole("button", { name: "Close worker inspector" }))
    expect(screen.queryByRole("complementary", { name: "Worker inspector" })).toBeNull()
    expect(new URLSearchParams(window.location.search).get("worker")).toBeNull()
  })

  it("has no axe-core structural/semantic violations (color-contrast excluded — jsdom has no real paint)", async () => {
    loadMock.mockResolvedValue(sampleData())

    const { container } = render(<OrchestrationPage />)
    await screen.findByRole("tab", { name: "Dual-lane" })
    activateTab("Workers")
    const workerRow = (await screen.findAllByRole("row")).find((row) => row.textContent?.includes("worker-1"))
    if (!workerRow) throw new Error("Expected Workers DataView row")
    fireEvent.keyDown(workerRow, { key: "Enter" })
    await screen.findByRole("complementary", { name: "Worker inspector" })

    const violations = await runAxe(container)
    expect(violations, formatViolations(violations)).toEqual([])
  })
})

function sampleData(overrides: Partial<OrchestrationDashboardData> = {}): OrchestrationDashboardData {
  return {
    status: {
      enabled: true,
      runtimeBound: true,
      degraded: false,
      queuePaused: false,
      pausedAt: null,
      pauseReason: null,
      disabledReason: null,
      degradedReason: null,
      counts: { workers: 1, runningLeases: 0, queueItems: 0, allocations: 0, continuations: 0, activeWork: false },
    },
    workers: [{
      id: "worker-1",
      provider: "mock",
      family: "local",
      tier: "frontier",
      capabilities: ["repo_edit"],
      tools: ["filesystem"],
      maxConcurrentTasks: 1,
      costClass: "low",
      workspacePolicy: "shared",
    }],
    leases: [],
    queue: [],
    taskPauses: [],
    holds: [],
    allocations: [],
    continuations: [],
    telemetry: {
      maxBytes: 1000,
      maxRecords: 100,
      summary: {
        totals: bucket(0),
        byProvider: {},
        byFamily: {},
        byRole: {},
        byWorker: {},
        skippedLines: 0,
      },
    },
    worktrees: [],
    dualLane: [],
    ...overrides,
  }
}

function bucket(count: number) {
  return {
    count,
    dispositions: {},
    totalCost: 0,
    avgCost: null,
    totalLatencyMs: 0,
    avgLatencyMs: null,
    totalTokens: 0,
    avgTokens: null,
    filesChanged: 0,
    testsAdded: 0,
    testsPassed: 0,
    reviewBlockers: 0,
    humanEdits: 0,
    regressions: 0,
    score: 0,
  }
}

function dualLaneRun(taskId: string, state: string) {
  return {
    taskId,
    coordinatorId: "dual-coord",
    state,
    createdAt: "2026-06-24T10:00:00.000Z",
    updatedAt: "2026-06-24T10:01:00.000Z",
    baseCwd: "/tmp/repo",
    selectedLane: state === "selected" ? "openai" : null,
    archivedLane: null,
    lanes: [
      lane("openai"),
      lane("anthropic"),
    ],
    comparisonReport: {
      taskId,
      generatedAt: "2026-06-24T10:02:00.000Z",
      laneSummaries: [
        { laneId: "openai", changedFiles: ["src/a.ts"], addedLines: 2, removedLines: 0, status: "completed", error: null },
        { laneId: "anthropic", changedFiles: ["src/b.ts"], addedLines: 1, removedLines: 1, status: "completed", error: null },
      ],
      commonFiles: [],
      uniqueFiles: { openai: ["src/a.ts"], anthropic: ["src/b.ts"] },
      majorDifferences: ["Different files changed"],
    },
  } as OrchestrationDashboardData["dualLane"][number]
}

function lane(id: "openai" | "anthropic") {
  return {
    id,
    role: `${id}Implementer`,
    family: id,
    workerId: `${id}-worker`,
    leaseId: `${id}-lease`,
    sessionId: `${id}-session`,
    sessionStatus: "completed",
    sessionError: null,
    worktreePath: `/tmp/${id}`,
    archive: null,
  }
}

function activateTab(name: string) {
  const tab = screen.getByRole("tab", { name })
  fireEvent.pointerDown(tab, { button: 0, ctrlKey: false, pointerType: "mouse" })
  fireEvent.mouseDown(tab, { button: 0, ctrlKey: false })
  fireEvent.pointerUp(tab, { button: 0, ctrlKey: false, pointerType: "mouse" })
  fireEvent.mouseUp(tab, { button: 0, ctrlKey: false })
  fireEvent.click(tab)
}

function openSavedViews() {
  const button = screen.getByRole("button", { name: "Saved views" })
  fireEvent.pointerDown(button, { button: 0, ctrlKey: false, pointerType: "mouse" })
  fireEvent.mouseDown(button, { button: 0, ctrlKey: false })
  fireEvent.pointerUp(button, { button: 0, ctrlKey: false, pointerType: "mouse" })
  fireEvent.mouseUp(button, { button: 0, ctrlKey: false })
  fireEvent.click(button)
}
