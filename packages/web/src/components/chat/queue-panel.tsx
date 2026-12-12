
import { useEffect, useState, useCallback, useRef } from 'react'
import { X, Pause, Play, Trash2 } from 'lucide-react'
import { api, type QueueItem } from '@/lib/api'

interface QueuePanelProps {
  sessionId: string | null
  events: Array<{ event: string; payload: unknown }>
  paused?: boolean
}

export function QueuePanel({ sessionId, events, paused: initialPaused = false }: QueuePanelProps) {
  const [items, setItems] = useState<QueueItem[]>([])
  const [paused, setPaused] = useState(initialPaused)
  const [error, setError] = useState<string | null>(null)

  const [readError, setReadError] = useState<string | null>(null)
  const [uncertain, setUncertain] = useState(0)
  const revision = useRef(0)
  const sessionKey = useRef('')
  const refresh = useCallback(async () => {
    if (!sessionId) return
    const request = ++revision.current
    try {
      const data = await api.getSessionQueueState(sessionId)
      if (request !== revision.current || data.sessionId !== sessionId) return
      setReadError(null)
      sessionKey.current = data.sessionKey
      setItems(data.items)
      setPaused(data.paused)
      setUncertain(data.uncertain)
    } catch (err) {
      if (request === revision.current) setReadError(err instanceof Error ? err.message : 'Queue state unavailable.')
    }
  }, [sessionId])

  useEffect(() => {
    void refresh()
    return () => { revision.current++ }
  }, [refresh])

  useEffect(() => {
    const latest = events.at(-1)
    const p = latest?.payload as { sessionId?: string; sessionKey?: string } | undefined
    if (latest?.event === 'queue:updated' && (p?.sessionId === sessionId ||
      (sessionKey.current && p?.sessionKey === sessionKey.current))) void refresh()
  }, [events, refresh, sessionId])

  const pendingItems = items.filter(i => i.status === 'pending')

  if (!sessionId || (!pendingItems.length && !paused && !uncertain && !error && !readError)) return null

  async function handleCancel(itemId: string) {
    if (!sessionId) return
    try {
      setError(null)
      await api.cancelQueueItem(sessionId, itemId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel queue item.')
    }
  }

  async function handleClear() {
    if (!sessionId) return
    try {
      setError(null)
      const result = await api.clearSessionQueue(sessionId)
      if (result.status !== 'cleared' && result.status !== 'empty') {
        setError(`Queue clear returned ${result.status}.`)
      }
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear queue.')
      await refresh()
    }
  }

  async function handlePauseResume() {
    if (!sessionId) return
    try {
      setError(null)
      if (paused || uncertain) {
        await api.resumeSessionQueue(sessionId)
      } else {
        await api.pauseSessionQueue(sessionId)
      }
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update queue.')
    }
  }

  return (
    <div className="border-t border-[var(--separator)] px-[var(--space-4)] py-[var(--space-2)] bg-[var(--fill-quaternary)] shrink-0">
      {uncertain > 0 && <p role="alert">{uncertain} interrupted dispatch(es) have unknown outcomes. An administrator must check their effects before resuming. They will not replay automatically.</p>}
      <div className="flex items-center justify-between mb-[var(--space-1)]">
        <span className="text-[length:var(--text-caption2)] font-semibold text-[var(--text-secondary)] uppercase tracking-[0.5px]">
          {pendingItems.length} queued {paused && '· Paused'}
        </span>
        <div className="flex gap-[var(--space-1)]">
          <button
            onClick={handlePauseResume}
            title={uncertain ? 'Confirm reconciliation and resume queue' : paused ? 'Resume queue' : 'Pause queue'}
            className="bg-transparent border-none cursor-pointer text-[var(--text-secondary)] p-0.5 flex items-center"
          >
            {paused || uncertain ? <Play size={13} /> : <Pause size={13} />}
          </button>
          <button
            onClick={handleClear}
            title="Clear all queued messages"
            className="bg-transparent border-none cursor-pointer text-[var(--text-secondary)] p-0.5 flex items-center"
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      <div className="flex flex-col gap-0.5">
        {readError && <button type="button" onClick={() => void refresh()}>{readError} · Retry</button>}
        {error && (
          <div className="rounded-[var(--radius-sm)] bg-[color-mix(in_srgb,var(--system-red)_10%,transparent)] px-[var(--space-2)] py-[3px] text-[length:var(--text-caption2)] text-[var(--system-red)]">
            {error}
          </div>
        )}
        {pendingItems.map((item) => (
          <div key={item.id} className="flex items-center gap-[var(--space-2)] px-[var(--space-2)] py-[3px] rounded-[var(--radius-sm)] bg-[var(--fill-tertiary)]">
            <span className="text-[length:var(--text-caption2)] text-[var(--text-tertiary)] min-w-4">
              {item.position}.
            </span>
            <span className="flex-1 text-[length:var(--text-caption1)] text-[var(--text-secondary)] overflow-hidden text-ellipsis whitespace-nowrap">
              {item.prompt.length > 60 ? item.prompt.slice(0, 57) + '...' : item.prompt}
            </span>
            <button
              onClick={() => handleCancel(item.id)}
              title="Cancel this message"
              className="bg-transparent border-none cursor-pointer text-[var(--text-tertiary)] p-px flex items-center shrink-0"
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
