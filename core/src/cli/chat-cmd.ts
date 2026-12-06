import type {
  ArchiveChatThreadResult,
  CancelIncubationResult,
  ChatMessage,
  ChatSendTargetInput,
  ChatThread,
  ChatThreadDetail,
  CreateChatThreadInput,
  CreateChatThreadResult,
  IncubateThreadInput,
  IncubateToProjectResult,
  SendChatTargetResult,
  StopChatTurnResult,
  UpdateChatThreadInput,
  UpdateChatThreadResult,
} from '../app/index.ts';

export interface CliChatApi {
  create(input?: CreateChatThreadInput): CreateChatThreadResult | Promise<CreateChatThreadResult>;
  list(opts?: { includeArchived?: boolean }): ChatThread[] | Promise<ChatThread[]>;
  get(
    threadId: string,
    opts?: { afterSeq?: number },
  ): (ChatThreadDetail | undefined) | Promise<ChatThreadDetail | undefined>;
  updateMembers(
    threadId: string,
    input: UpdateChatThreadInput,
  ): UpdateChatThreadResult | Promise<UpdateChatThreadResult>;
  send(
    input: ChatSendTargetInput & { onMessage?: (msg: ChatMessage) => void },
  ): Promise<SendChatTargetResult>;
  stop(threadId: string, turnId: string): StopChatTurnResult | Promise<StopChatTurnResult>;
  archive(threadId: string): ArchiveChatThreadResult | Promise<ArchiveChatThreadResult>;
  incubateToProject?(input: IncubateThreadInput): Promise<IncubateToProjectResult>;
  cancelIncubation?(threadId: string): CancelIncubationResult | Promise<CancelIncubationResult>;
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function positionalArgs(
  args: string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[],
): string[] {
  const valSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  const pos: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (valSet.has(tok)) {
      i += 1;
      continue;
    }
    if (boolSet.has(tok)) continue;
    pos.push(tok);
  }
  return pos;
}

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function parsePositiveIntBudget(
  args: string[],
  errOut: (line: string) => void,
): { ok: true; budget?: number } | { ok: false } {
  if (!args.includes('--budget')) return { ok: true };
  const raw = flagValue(args, '--budget');
  if (!raw || raw.startsWith('--')) {
    errOut('Error: --budget must be a positive integer.');
    return { ok: false };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    errOut('Error: --budget must be a positive integer.');
    return { ok: false };
  }
  return { ok: true, budget: num };
}

function isolationLabel(thread: ChatThread): string {
  return thread.strictNoToolsOnly === false ? 'read-only-tools' : 'strict-no-tools';
}

