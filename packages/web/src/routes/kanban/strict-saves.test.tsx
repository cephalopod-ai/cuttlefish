import { StrictMode, type ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import KanbanPage from './page'

const save = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('@/lib/api', () => ({ api: {
  getOrg: async () => ({ employees: [], departments: ['engineering'] }),
  getDepartmentBoard: async () => ({ tickets: [], deletedTickets: [] }),
  updateDepartmentBoard: save,
} }))
vi.mock('@/context/breadcrumb-context', () => ({ useBreadcrumbs: () => {} }))
vi.mock('@/hooks/use-gateway', () => ({ useGateway: () => ({ subscribe: () => () => {} }) }))
vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: ReactNode }) => children,
  ToolbarActions: () => null,
}))
vi.mock('@/components/kanban/kanban-board', () => ({ KanbanBoard: () => <div>Ready</div> }))
vi.mock('@/components/kanban/create-ticket-modal', () => ({
  CreateTicketModal: ({ onSubmit }: { onSubmit: (value: object) => void }) =>
    <button onClick={() => onSubmit({ title: 'Once', description: '', priority: 'low', complexity: 'low', assigneeId: null })}>Submit ticket</button>,
}))

it('persists a single ticket per submit under StrictMode', async () => {
  render(<StrictMode><KanbanPage /></StrictMode>)
  await screen.findByText('Ready')
  fireEvent.click(screen.getByText('Submit ticket'))
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
  expect(save).toHaveBeenCalledWith('engineering', expect.objectContaining({
    tickets: [expect.objectContaining({ title: 'Once' })],
  }))
})
