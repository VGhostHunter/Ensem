import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { ChatMessage, InboxItem } from '@ensem/shared';
import type { ChatSendTargetInput, ExecutionSummary, ResumeProjectInput, SendChatTargetResult, SubmitRequestInput } from '../app/index.ts';
import { connectOrStart, DaemonStopped, Disconnected } from '../daemon/client.ts';
import type { DaemonConnection, RpcClient } from '../daemon/client.ts';
import { ChatMessageSchema } from '../daemon/results.ts';
import type { RunState } from '../daemon/results.ts';
import type { CliApplication } from './cli.ts';

export class InterruptedRun extends Error {}

export function terminalResult(state: RunState): ExecutionSummary {
  if (state.state === 'finished') return state.result;
  if (state.state === 'failed') throw new Error(state.message);
  if (state.state === 'interrupted') {
    throw new InterruptedRun('Run ' + state.runId + ' was interrupted. Use "ensem resume" to continue.');
  }
  throw new Error('Run is still in progress: ' + state.runId);
}

export function createRemoteCli(initial: DaemonConnection, dataDir: string) {
  let rpc = initial;
  const inbox = new Set<(item: InboxItem) => void>();
  let activeProgress: { projectId: string; show: (message: string) => void } | undefined;
  let activeChatStream:
    | { threadId: string; minSeq?: number; onMessage: (msg: ChatMessage) => void }
    | undefined;
  const subscribe = (client: RpcClient) => client.onNotification((method, p) => {
    if (method === 'project.progress' && activeProgress && p.projectId === activeProgress.projectId) {
      activeProgress.show(String(p.message));
    }
    if (method === 'message.added' && activeChatStream && p.threadId === activeChatStream.threadId) {
      const parsed = ChatMessageSchema.safeParse(p.message);
      if (
        parsed.success &&
        parsed.data.sender !== 'user' &&
        (activeChatStream.minSeq === undefined || parsed.data.seq > activeChatStream.minSeq)
      ) {
        activeChatStream.onMessage(parsed.data);
      }
    }
    if (method === 'inbox.changed' && p.status === 'pending' && inbox.size) {
      void client.call('inbox.get', { itemId: p.id }).then(item => {
        if (item) for (const listener of inbox) listener(item);
      }).catch(() => { /* The item is also available in the persistent inbox. */ });
    }
  });
  let unsubscribe = subscribe(rpc);

  async function execute(method: 'project.submitRequest' | 'project.resume', input: SubmitRequestInput | (ResumeProjectInput & { requestId?: string })) {
    const { onProgress, ...params } = input;
    const id = params.requestId ?? randomUUID();
    const projectId = input.projectId;
    if (!projectId) throw new Error('Missing project for daemon execution');
    if (onProgress) {
      activeProgress = { projectId, show: onProgress };
      onProgress('[run] id=' + id);
    }
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const receipt = await rpc.call(method, { ...params, requestId: id });
          if (!receipt.accepted) return receipt.result;
          return terminalResult(await rpc.waitForRun(receipt.runId));
        } catch (error) {
          if (!(error instanceof Disconnected) || attempt >= 1) throw error;
          unsubscribe();
          rpc.close();
          rpc = await connectOrStart(dataDir, rpc.instanceId);
          unsubscribe = subscribe(rpc);
        }
      }
    } catch (error) {
      if (error instanceof DaemonStopped) throw new DaemonStopped(id);
      throw error;
    } finally { activeProgress = undefined; }
  }

  async function executeChatSend(
    input: ChatSendTargetInput & { onMessage?: (msg: ChatMessage) => void },
  ): Promise<SendChatTargetResult> {
    const reqId = input.requestId ?? randomUUID();
    const seenIds = new Set<string>();
    const emitOnce = input.onMessage
      ? (msg: ChatMessage) => {
          if (!seenIds.has(msg.id)) {
            seenIds.add(msg.id);
            input.onMessage!(msg);
          }
        }
      : undefined;
    const preReceiptBuffer: ChatMessage[] = [];
    if (emitOnce && input.threadId) {
      activeChatStream = {
        threadId: input.threadId,
        onMessage: (msg) => {
          preReceiptBuffer.push(msg);
        },
      };
    }
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const receipt = await rpc.call('chats.send', {
            ...(input.threadId ? { threadId: input.threadId } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            requestId: reqId,
            text: input.text,
          });
          if (receipt.status !== 'accepted' && receipt.status !== 'deduplicated') {
            return receipt;
          }
          if (emitOnce) {
            const minSeq = receipt.userMessage.seq;
            for (const buffered of preReceiptBuffer) {
              if (buffered.seq > minSeq) {
                emitOnce(buffered);
              }
            }
            preReceiptBuffer.length = 0;
            activeChatStream = {
              threadId: receipt.thread.id,
              minSeq,
              onMessage: emitOnce,
            };
          }
          const outcome = await rpc.call('chats.waitTurn', {
            threadId: receipt.thread.id,
            turnId: receipt.turn.id,
          });
          if (!outcome) {
            throw new Error(`Chat turn disappeared: ${receipt.turn.id}`);
          }
          if (emitOnce) {
            const startSeq = receipt.userMessage.seq;
            const nextUserSeq =
              outcome.messages.find((m) => m.seq > startSeq && m.sender === 'user')?.seq ??
              Number.POSITIVE_INFINITY;
            for (const m of outcome.messages) {
              if (m.seq > startSeq && m.seq < nextUserSeq && m.sender !== 'user') {
                emitOnce(m);
              }
            }
          }
          return outcome;
        } catch (error) {
          if (!(error instanceof Disconnected) || attempt >= 1) throw error;
          preReceiptBuffer.length = 0;
          if (emitOnce && input.threadId) {
            activeChatStream = {
              threadId: input.threadId,
              onMessage: (msg) => {
                preReceiptBuffer.push(msg);
              },
            };
          } else {
            activeChatStream = undefined;
          }
          unsubscribe();
          rpc.close();
          rpc = await connectOrStart(dataDir, rpc.instanceId);
          unsubscribe = subscribe(rpc);
        }
      }
    } finally {
      activeChatStream = undefined;
    }
  }

  const app: CliApplication = {
    chats: {
      create: p => rpc.call('chats.create', p ?? {}),
      list: p => rpc.call('chats.list', p ?? {}),
      get: async (threadId, opts) =>
        (await rpc.call('chats.get', {
          threadId,
          ...(opts?.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
        })) ?? undefined,
      updateMembers: (threadId, input) => rpc.call('chats.updateMembers', { threadId, ...input }),
      send: input => executeChatSend(input),
      stop: (threadId, turnId) => rpc.call('chats.stop', { threadId, turnId }),
      archive: threadId => rpc.call('chats.archive', { threadId }),
      incubateToProject: input =>
        rpc.call('chats.incubateToProject', {
          ...input,
          ...(input.targetDir !== undefined ? { targetDir: resolve(input.targetDir) } : {}),
        }),
      cancelIncubation: threadId => rpc.call('chats.cancelIncubation', { threadId }),
    },
    listProjects: () => rpc.call('projects.list'),
    addProject: p => rpc.call('projects.add', { ...p, dir: resolve(p.dir) }),
    useProject: nameOrId => rpc.call('projects.activate', { nameOrId }),
    pauseProject: projectId => rpc.call('project.pause', { projectId }),
    getTargetProject: async projectId => (await rpc.call('projects.get', { projectId })) ?? undefined,
    listModels: p => rpc.call('models.status', p),
    discoverModels: p => rpc.call('models.discover', p ?? {}),
    saveProfiles: profiles => rpc.call('models.saveProfiles', { profiles }),
    listInbox: p => rpc.call('inbox.list', p),
    recoverInbox: p => rpc.call('inbox.recover', p),
    answerInbox: p => rpc.call('inbox.answer', p),
    onInboxChange: listener => {
      inbox.add(listener);
      return () => { inbox.delete(listener); };
    },
    getReports: p => rpc.call('reports.get', p),
    prepareDelivery: async p => {
      const project = await app.getTargetProject(p?.projectId);
      if (!project) return { status: 'no_project' };
      return rpc.call('project.prepareDelivery', { ...p, projectId: project.id });
    },
    requestDeliveryApproval: async p => {
      const project = await app.getTargetProject(p?.projectId);
      if (!project) return { status: 'no_project' };
      return rpc.call('project.requestDeliveryApproval', { ...p, projectId: project.id });
    },
    deliver: p => rpc.call('project.deliver', p),
    submitRequest: p => execute('project.submitRequest', p),
    resumeProject: p => execute('project.resume', p),
  };
  return { app, close() { unsubscribe(); rpc.close(); } };
}
