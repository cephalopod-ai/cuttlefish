import type { Semaphore } from "../shared/async-lock.js";
import type { CuttlefishConfig } from "../shared/types.js";

// SessionQueue serializes a session's turns. Only the queue head can be
// waiting for global capacity, including a retry after a usage reset.
const waiting = new Set<string>();

export function waitingForRunPermit(sessionId: string): boolean {
  return waiting.has(sessionId);
}

/** One queue head owns this permit across provider switches and retry sleeps. */
export class RunPermit {
  private releaseSlot?: () => void;

  constructor(
    private readonly sessionId: string,
    private readonly semaphore: Semaphore,
    private readonly getConfig: () => CuttlefishConfig,
  ) {}

  async acquire(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    waiting.add(this.sessionId);
    try {
      this.releaseSlot = await this.semaphore.acquire(this.getConfig().sessions?.maxConcurrentRuns, { timeoutMs, signal });
    } finally {
      waiting.delete(this.sessionId);
    }
  }

  release(): void {
    this.releaseSlot?.();
    this.releaseSlot = undefined;
  }
}
