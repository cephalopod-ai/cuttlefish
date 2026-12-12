import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { CollaborationPane } from "../collaboration-pane"

const getPage = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api", () => ({ api: {
  getManagementFeed: getPage, getManagementRecipients: async () => ({ recipients: [] }),
} }))
vi.mock("@/hooks/use-employees", () => ({ useOrg: () => ({}) }))
vi.mock("../collaboration-composer", () => ({ CollaborationComposer: () => null }))
vi.mock("../project-assessment", () => ({ ProjectAssessment: () => null }))
vi.mock("../session-inspector", () => ({ SessionInspector: () => null }))
vi.mock("../project-delete-dialog", () => ({ ProjectDeleteDialog: () => null }))

afterEach(() => { cleanup(); getPage.mockReset() })

const page = (ids: number[], nextCursor: string | null) => ({
  items: ids.map(id => ({
    id: String(id), timestamp: id, lane: "management", kind: "message", content: "entry " + id,
    author: { kind: "agent", displayName: "Manager" }, recipients: [], deliveryReceipts: [],
  })),
  nextCursor,
})

it("retains loaded page boundaries across refresh, and discards them on a project change", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  getPage.mockResolvedValueOnce(page([2, 3], "before-2")).mockResolvedValueOnce(page([1], null))
    .mockResolvedValueOnce(page([3, 4], "before-3")).mockResolvedValueOnce(page([7, 8], "before-7"))
    .mockResolvedValueOnce(page([5], null))
  const view = (project: string) => (
    <QueryClientProvider client={client}>
      <CollaborationPane lane="management" projectRootSessionId={project} sessionFilterId={null}
        inspectorOpen={false} connectionSeq={0} onInspectSession={vi.fn()} onCloseInspector={vi.fn()}
        onInvalidProject={vi.fn()} onInvalidSessionFilter={vi.fn()} onOpenUnderlyingSession={vi.fn()} onProjectDeleted={vi.fn()} />
    </QueryClientProvider>
  )
  const { rerender } = render(view("alpha"))
  fireEvent.click(await screen.findByText("Load older activity"))
  await screen.findByText("entry 1")
  fireEvent.click(screen.getByLabelText("Refresh collaboration feed"))
  await screen.findByText("entry 4")
  expect(screen.getByText("entry 2")).toBeTruthy()
  expect(screen.getAllByText("entry 3")).toHaveLength(1)
  expect(screen.queryByText("Load older activity")).toBeNull()
  fireEvent.click(screen.getByLabelText("Refresh collaboration feed"))
  await screen.findByText("entry 8")
  await screen.findByText("Load older activity")
  expect(screen.queryByText("entry 1")).toBeNull()
  rerender(view("beta"))
  await screen.findByText("entry 5")
  expect(screen.queryByText("entry 8")).toBeNull()
  expect(screen.queryByText("entry 2")).toBeNull()
})