export async function runChatCliCommand(
  rest: string[],
  chats: CliChatApi,
  out: (line: string) => void,
  errOut: (line: string) => void,
): Promise<number> {
  const [sub, ...subArgs] = rest;

  if (!sub || sub === 'list') {
    const includeArchived = subArgs.includes('--all');
    const threads = await chats.list({ includeArchived });
    if (threads.length === 0) {
      out('No group chats found. Run: ensem chat create [--title "<title>"]');
      return 0;
    }
    for (const t of threads) {
      out(
        `- ${t.title} (${t.id}) [${t.status}] [${isolationLabel(t)}] members=${t.participants.join(',')} main=${t.mainModel} budget=${t.callBudget}`,
      );
    }
    return 0;
  }

  if (sub === 'create') {
    const title = flagValue(subArgs, '--title');
    const models = parseCsvList(flagValue(subArgs, '--models'));
    const mainModel = flagValue(subArgs, '--main');
    const parsedBudget = parsePositiveIntBudget(subArgs, errOut);
    if (!parsedBudget.ok) return 1;
    const projectId = flagValue(subArgs, '--project');
    const allowReadTools = subArgs.includes('--allow-read-tools');

    const res = await chats.create({
      ...(title !== undefined ? { title } : {}),
      ...(models !== undefined ? { participants: models } : {}),
      ...(mainModel !== undefined ? { mainModel } : {}),
      ...(parsedBudget.budget !== undefined ? { callBudget: parsedBudget.budget } : {}),
      ...(allowReadTools ? { strictNoToolsOnly: false } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    });
    if (!res.ok) {
      errOut(res.message);
      return 1;
    }
    const t = res.thread;
    out(
      `Created group chat "${t.title}" (${t.id}) [${isolationLabel(t)}, members=${t.participants.join(',')}, main=${t.mainModel}, budget=${t.callBudget}]`,
    );
    return 0;
  }

  if (sub === 'show') {
    const threadId = subArgs[0];
    if (!threadId) {
      errOut('Usage: ensem chat show <threadId>');
      return 1;
    }
    const detail = await chats.get(threadId);
    if (!detail) {
      errOut(`Chat thread not found: ${threadId}`);
      return 1;
    }
    const { thread: t, messages, activeTurn } = detail;
    out(
      `Chat "${t.title}" (${t.id}) [${t.status}] [${isolationLabel(t)}] main=${t.mainModel} members=${t.participants.join(',')} budget=${t.callBudget}`,
    );
    if (activeTurn) {
      out(
        `Active turn: ${activeTurn.id} (${activeTurn.nextIndex}/${activeTurn.queue.length}: ${activeTurn.queue.join(' -> ')})`,
      );
    }
    for (const m of messages) {
      const tag = m.roleTag ? ` (${m.roleTag})` : '';
      out(`[#${m.seq}] ${m.sender}${tag}: ${m.text}`);
    }
    return 0;
  }

  if (sub === 'send') {
    const requestId = flagValue(subArgs, '--request-id');
    const projectId = flagValue(subArgs, '--project');
    if (subArgs.includes('--request-id') && !requestId?.trim()) {
      errOut('Missing --request-id value');
      return 1;
    }
    const pos = positionalArgs(subArgs, ['--request-id', '--project'], []);
    const threadId = projectId ? undefined : pos[0];
    const messageText = (projectId ? pos : pos.slice(1)).join(' ').trim();
    if ((!threadId && !projectId) || !messageText) {
      errOut('Usage: ensem chat send <threadId> [--request-id <id>] "<message>"');
      return 1;
    }

    const streamedIds = new Set<string>();
    const res = await chats.send({
      ...(threadId !== undefined ? { threadId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      text: messageText,
      onMessage: (msg) => {
        streamedIds.add(msg.id);
        const tag = msg.roleTag ? ` (${msg.roleTag})` : '';
        out(`[#${msg.seq}] ${msg.sender}${tag}: ${msg.text}`);
      },
    });

    switch (res.status) {
      case 'not_found':
        errOut(`Chat thread not found: ${threadId ?? ''}`);
        return 1;
      case 'project_not_found':
      case 'strict_channel_violation':
      case 'invalid_models':
      case 'invalid_budget':
        errOut(res.message);
        return 1;
      case 'archived':
        errOut(`Chat thread is archived: ${threadId ?? ''}`);
        return 1;
      case 'empty_message':
        errOut('Chat message cannot be empty.');
        return 1;
      case 'invalid_request_id':
        errOut('Invalid --request-id value.');
        return 1;
      case 'request_id_conflict':
        errOut(`Request ID conflict on chat turn: ${requestId ?? ''}`);
        return 1;
      case 'invalid_queue':
        errOut(`Invalid turn participant queue (${res.reason}).`);
        return 1;
      case 'busy':
        out(`Chat thread is busy running turn ${res.activeTurnId}.`);
        return 2;
      case 'completed':
      case 'stopped':
      case 'budget_exhausted':
      case 'running':
      case 'failed': {
        const userMsg = res.messages.find((m) => m.id === res.turn.userMessageId);
        const startSeq = userMsg?.seq ?? 0;
        const nextUserSeq =
          res.messages.find((m) => m.seq > startSeq && m.sender === 'user')?.seq ??
          Number.POSITIVE_INFINITY;
        for (const msg of res.messages) {
          if (
            msg.seq > startSeq &&
            msg.seq < nextUserSeq &&
            msg.sender !== 'user' &&
            !streamedIds.has(msg.id)
          ) {
            const tag = msg.roleTag ? ` (${msg.roleTag})` : '';
            out(`[#${msg.seq}] ${msg.sender}${tag}: ${msg.text}`);
          }
        }
        if (res.status === 'budget_exhausted') {
          out(
            `Chat thread "${res.thread.title}" paused on call budget (${res.thread.callBudget}). Run "ensem inbox --thread ${res.thread.id}" to review.`,
          );
          return 2;
        }
        if (res.status === 'stopped') {
          out(`Chat turn ${res.turn.id} stopped.`);
          return 2;
        }
        if (res.status === 'failed') {
          errOut(`Chat turn failed: ${res.error}`);
          return 1;
        }
        return 0;
      }
    }
  }

  if (sub === 'stop') {
    const [threadId, turnId] = subArgs;
    if (!threadId || !turnId) {
      errOut('Usage: ensem chat stop <threadId> <turnId>');
      return 1;
    }
    const res = await chats.stop(threadId, turnId);
    if (!res.stopped) {
      out(`Turn ${turnId} is already ${res.turn?.status ?? 'inactive'}.`);
      return 0;
    }
    out(`Stopped chat turn ${turnId}.`);
    return 0;
  }

  if (sub === 'members') {
    const title = flagValue(subArgs, '--title');
    const models = parseCsvList(flagValue(subArgs, '--models'));
    const mainModel = flagValue(subArgs, '--main');
    const parsedBudget = parsePositiveIntBudget(subArgs, errOut);
    if (!parsedBudget.ok) return 1;
    const resetSessions = parseCsvList(flagValue(subArgs, '--reset-sessions'));
    const enableStrict = subArgs.includes('--strict-no-tools');
    const allowReadTools = subArgs.includes('--allow-read-tools');
    if (enableStrict && allowReadTools) {
      errOut('Specify at most one of --strict-no-tools or --allow-read-tools');
      return 1;
    }
    const pos = positionalArgs(
      subArgs,
      ['--title', '--models', '--main', '--budget', '--reset-sessions'],
      ['--strict-no-tools', '--allow-read-tools'],
    );
    const threadId = pos[0];
    if (!threadId) {
      errOut(
        'Usage: ensem chat members <threadId> [--models a,b] [--main <m>] [--budget <n>] [--strict-no-tools|--allow-read-tools] [--reset-sessions a,b]',
      );
      return 1;
    }
    const updated = await chats.updateMembers(threadId, {
      ...(title !== undefined ? { title } : {}),
      ...(models !== undefined ? { participants: models } : {}),
      ...(mainModel !== undefined ? { mainModel } : {}),
      ...(parsedBudget.budget !== undefined ? { callBudget: parsedBudget.budget } : {}),
      ...(enableStrict ? { strictNoToolsOnly: true } : {}),
      ...(allowReadTools ? { strictNoToolsOnly: false } : {}),
      ...(resetSessions !== undefined ? { resetSessions } : {}),
    });
    if (!updated.ok) {
      errOut(updated.message);
      return 1;
    }
    const t = updated.thread;
    out(
      `Updated chat "${t.title}" (${t.id}) [${isolationLabel(t)}, members=${t.participants.join(',')}, main=${t.mainModel}, budget=${t.callBudget}]`,
    );
    return 0;
  }

  if (sub === 'archive') {
    const threadId = subArgs[0];
    if (!threadId) {
      errOut('Usage: ensem chat archive <threadId>');
      return 1;
    }
    const res = await chats.archive(threadId);
    if (!res.ok) {
      errOut(res.message);
      return 1;
    }
    out(`Archived chat "${res.thread.title}" (${res.thread.id}).`);
    return 0;
  }

  if (sub === 'incubate') {
    const isCancel = subArgs.includes('--cancel');
    if (isCancel) {
      if (!chats.cancelIncubation) {
        errOut('Incubation cancellation is not available in this CLI session.');
        return 1;
      }
      const pos = positionalArgs(subArgs, [], ['--cancel']);
      const threadId = pos[0];
      if (!threadId) {
        errOut('Usage: ensem chat incubate --cancel <threadId>');
        return 1;
      }
      const cancelled = await chats.cancelIncubation(threadId);
      if (!cancelled.ok) {
        errOut(cancelled.message);
        return 1;
      }
      out(`Cancelled incubation (${cancelled.incubation.id}) for chat thread ${threadId}.`);
      return 0;
    }
    if (!chats.incubateToProject) {
      errOut('Incubation is not available in this CLI session.');
      return 1;
    }
    const projectName = flagValue(subArgs, '--name');
    const targetDir = flagValue(subArgs, '--dir');
    const setupCommand = flagValue(subArgs, '--setup');
    const checkCommand = flagValue(subArgs, '--check');
    const requestId = flagValue(subArgs, '--request-id');
    const parsedBudget = parsePositiveIntBudget(subArgs, errOut);
    if (!parsedBudget.ok) return 1;
    const allowInit = subArgs.includes('--allow-init');
    const strictCritic = subArgs.includes('--strict-critic');
    const noRun = subArgs.includes('--no-run');
    const pos = positionalArgs(
      subArgs,
      ['--name', '--dir', '--setup', '--check', '--budget', '--request-id'],
      ['--allow-init', '--strict-critic', '--no-run'],
    );
    const threadId = pos[0];
    if (!threadId) {
      errOut(
        'Usage: ensem chat incubate <threadId> [--name <name>] [--dir <path>] [--allow-init] [--strict-critic] [--no-run] [--cancel]',
      );
      return 1;
    }
    const res = await chats.incubateToProject({
      threadId,
      ...(projectName !== undefined ? { projectName } : {}),
      ...(targetDir !== undefined ? { targetDir } : {}),
      ...(setupCommand !== undefined ? { setupCommand } : {}),
      ...(checkCommand !== undefined ? { checkCommand } : {}),
      ...(parsedBudget.budget !== undefined ? { callBudget: parsedBudget.budget } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(allowInit ? { allowInit: true } : {}),
      ...(strictCritic ? { strictCritic: true } : {}),
      ...(noRun ? { autoRun: false } : {}),
    });
    if (res.status === 'awaiting_design_approval') {
      if (res.installHint) {
        out(`Note: using built-in incubation protocol (optional: ${res.installHint})`);
      }
      out(
        `Design v${res.incubation.designVersion} ready for approval (inbox=${res.inboxItem.id}). Run: ensem inbox --thread ${threadId} --answer ${res.inboxItem.id} approve --auto-resume (or re-run "ensem chat incubate ${threadId}" after answering).`,
      );
      return 2;
    }
    if (res.status === 'completed') {
      if (res.installHint) {
        out(`Note: using built-in incubation protocol (optional: ${res.installHint})`);
      }
      out(
        `Incubated project "${res.project.name}" (${res.project.id}) with ${res.requirements.length} requirement(s); committed ${res.designPath} & ${res.planPath} at ${res.commitSha.slice(0, 8)}.`,
      );
      return 0;
    }
    if (res.status === 'needs_consent') {
      errOut(`${res.message} Re-run with --allow-init.`);
      return 1;
    }
    if (res.status === 'target_dir_busy' || res.status === 'thread_busy' || res.status === 'budget_exhausted') {
      out(res.message);
      return 2;
    }
    errOut(res.message);
    return 1;
  }

  errOut(`Unknown chat subcommand: ${sub}`);
  return 1;
}
