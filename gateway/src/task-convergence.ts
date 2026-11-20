/**
 * Background convergence for task state.
 *
 * `TaskCoordinator.sync()` is the only path that mirrors a run journal into the
 * task store (state, mirrored events, run evidence, terminal closure). Until
 * this module existed, sync ran *only* while an external reader was asking:
 * workbuddy_get_task, workbuddy_wait_task, workbuddy_get_messages. The native
 * side of a desktop task could therefore finish minutes before the gateway's
 * record said "working" — A10 observed the whole journal (status, session,
 * result, native stop) land in the task stream at the exact second a wait call
 * arrived, ~10 minutes after the native result.
 *
 * The pump below calls the same sync seam on a timer, for the attempts that are
 * still in flight. It is deliberately narrow:
 *
 *  - it reads through the injected `sync` seam, so it cannot dispatch, select a
 *    model, cancel or retry anything (sync never does);
 *  - it visits only non-terminal task states, oldest first, with a bounded batch
 *    per tick, so a large history cannot turn one tick into unbounded I/O;
 *  - it never overlaps itself, and one failing task cannot stop the others;
 *  - it writes nothing when there is nothing new to read (sync returns the same
 *    record and the journal cursor does not move).
 */

export interface ConvergenceCandidate {
  taskId: string;
  state: string;
  updatedAt: string;
  attemptId?: string | null;
}

export interface ConvergenceOptions {
  /** Tick interval in milliseconds. `0` (or less) keeps the pump stopped. */
  intervalMs?: number;
  /** Maximum number of in-flight tasks visited per tick. */
  batchLimit?: number;
  /** Receives one entry per failed task; defaults to a JSON line on stderr. */
  onError?: (error: unknown) => void;
  /** Injectable clock/timer seams keep the unit test free of real waiting. */
  schedule?: (callback: () => void, ms: number) => { cancel: () => void };
}

export interface ConvergenceResult {
  scanned: number;
  converged: string[];
  skipped: number;
  failed: Array<{ taskId: string; message: string }>;
}

/** States whose attempt is still expected to produce new run-journal evidence. */
export const IN_FLIGHT_STATES = ["queued", "working"] as const;

/**
 * States that can still gain evidence but only when the journal moved after the
 * record. They are visited second, with whatever budget the in-flight tasks left,
 * so a growing pile of old review records cannot starve a live attempt.
 */
export const REVIEW_STATES = ["needs_review", "blocked"] as const;

/** Every state the pump may visit, in priority order. */
export const CONVERGENCE_STATES = [...IN_FLIGHT_STATES, ...REVIEW_STATES] as const;

const DEFAULT_INTERVAL_MS = 3_000;
const DEFAULT_BATCH_LIMIT = 8;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TaskConvergence {
  private handle?: { cancel: () => void };
  private running = false;
  private stopped = true;
  private readonly intervalMs: number;
  private readonly batchLimit: number;
  private readonly onError: (error: unknown) => void;
  private readonly schedule: (callback: () => void, ms: number) => { cancel: () => void };

  constructor(
    private readonly sync: (taskId: string) => Promise<unknown>,
    private readonly list: (options: { states: readonly string[]; limit: number }) => ConvergenceCandidate[],
    options: ConvergenceOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.batchLimit = Math.max(1, options.batchLimit ?? DEFAULT_BATCH_LIMIT);
    this.onError = options.onError ?? ((error) => {
      console.error(JSON.stringify({ event: "task_convergence_failed", message: message(error) }));
    });
    this.schedule = options.schedule ?? ((callback, ms) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
  }

  /**
   * One bounded pass. Never throws: a per-task failure is recorded and the
   * remaining tasks are still visited, because one unreadable attempt must not
   * freeze every other task's state.
   */
  async pumpOnce(): Promise<ConvergenceResult> {
    const result: ConvergenceResult = { scanned: 0, converged: [], skipped: 0, failed: [] };
    if (this.running) return result;
    this.running = true;
    try {
      const { visits, skipped } = this.candidates();
      result.scanned = visits.length;
      result.skipped = skipped;
      for (const candidate of visits) {
        try {
          await this.sync(candidate.taskId);
          result.converged.push(candidate.taskId);
        } catch (error) {
          result.failed.push({ taskId: candidate.taskId, message: message(error) });
          this.onError(error);
        }
      }
      return result;
    } finally {
      this.running = false;
    }
  }

  /** Start the timer. A non-positive interval leaves the pump stopped. */
  start(): boolean {
    if (this.intervalMs <= 0) return false;
    if (!this.stopped) return true;
    this.stopped = false;
    const tick = () => {
      if (this.stopped) return;
      void this.pumpOnce().finally(() => {
        if (!this.stopped) this.handle = this.schedule(tick, this.intervalMs);
      });
    };
    this.handle = this.schedule(tick, this.intervalMs);
    return true;
  }

  /** Stop the timer and wait for the pass in flight, so `close()` is ordered. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.handle?.cancel();
    this.handle = undefined;
    while (this.running) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }

  private candidates(): { visits: ConvergenceCandidate[]; skipped: number } {
    // Two phases so the budget follows the work that can actually change: live
    // attempts are read first, and review-side rows only fill what is left. A
    // single mixed query would let a week of finished-but-unreviewed records
    // occupy every slot forever and starve a running attempt — the same class of
    // starvation the A10 defect came from, just on the other side.
    const inFlightPage = this.list({ states: IN_FLIGHT_STATES, limit: this.batchLimit });
    const inFlight = this.rank(inFlightPage);
    let skipped = inFlightPage.length - inFlight.length;
    if (inFlight.length >= this.batchLimit) return { visits: inFlight.slice(0, this.batchLimit), skipped };
    const reviewPage = this.list({ states: REVIEW_STATES, limit: this.batchLimit - inFlight.length });
    const review = this.rank(reviewPage);
    skipped += reviewPage.length - review.length;
    return { visits: [...inFlight, ...review].slice(0, this.batchLimit), skipped };
  }

  private rank(page: ConvergenceCandidate[]): ConvergenceCandidate[] {
    // Oldest first: a task that stopped changing ten minutes ago is the one
    // whose record is wrong, so it must not be starved by newer arrivals. The
    // state filter and the order both happen in SQL (see
    // TaskStore.listConvergenceCandidates); a task without an attempt has no
    // journal to read and is skipped.
    return page
      .filter((task) => Boolean(task.attemptId))
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt) || left.taskId.localeCompare(right.taskId));
  }
}

/** Interval from the environment; `0` disables the pump explicitly. */
export function convergenceIntervalFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKBUDDY_CONVERGENCE_INTERVAL_MS;
  if (raw === undefined || raw === "") return DEFAULT_INTERVAL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_INTERVAL_MS;
}
