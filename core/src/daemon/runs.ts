import { createHash } from 'node:crypto';
import { redactSecrets } from '@ensem/shared';
import type { WorkbenchEvent } from '@ensem/shared';
import { summarizeExecution } from '../app/index.ts';
import type { DispatchRequestResult, DispatchResumeResult, ExecutionResult } from '../app/index.ts';
import type { ProjectAdmissionEvent, Store } from '../store/repos.ts';

import type { RunReceipt, RunState } from './results.ts';
export type { RunReceipt, RunState } from './results.ts';

type Dispatch = DispatchRequestResult | DispatchResumeResult;
type DispatchRun = (admissionEvent: ProjectAdmissionEvent) => Promise<Dispatch> | Dispatch;
type Admission = { fingerprint: string; projectId: string; receipt: Promise<RunReceipt> };

function readTerminalState(runId: string, event: WorkbenchEvent): RunState {
  const state = event.payload as RunState;
  // Event payloads are redacted for storage. Correlation uses the original keys.
  return { ...state, runId, projectId: event.projectId ?? state.projectId };
}

export class Runs {
  readonly #store: Store;
  readonly #notify: (state: RunState) => void;
  readonly #recordError: (error: unknown) => void;
  readonly #live = new Map<string, Admission>();
  readonly #finishing = new Set<Promise<void>>();

  constructor(store: Store, notify: (state: RunState) => void, recordError: (error: unknown) => void) {
    this.#store = store;
    this.#notify = notify;
    this.#recordError = recordError;
  }

  start(id: string, projectId: string, intent: readonly unknown[], dispatch: DispatchRun): Promise<RunReceipt> {
    const fingerprint = createHash('sha256').update(JSON.stringify([projectId, ...intent])).digest('hex');
    const live = this.#live.get(id);
    const saved = this.#store.getEvent('rpc.start:' + id);
    const priorKey = live?.fingerprint ?? saved?.payload;
    if (priorKey !== undefined && priorKey !== fingerprint) throw new Error('Request ID conflict: ' + id);
    if (live) return live.receipt;
    if (saved) return Promise.resolve({ accepted: true, runId: id, projectId });

    // Reserve in memory before the first probe. The accepting business transaction
    // writes this event before any background execution starts.
    const pending = Promise.withResolvers<RunReceipt>();
    this.#live.set(id, { fingerprint, projectId, receipt: pending.promise });
    const event = { id: 'rpc.start:' + id, type: 'rpc.started', payload: fingerprint };
    void this.#dispatch(id, projectId, dispatch, event).then(pending.resolve, error => {
      this.#live.delete(id);
      pending.reject(error);
    });
    return pending.promise;
  }

  async #dispatch(id: string, projectId: string, dispatch: DispatchRun, event: ProjectAdmissionEvent): Promise<RunReceipt> {
    const answer = await dispatch(event);
    if (!answer.accepted) {
      this.#live.delete(id);
      return { accepted: false, result: summarizeExecution(answer.result) };
    }
    const finishing = this.#finish(id, projectId, answer.completion);
    this.#finishing.add(finishing);
    void finishing.then(() => this.#finishing.delete(finishing), error => {
      this.#finishing.delete(finishing);
      this.#recordError(error);
    });
    return { accepted: true, runId: id, projectId };
  }

  async #finish(runId: string, projectId: string, completion: Promise<ExecutionResult>): Promise<void> {
    let durable: RunState = { state: 'interrupted', runId, projectId };
    try {
      const terminal = await completion.then(
        (result): RunState => ({ state: 'finished', runId, projectId, result: summarizeExecution(result) }),
        (error): RunState => ({ state: 'failed', runId, projectId, message: redactSecrets(String(error)) }),
      );
      const saved = this.#store.insertEvent({ id: 'rpc.end:' + runId, projectId, type: 'rpc.ended', payload: terminal });
      durable = readTerminalState(runId, saved);
    } finally {
      this.#live.delete(runId);
      this.#notify(durable);
    }
  }

  get(id: string): RunState | null {
    const end = this.#store.getEvent('rpc.end:' + id);
    if (end) return readTerminalState(id, end);
    const live = this.#live.get(id);
    if (live) return { state: 'running', runId: id, projectId: live.projectId };
    const prior = this.#store.getEvent('rpc.start:' + id);
    return prior?.projectId ? { state: 'interrupted', runId: id, projectId: prior.projectId } : null;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.#finishing]);
  }

  hasActive(): boolean {
    return this.#live.size > 0 || this.#finishing.size > 0;
  }
}
