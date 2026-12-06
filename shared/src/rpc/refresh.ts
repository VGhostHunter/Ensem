export interface SingleFlightRefresh {
  /** Start a refresh pass or mark the in-flight pass dirty so one follow-up pass runs. */
  trigger(): Promise<void>;
  /** Abort the current snapshot and drop queued passes after unmount or disconnect. */
  cancel(): void;
  readonly running: boolean;
}

/**
 * Coalesces scope-invalidation signals into at most one in-flight fetch plus
 * one trailing pass when notifications arrive mid-flight. Prevents stale
 * out-of-order responses from overwriting fresher state without changing bare
 * `*.list` RPC return shapes.
 */
export function createSingleFlightRefresh(task: (signal: AbortSignal) => Promise<void>): SingleFlightRefresh {
  let inFlight: Promise<void> | undefined;
  let dirty = false;
  let controller = new AbortController();

  return {
    get running() {
      return inFlight !== undefined;
    },

    trigger(): Promise<void> {
      if (controller.signal.aborted) controller = new AbortController();
      dirty = true;
      if (inFlight) return inFlight;
      const pass = Promise.withResolvers<void>();
      inFlight = pass.promise;
      void (async () => {
        try {
          while (dirty) {
            dirty = false;
            const { signal } = controller;
            try {
              await task(signal);
            } catch (error) {
              if (!dirty && !signal.aborted) throw error;
            }
          }
        } finally {
          inFlight = undefined;
        }
      })().then(pass.resolve, pass.reject);
      return pass.promise;
    },

    cancel(): void {
      dirty = false;
      controller.abort();
    },
  };
}
