import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueuePanel } from '../queue-panel'

const load = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', () => ({ api: { getSessionQueueState: load } }))
afterEach(() => { cleanup(); load.mockReset() })

it('keeps reconciliation visible on an empty queue and ignores unrelated updates', async () => {
  load.mockResolvedValue({ items: [], paused: false, uncertain: 1, sessionId: 'x', sessionKey: 'key' })
  const view = render(<QueuePanel sessionId="x" events={[]} />)
  expect((await screen.findByRole('alert')).textContent).toContain('unknown outcomes')
  view.rerender(<QueuePanel sessionId="x" events={[{ event: 'queue:updated', payload: { sessionId: 'other', paused: true } }]} />)
  expect(load).toHaveBeenCalledTimes(1)
  expect(screen.getByTitle('Confirm reconciliation and resume queue')).toBeTruthy()
})

it('recovers from an initial read failure and retires the error when refresh succeeds', async () => {
  load.mockRejectedValueOnce(new Error('read unavailable')).mockResolvedValueOnce({ items: [], paused: true, uncertain: 0, sessionId: 'x', sessionKey: 'key' })
  const view = render(<QueuePanel sessionId="x" events={[]} />)
  await screen.findByText(/read unavailable/)
  view.rerender(<QueuePanel sessionId="x" events={[{ event: 'queue:updated', payload: { sessionId: 'x' } }]} />)
  await screen.findByTitle('Resume queue')
  expect(screen.queryByText(/read unavailable/)).toBeNull()
})
