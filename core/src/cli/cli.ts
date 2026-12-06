import {
  ALL_CHANNELS,
  AppService,
  buildProbeCommand,
  formatModelAttributes,
  formatModelSpec,
  isWorktreeNotice,
  stripAgyEffortSuffix,
} from '../app/index.ts';
import type { AnyListInboxResult, AnswerInboxResult, AppServiceDeps, Channel, ExecutionResult, ExecutionSummary, ListInboxOptions, ModelProfile, ProbeCommandSpec, ReasoningEffort, ResumeProjectInput, SubmitRequestInput } from '../app/index.ts';
import { runChatCliCommand } from './chat-cmd.ts';
import type { CliChatApi } from './chat-cmd.ts';

export { buildProbeCommand };
export type { ProbeCommandSpec };

interface CliIo {
  promptLine?: (question: string) => Promise<string>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  probeChannels?: boolean;
}

type LocalDeps = Pick<AppServiceDeps, 'store' | 'runner' | 'workspace' | 'availability' | 'profiles' | 'modelsConfigPath' | 'execDiscover'>;
export type CliContext = CliIo & ((LocalDeps & { app?: AppService }) | { app: CliApplication });

type CliMethod = 'listProjects' | 'addProject' | 'useProject' | 'pauseProject' | 'getTargetProject' | 'listModels' |
  'discoverModels' | 'saveProfiles' | 'recoverInbox' | 'getReports' | 'prepareDelivery' | 'requestDeliveryApproval' | 'deliver';
type CliAnswer = { ok: true; item?: Extract<AnswerInboxResult, { ok: true }>['item'] } | Exclude<AnswerInboxResult, { ok: true }>;
export type CliApplication = {
  [K in CliMethod]: (...args: Parameters<AppService[K]>) => ReturnType<AppService[K]> | Promise<Awaited<ReturnType<AppService[K]>>>;
} & Pick<AppService, 'onInboxChange'> & {
  chats?: CliChatApi;
  listInbox(opts?: ListInboxOptions): AnyListInboxResult | Promise<AnyListInboxResult>;
  answerInbox(input: { itemId: string; answer: string | boolean; threadId?: string; autoResume?: boolean }): CliAnswer | Promise<CliAnswer>;
  submitRequest(input: SubmitRequestInput): Promise<ExecutionResult | ExecutionSummary>;
  resumeProject(input: ResumeProjectInput & { requestId?: string }): Promise<ExecutionResult | ExecutionSummary>;
};

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function stripFlags(
  args: string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[],
): string[] {
  const positional: string[] = [];
  const valSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (valSet.has(token)) {
      i += 1;
      continue;
    }
    if (boolSet.has(token)) {
      continue;
    }
    positional.push(token);
  }
  return positional;
}

export function printUsage(out: (s: string) => void = (s) => console.log(s)): void {
  out(
    [
      'Ensem CLI (ensem)',
      '',
      'Usage:',
      '  ensem project add <dir> [--name <n>] [--models a,b,c] [--main <m>] [--setup "<cmd>"] [--check "<cmd>"] [--budget <n>] [--allow-init]',
      '  ensem project use <nameOrId>',
      '  ensem project pause <nameOrId>',
      '  ensem project list',
      '  ensem chat create [--title "<t>"] [--models a,b,c] [--main <m>] [--budget <n>] [--allow-read-tools]',
      '  ensem chat list [--all] | show <threadId> | send <threadId> "<msg>" | stop <threadId> <turnId> | members <threadId> ... | archive <threadId> | incubate <threadId> [--name <n>] [--dir <path>] [--allow-init] [--strict-critic] [--no-run] [--cancel]',
      '  ensem run [--fast] [--title "<t>"] [--kind <kind>] [--accept <criterion>]... [--writers <id,id>] [--reviewers <id,id>] [--strict-critic] [--request-id <id>] "<requirement>"',
      '  ensem resume [--request-id <id>]',
      '  ensem runs get|wait <runId>',
      '  ensem daemon status|stop',
      '  ensem daemon keep-awake [on|off]',
      '  ensem inbox [--thread <threadId>] [--list] [--json] [--auto-resume]',
      '  ensem inbox [--thread <threadId>] --answer <itemId> <value> [--auto-resume] | --submit-draft <itemId> | --assign-writer <itemId> <modelId>',
      '  ensem deliver [branch] [--yes | --request-approval | --approval <itemId>]',
      '  ensem report [requirementId]',
      '  ensem models [discover [--refresh] [--channel <ch>] [--json] | enable <ch>:<model> [--id <id>] [--effort <lvl>] [--provider <p>] [--strengths a,b] [--cost 1|2|3] [--speed 1|2|3] | disable <id>]',
    ].join('\n'),
  );
}

export function renderExecutionOutcome(
  res: ExecutionResult | ExecutionSummary,
  out: (s: string) => void,
  errOut: (s: string) => void,
): number {
  switch (res.status) {
    case 'no_project':
      errOut('No project selected. Run "ensem project add <dir>" first.');
      return 1;
    case 'empty_request':
      errOut('Usage: ensem run [--fast] "<requirement>"');
      return 1;
    case 'invalid_request_id':
      errOut('Invalid request ID.');
      return 1;
    case 'no_main_model':
      errOut(`No available main model found for project "${res.project.name}".`);
      return 1;
    case 'request_id_conflict':
      errOut(`Request ID conflict for "${res.requestId}".`);
      return 1;
    case 'idle':
      out(`Nothing pending to resume for project "${res.project.name}".`);
      return 0;
    case 'paused': {
      const count = 'pendingInbox' in res ? res.pendingInbox.length : res.pendingCount;
      out(
        `Project "${res.project.name}" paused (${count} pending inbox item(s)). Run "ensem resume" when ready to continue.`,
      );
      return 2;
    }
    case 'pending_delegation_exists': {
      const snippet = 'delegation' in res ? res.delegation.topic.slice(0, 80) : res.topic;
      out(
        res.mode === 'fast'
          ? `Project "${res.project.name}" has a pending delegation ("${snippet}"). Run "ensem inbox" / "ensem resume" to finish it first.`
          : `Project "${res.project.name}" already has a pending delegation ("${snippet}"). Run "ensem inbox" and "ensem resume" to continue it; new request was not started.`,
      );
      return 2;
    }
    case 'busy': {
      if (res.detail) {
        out(res.detail);
      } else {
        out(
          `Project "${res.project.name}" is actively running in another session; waiting for active worker to complete.`,
        );
      }
      return 2;
    }
    case 'waiting_inbox': {
      const count = 'pendingInbox' in res ? res.pendingInbox.length : res.pendingCount;
      const blockingId = 'pendingInbox' in res ? res.blockingItem?.id : res.blockingItemId;
      if (res.reason === 'delegation_inbox' && blockingId) {
        out(`Answer inbox item ${blockingId} before resuming this delegation.`);
      } else if (res.reason === 'split_failed') {
        out('Requirement split paused. Answer the inbox item and resume to retry the saved plan.');
      } else {
        out(
          `Paused/blocked (${count} pending inbox item(s)). Run "ensem inbox" to review and "ensem resume" to continue.`,
        );
      }
      return 2;
    }
    case 'completed': {
      out(
        res.mode === 'resume'
          ? `Resumed project "${res.project.name}"; all pending requirements merged into "ensem/work".`
          : `All requirements merged into branch "ensem/work". Run "ensem deliver" when ready to merge into your branch.`,
      );
      return 0;
    }
  }
}

export async function runCli(argv: string[], ctx: CliContext): Promise<number> {
  const out = ctx.stdout ?? ((s: string) => console.log(s));
  const errOut = ctx.stderr ?? ((s: string) => console.error(s));
  const owned = 'store' in ctx && !ctx.app ? new AppService(ctx) : undefined;
  const app = ctx.app ?? owned!;
  try {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      printUsage(out);
      return 0;
    }

    if (cmd === 'project') {
      const [sub, ...subArgs] = rest;
      if (sub === 'list' || !sub) {
        const projects = await app.listProjects();
        if (projects.length === 0) {
          out('No projects registered. Run: ensem project add <dir>');
          return 0;
        }
        for (const p of projects) {
          const mark = p.selected ? '*' : ' ';
          out(`${mark} ${p.name} (${p.id}) [${p.status}] -> ${p.dir} [main=${p.mainModel}]`);
        }
        return 0;
      }

      if (sub === 'add') {
        const nameOpt = parseFlagValue(subArgs, '--name');
        const modelsOpt = parseFlagValue(subArgs, '--models');
        const mainOpt = parseFlagValue(subArgs, '--main');
        const setupOpt = parseFlagValue(subArgs, '--setup');
        const checkOpt = parseFlagValue(subArgs, '--check');
        const budgetOpt = parseFlagValue(subArgs, '--budget');
        const allowInit = subArgs.includes('--allow-init') || subArgs.includes('--yes');

        if (subArgs.includes('--budget')) {
          const budgetNum = Number(budgetOpt);
          if (!budgetOpt || budgetOpt.startsWith('--') || !Number.isInteger(budgetNum) || budgetNum < 1) {
            errOut('Error: --budget must be a positive integer.');
            return 1;
          }
        }

        const pos = stripFlags(
          subArgs,
          ['--name', '--models', '--main', '--setup', '--check', '--budget'],
          ['--allow-init', '--yes'],
        );
        const rawDir = pos[0];
        if (!rawDir) {
          errOut('Error: missing <dir> for "ensem project add <dir>"');
          return 1;
        }

        const addInput = {
          dir: rawDir,
          allowInit,
          ...(nameOpt !== undefined ? { name: nameOpt } : {}),
          ...(modelsOpt !== undefined
            ? {
                allowedModels: modelsOpt
                  .split(',')
                  .map((v) => v.trim())
                  .filter(Boolean),
              }
            : {}),
          ...(mainOpt !== undefined ? { mainModel: mainOpt } : {}),
          ...(setupOpt !== undefined ? { setupCommand: setupOpt } : {}),
          ...(checkOpt !== undefined ? { checkCommand: checkOpt } : {}),
          ...(budgetOpt !== undefined ? { callBudget: Number(budgetOpt) } : {}),
        };

        let res = await app.addProject(addInput);
        if (res.status === 'needs_consent') {
          if (!ctx.promptLine) {
            errOut(
              `${res.message}. Re-run with --allow-init to initialize or snapshot onto ensem/work.`,
            );
            return 1;
          }
          const ans = await ctx.promptLine(
            `${res.message}. Initialize/snapshot onto ensem/work without modifying working tree? [y/N] `,
          );
          if (!/^(y|yes)$/i.test(ans.trim())) {
            errOut('Aborted project initialization.');
            return 1;
          }
          res = await app.addProject({ ...addInput, dir: res.dir, allowInit: true });
        }

        if (
          res.status === 'invalid_directory' ||
          res.status === 'invalid_models' ||
          res.status === 'invalid_budget' ||
          res.status === 'needs_consent'
        ) {
          errOut(res.message);
          return 1;
        }

        const { project, init } = res;
        if (init.snapshotConflict) {
          const verb = res.status === 'reused' ? 'Reused' : 'Registered';
          errOut(
            `Conflict detected between local uncommitted changes in ${project.dir} and existing branch "ensem/work". ${verb} project "${project.name}" (${project.id}), preserved your local edits untouched, and skipped snapshotting conflicting changes into "ensem/work".`,
          );
          return 1;
        }
        out(
          res.status === 'reused'
            ? `Reused existing project "${project.name}" (${project.id}) at ${project.dir} [models=${project.allowedModels.join(',')}, main=${project.mainModel}]`
            : `Added active project "${project.name}" (${project.id}) at ${project.dir} [models=${project.allowedModels.join(',')}, main=${project.mainModel}]`,
        );
        return 0;
      }

      if (sub === 'use') {
        const target = subArgs[0];
        if (!target) {
          errOut('Error: missing <nameOrId> for "ensem project use"');
          return 1;
        }
        const used = await app.useProject(target);
        if (!used.ok) {
          errOut(`Error: project not found: ${used.target}`);
          return 1;
        }
        out(`Active project switched to "${used.project.name}" (${used.project.id})`);
        return 0;
      }

      if (sub === 'pause') {
        const target = subArgs[0];
        if (!target || subArgs.length !== 1) {
          errOut('Usage: ensem project pause <nameOrId>');
          return 1;
        }
        const projects = await app.listProjects();
        const project = projects.find((p) => p.id === target) ?? projects.find((p) => p.name === target);
        if (!project || !await app.pauseProject(project.id)) {
          errOut(`Error: project not found: ${target}`);
          return 1;
        }
        out(`Paused project "${project.name}" (${project.id})`);
        return 0;
      }

      errOut(`Unknown project subcommand: ${sub}`);
      return 1;
    }

    if (cmd === 'models') {
      const sub = rest[0];
      if (sub === 'discover' || rest.includes('--discover')) {
        const subArgs = sub === 'discover' ? rest.slice(1) : rest.filter((t) => t !== '--discover');
        const force = subArgs.includes('--refresh');
        const asJson = subArgs.includes('--json');
        const channelOpt = parseFlagValue(subArgs, '--channel');
        let channels: Channel[] | undefined;
        if (channelOpt !== undefined) {
          const parsed = channelOpt
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const invalid = parsed.filter((c) => !(ALL_CHANNELS as readonly string[]).includes(c));
          if (parsed.length === 0 || invalid.length > 0) {
            errOut(`Invalid --channel: ${invalid.join(',') || '(empty)'}. Expected one of: ${ALL_CHANNELS.join(', ')}`);
            return 1;
          }
          channels = parsed as Channel[];
        }
        const snapshot = await app.discoverModels({
          ...(channels ? { channels } : {}),
          ...(force ? { force: true } : {}),
        });
        if (asJson) {
          out(JSON.stringify(snapshot, null, 2));
          return 0;
        }
        const enabledEntries = await app.listModels({ probe: false });
        for (const ch of snapshot.channels) {
          const suffix = ch.error ? ` — ${ch.error}` : '';
          out(`[${ch.channel}] ${ch.status} (${ch.models.length} models)${suffix}`);
          for (const m of ch.models) {
            const matched = enabledEntries.filter((e) => {
              if (e.profile.channel !== m.channel) return false;
              const norm = e.profile.channel === 'agy' ? stripAgyEffortSuffix(e.profile.model) : e.profile.model;
              if (norm !== m.model) return false;
              if (m.provider && e.profile.provider && e.profile.provider !== m.provider) return false;
              return true;
            });
            const efforts = m.supportedEfforts.length ? m.supportedEfforts.join(',') : 'none';
            const prov = m.provider ? ` provider=${m.provider}` : '';
            const enabledTag = matched.length ? ` [enabled:${matched.map((e) => e.profile.id).join(',')}]` : '';
            out(
              `  ${m.model.padEnd(30)} ${m.displayName} | efforts=${efforts}${prov} | identity=${m.canonicalIdentity}${enabledTag}`,
            );
          }
        }
        return 0;
      }

      if (sub === 'enable') {
        const subArgs = rest.slice(1);
        const pos = stripFlags(
          subArgs,
          ['--id', '--effort', '--provider', '--strengths', '--cost', '--speed'],
          [],
        );
        const target = pos[0] ?? '';
        const colon = target.indexOf(':');
        const chRaw = colon > 0 ? target.slice(0, colon).trim() : '';
        const modelName = colon > 0 ? target.slice(colon + 1).trim() : '';
        if (!(ALL_CHANNELS as readonly string[]).includes(chRaw) || !modelName) {
          errOut(
            'Usage: ensem models enable <channel>:<model> [--id <id>] [--effort <low|medium|high|xhigh>] [--provider <p>] [--strengths a,b] [--cost 1|2|3] [--speed 1|2|3]',
          );
          return 1;
        }
        const channel = chRaw as Channel;
        const effortRaw = parseFlagValue(subArgs, '--effort');
        if (effortRaw !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(effortRaw)) {
          errOut(`Invalid --effort: ${effortRaw}. Expected low|medium|high|xhigh.`);
          return 1;
        }
        const costRaw = parseFlagValue(subArgs, '--cost');
        const speedRaw = parseFlagValue(subArgs, '--speed');
        const costTier = costRaw === undefined ? 2 : Number(costRaw);
        const speedTier = speedRaw === undefined ? 2 : Number(speedRaw);
        if (![1, 2, 3].includes(costTier) || ![1, 2, 3].includes(speedTier)) {
          errOut('Invalid --cost or --speed. Expected 1, 2, or 3.');
          return 1;
        }
        const providerRaw = parseFlagValue(subArgs, '--provider');
        if (providerRaw !== undefined && !providerRaw.trim()) {
          errOut('Invalid --provider: cannot be empty.');
          return 1;
        }
        const provider = providerRaw?.trim();
        const strengthsRaw = parseFlagValue(subArgs, '--strengths');
        const strengths =
          strengthsRaw !== undefined
            ? strengthsRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : ['code', 'review'];
        const existing = (await app.listModels({ probe: false })).map((e) => e.profile);
        const explicitId = parseFlagValue(subArgs, '--id')?.trim();
        const leafSlug = (modelName.split('/').pop() ?? modelName).trim();
        const baseId = explicitId || leafSlug;
        const sameTarget = (p: ModelProfile): boolean =>
          p.channel === channel &&
          p.model === modelName &&
          (p.provider ?? undefined) === (provider ?? undefined);
        let id = baseId;
        if (!explicitId && existing.some((p) => p.id === baseId && !sameTarget(p))) {
          const candidates = [
            ...(provider ? [`${leafSlug}-${provider}`] : []),
            `${channel}-${leafSlug}`,
            ...(provider ? [`${channel}-${leafSlug}-${provider}`] : []),
          ];
          id =
            candidates.find((cand) => !existing.some((p) => p.id === cand && !sameTarget(p))) ??
            candidates.at(-1)!;
        }
        const nextProfile: ModelProfile = {
          id,
          channel,
          model: modelName,
          ...(provider ? { provider } : {}),
          ...(effortRaw ? { reasoningEffort: effortRaw as ReasoningEffort } : {}),
          strengths,
          costTier: costTier as 1 | 2 | 3,
          speedTier: speedTier as 1 | 2 | 3,
        };
        const merged = existing.some((p) => p.id === id)
          ? existing.map((p) => (p.id === id ? nextProfile : p))
          : [...existing, nextProfile];
        const saved = await app.saveProfiles(merged);
        if (!saved.ok) {
          errOut(saved.message);
          return 1;
        }
        out(
          `Enabled model profile "${nextProfile.id}" (${formatModelSpec(nextProfile)}) -> ${saved.configPath}`,
        );
        return 0;
      }

      if (sub === 'disable') {
        const targetId = rest[1]?.trim();
        if (!targetId) {
          errOut('Usage: ensem models disable <id>');
          return 1;
        }
        const existing = (await app.listModels({ probe: false })).map((e) => e.profile);
        if (!existing.some((p) => p.id === targetId)) {
          errOut(`Model profile not found: ${targetId}`);
          return 1;
        }
        const next = existing.filter((p) => p.id !== targetId);
        const saved = await app.saveProfiles(next);
        if (!saved.ok) {
          errOut(saved.message);
          return 1;
        }
        out(`Disabled model profile "${targetId}" -> ${saved.configPath}`);
        return 0;
      }

      const entries = await app.listModels({ probe: Boolean(ctx.probeChannels) });
      for (const { profile: p, status: st, cooldownRemainingSec } of entries) {
        const badge = st.up
          ? 'UP'
          : st.reason === 'usage_limit' && st.resetAt !== undefined
            ? `USAGE_LIMIT(reset=${new Date(st.resetAt).toISOString()})`
            : st.reason === 'rate_limited' && cooldownRemainingSec !== undefined
              ? `COOLDOWN(${cooldownRemainingSec}s)`
              : `DOWN(${st.reason})`;
        const attrPart = formatModelAttributes(p);
        out(
          `${p.id.padEnd(16)} [${badge}] channel=${p.channel} model=${p.model}${attrPart ? ` ${attrPart}` : ''} cost=${p.costTier} strengths=${p.strengths.join(',')}`,
        );
      }
      return 0;
    }

    if (cmd === 'chat') {
      if (!app.chats) {
        errOut('Group chat service is unavailable in this CLI context.');
        return 1;
      }
      return runChatCliCommand(rest, app.chats, out, errOut);
    }

    if (cmd === 'inbox') {
      const renderInboxItems = async (
        items: Extract<AnyListInboxResult, { ok: true }>['items'],
        emptyMessage: string,
        opts: { asJson: boolean; readOnly: boolean; autoResume: boolean },
      ): Promise<number> => {
        if (opts.asJson) {
          out(JSON.stringify(items, null, 2));
          return 0;
        }
        if (items.length === 0) {
          out(emptyMessage);
          return 0;
        }
        for (const item of items) {
          out(`[${item.kind.toUpperCase()}] id=${item.id} from=${item.from}`);
          out(`  ${item.text}`);
          if (item.context) {
            for (const line of item.context.split('\n')) {
              out(`  ${line}`);
            }
          }
          if (!opts.readOnly && ctx.promptLine) {
            const hint = item.kind === 'approval' ? 'Allow? [y/N]: ' : 'Reply: ';
            const reply = await ctx.promptLine(hint);
            if (reply.trim().length > 0 || item.kind === 'approval') {
              const ansRes = await app.answerInbox({
                itemId: item.id,
                answer: reply,
                ...(opts.autoResume ? { autoResume: true } : {}),
              });
              if (ansRes.ok) {
                if (owned && ansRes.item && isWorktreeNotice(ansRes.item)) await owned.waitForIdle();
                out('  -> Recorded.');
              }
            }
          }
        }
        if (!opts.readOnly && opts.autoResume && owned) {
          await owned.waitForIdle();
        }
        return 0;
      };

      const rawAnswerIdx = rest.indexOf('--answer');
      if (rawAnswerIdx !== -1) {
        const preFlags = rest.slice(0, rawAnswerIdx);
        const itemId = rest[rawAnswerIdx + 1];
        const valueTokens = rest.slice(rawAnswerIdx + 2);
        const trailingAutoResume =
          valueTokens.length >= 2 && valueTokens.at(-1) === '--auto-resume';
        const autoResume = preFlags.includes('--auto-resume') || trailingAutoResume;
        const hasPreThread = preFlags.includes('--thread');
        const preThreadOpt = parseFlagValue(preFlags, '--thread');
        const unknownPreFlags = stripFlags(preFlags, ['--thread'], ['--auto-resume']);
        const effectiveValueTokens = trailingAutoResume
          ? valueTokens.slice(0, -1)
          : valueTokens;
        const rawVal = effectiveValueTokens.join(' ');
        if (
          !itemId ||
          !rawVal ||
          unknownPreFlags.length > 0 ||
          (hasPreThread && (!preThreadOpt?.trim() || preThreadOpt.startsWith('--')))
        ) {
          errOut('Usage: ensem inbox [--thread <threadId>] --answer <itemId> <value> [--auto-resume]');
          return 1;
        }
        const ansRes = await app.answerInbox({
          itemId,
          answer: rawVal,
          ...(hasPreThread ? { threadId: preThreadOpt!.trim() } : {}),
          ...(autoResume ? { autoResume: true } : {}),
        });
        if (!ansRes.ok) {
          errOut(
            ansRes.reason === 'not_found'
              ? `Inbox item not found: ${itemId}`
              : ansRes.reason === 'invalid_answer'
                ? ansRes.message
                : `Inbox item already answered: ${itemId}`,
          );
          return 1;
        }
        if (owned && (autoResume || (ansRes.item && isWorktreeNotice(ansRes.item)))) {
          await owned.waitForIdle();
        }
        out(`Answered inbox item ${itemId}.`);
        return 0;
      }

      const [firstArg, recoveryId, modelId] = rest;
      if (firstArg === '--submit-draft' || firstArg === '--assign-writer') {
        const assign = firstArg === '--assign-writer';
        if (
          !recoveryId ||
          recoveryId.startsWith('--') ||
          rest.length !== (assign ? 3 : 2) ||
          (assign && (!modelId || modelId.startsWith('--')))
        ) {
          errOut(
            assign
              ? 'Usage: ensem inbox --assign-writer <itemId> <modelId>'
              : 'Usage: ensem inbox --submit-draft <itemId>',
          );
          return 1;
        }
        const active = await app.getTargetProject();
        if (!active) {
          errOut('No project selected. Run "ensem project add <dir>" or "ensem project use <name>".');
          return 1;
        }
        const result = await app.recoverInbox({
          projectId: active.id,
          itemId: recoveryId,
          action:
            modelId === undefined
              ? { kind: 'submit_draft' }
              : { kind: 'assign_writer', modelId },
        });
        if (!result.ok) {
          errOut(result.message);
          return 1;
        }
        out(`Recovery recorded for ${result.requirement.id}. Run "ensem resume" to continue.`);
        return 0;
      }

      const listFlag = rest.includes('--list');
      const jsonFlag = rest.includes('--json');
      const autoResume = rest.includes('--auto-resume');
      const hasThreadFlag = rest.includes('--thread');
      const threadOpt = parseFlagValue(rest, '--thread');
      const unknownArgs = stripFlags(
        rest,
        ['--thread'],
        ['--list', '--json', '--auto-resume'],
      );
      if (unknownArgs.length > 0) {
        errOut(
          `Unknown inbox argument(s): ${unknownArgs.join(' ')}. Usage: ensem inbox [--thread <threadId>] [--list] [--json] [--auto-resume]`,
        );
        return 1;
      }
      if ((listFlag || jsonFlag) && autoResume) {
        errOut('Cannot combine --list/--json with --auto-resume.');
        return 1;
      }
      if (hasThreadFlag && (!threadOpt?.trim() || threadOpt.startsWith('--'))) {
        errOut('Usage: ensem inbox --thread <threadId> [--list] [--json]');
        return 1;
      }

      const readOnly = listFlag || jsonFlag;
      if (hasThreadFlag) {
        const threadId = threadOpt!.trim();
        const threadListed = await app.listInbox({ threadId, status: 'pending' });
        if (!threadListed.ok) {
          errOut(`Chat thread not found: ${threadId}`);
          return 1;
        }
        const label = 'thread' in threadListed ? threadListed.thread.title : threadId;
        return renderInboxItems(threadListed.items, `Inbox empty for chat "${label}".`, {
          asJson: jsonFlag,
          readOnly,
          autoResume,
        });
      }

      const active = await app.getTargetProject();
      if (!active) {
        errOut('No project selected. Run "ensem project add <dir>" or "ensem project use <name>".');
        return 1;
      }
      const listed = await app.listInbox({ projectId: active.id, status: 'pending' });
      if (!listed.ok || !('project' in listed)) {
        errOut('No project selected. Run "ensem project add <dir>" or "ensem project use <name>".');
        return 1;
      }
      return renderInboxItems(listed.items, `Inbox empty for project "${listed.project.name}".`, {
        asJson: jsonFlag,
        readOnly,
        autoResume,
      });
    }

    if (cmd === 'report') {
      const repRes = await app.getReports({ ...(rest[0] ? { requirementId: rest[0] } : {}) });
      if (!repRes.ok) {
        errOut('No project selected.');
        return 1;
      }
      if (repRes.entries.length === 0) {
        out('No requirements recorded yet.');
        return 0;
      }

      for (const { requirement: req, report: rep } of repRes.entries) {
        const costStr = rep.costUsd !== undefined ? ` cost=$${rep.costUsd.toFixed(4)}` : '';
        out(
          `Requirement [${req.status}${req.merged ? '/merged' : ''}] ${req.title} (${req.id}) — calls=${rep.totalCalls} rounds=${rep.totalRounds} rejections=${rep.totalRejections}${costStr}`,
        );
        for (const m of rep.byModel) {
          const fpStr =
            m.firstPassRate !== null ? ` firstPass=${Math.round(m.firstPassRate * 100)}%` : '';
          const mCost = m.costUsd !== undefined ? ` cost=$${m.costUsd.toFixed(4)}` : '';
          const totals = Object.entries(m.outcomes).map(([outcome, count]) => `${outcome}=${count}`).join(' ');
          out(
            `  - ${m.modelId}: calls=${m.calls} ${totals} rejections=${m.rejections}${fpStr} autoScore=${m.autoScore ?? '—'} finalScore=${m.finalScore?.toFixed(2) ?? '—'} duration=${m.durationMs}ms${mCost}`,
          );
        }
        if (rep.latestReview) {
          const metCount = rep.latestReview.acceptanceChecks.filter((c) => c.met).length;
          out(
            `  review [${rep.latestReview.verdict} score=${rep.latestReview.score}/5 by ${rep.latestReview.modelId}]: checks=${metCount}/${rep.latestReview.acceptanceChecks.length} met`,
          );
        }
        if (rep.nonBlockingNotes && rep.nonBlockingNotes.length > 0) {
          for (const group of rep.nonBlockingNotes) {
            out(`  notes (${group.role}=${group.modelId}): ${group.notes.join('; ')}`);
          }
        }
      }
      return 0;
    }

    if (cmd === 'deliver') {
      const autoYes = rest.includes('--yes') || rest.includes('-y');
      const requestApproval = rest.includes('--request-approval');
      const hasApprovalFlag = rest.includes('--approval');
      const approvalItemId = parseFlagValue(rest, '--approval');
      if (hasApprovalFlag && (!approvalItemId?.trim() || approvalItemId.startsWith('--'))) {
        errOut('Missing <itemId> for --approval. Usage: ensem deliver [branch] --approval <itemId>');
        return 1;
      }
      const pos = stripFlags(rest, ['--approval'], ['--yes', '-y', '--request-approval']);
      if (requestApproval) {
        const reqRes = await app.requestDeliveryApproval({
          ...(pos[0] !== undefined ? { targetBranch: pos[0] } : {}),
        });
        if (reqRes.status === 'no_project') {
          errOut('No project selected.');
          return 1;
        }
        if (reqRes.status === 'no_work_branch') {
          errOut('No ensem/work branch found to deliver.');
          return 1;
        }
        if (reqRes.status === 'target_branch_not_found') {
          errOut(`Target branch not found: "${reqRes.targetBranch}".`);
          return 1;
        }
        if (reqRes.status === 'conflict_or_moved') {
          errOut(`Delivery preparation failed due to merge conflict or branch movement onto "${reqRes.targetBranch}".`);
          return 1;
        }
        if (reqRes.status === 'already_integrated') {
          out(`ensem/work (${reqRes.workSha.slice(0, 8)}) is already contained in "${reqRes.targetBranch}"; nothing to deliver.`);
          return 0;
        }
        out(
          `Requested delivery approval (inbox=${reqRes.inboxItem.id}) for ensem/work (${reqRes.workSha.slice(0, 8)}) -> "${reqRes.targetBranch}".`,
        );
        return 2;
      }

      const prep = await app.prepareDelivery({
        ...(pos[0] !== undefined ? { targetBranch: pos[0] } : {}),
      });
      if (prep.status === 'no_project') {
        errOut('No project selected.');
        return 1;
      }
      if (prep.status === 'no_work_branch') {
        errOut('No ensem/work branch found to deliver.');
        return 1;
      }
      if (prep.status === 'target_branch_not_found') {
        errOut(`Target branch not found: "${prep.targetBranch}".`);
        return 1;
      }
      if (prep.status === 'conflict_or_moved') {
        errOut(`Delivery preparation failed due to merge conflict or branch movement onto "${prep.targetBranch}".`);
        return 1;
      }
      if (prep.status === 'already_integrated') {
        out(`ensem/work (${prep.workSha.slice(0, 8)}) is already contained in "${prep.targetBranch}"; nothing to deliver.`);
        return 0;
      }

      let approved = autoYes || Boolean(approvalItemId);
      if (!approved && ctx.promptLine) {
        const ans = await ctx.promptLine(
          `Deliver ensem/work (${prep.workSha.slice(0, 8)}) into branch "${prep.targetBranch}" (${prep.targetSha.slice(0, 8)}, tree ${prep.treeSha.slice(0, 8)})? [y/N] `,
        );
        approved = /^(y|yes)$/i.test(ans.trim());
      }
      if (!approved) {
        errOut(`Delivery requires confirmation. Re-run with: ensem deliver ${prep.targetBranch} --yes`);
        return 1;
      }

      const delRes = await app.deliver({
        projectId: prep.project.id,
        targetBranch: prep.targetBranch,
        expectedWorkSha: prep.workSha,
        expectedTargetSha: prep.targetSha,
        expectedTreeSha: prep.treeSha,
        ...(approvalItemId !== undefined
          ? { approvalItemId, requireApproval: true }
          : {}),
      });
      if (delRes.status === 'approval_required') {
        errOut(delRes.message);
        return 1;
      }
      if (delRes.status === 'gate_failed') {
        errOut(`Delivery gate failed: ${delRes.message}`);
        return 1;
      }
      if (delRes.status === 'checked_out_elsewhere') {
        errOut(`Target branch is checked out in ${delRes.checkedOutAt}`);
        return 1;
      }
      if (delRes.status === 'target_branch_not_found') {
        errOut(`Target branch not found: "${delRes.targetBranch}".`);
        return 1;
      }
      if (delRes.status !== 'delivered') {
        errOut(
          `Delivery failed due to merge conflict or branch movement onto "${prep.targetBranch}".`,
        );
        return 1;
      }
      out(`Delivered ensem/work (${delRes.workSha.slice(0, 8)}) into "${delRes.targetBranch}".`);
      return 0;
    }

    if (cmd === 'run' || cmd === 'resume') {
      const targetProj = await app.getTargetProject();
      if (!targetProj) {
        errOut('No project selected. Run "ensem project add <dir>" first.');
        return 1;
      }

      const unsubInbox = app.onInboxChange((item) => {
        if (item.status === 'pending' && item.projectId === targetProj.id) {
          out(
            `[inbox:${item.kind}] id=${item.id} from=${item.from}: ${item.text}${item.context ? `\n${item.context}` : ''}`,
          );
        }
      });

      const strictCriticFlag = rest.includes('--strict-critic');
      const requestId = parseFlagValue(rest, '--request-id');
      if (rest.includes('--request-id') && !requestId?.trim()) {
        errOut('Missing --request-id value');
        unsubInbox();
        return 1;
      }
      try {
        if (cmd === 'resume') {
          const res = await app.resumeProject({
            projectId: targetProj.id,
            strictCritic: strictCriticFlag,
            ...(requestId !== undefined ? { requestId } : {}),
            onProgress: (msg) => out(msg),
          });
          return renderExecutionOutcome(res, out, errOut);
        }

        const isFast = rest.includes('--fast');
        const planFlags = ['--title', '--kind', '--accept', '--writers', '--reviewers'];
        const values = new Map<string, string[]>();
        for (let index = 0; index < rest.length; index++) {
          const flag = rest[index]!;
          if (!planFlags.includes(flag)) continue;
          const value = rest[++index];
          if (!value?.trim() || value.startsWith('--')) {
            errOut(`Missing ${flag} value`);
            return 1;
          }
          const entries = values.get(flag) ?? [];
          entries.push(value);
          values.set(flag, entries);
        }
        if (values.size && !isFast) {
          errOut('Requirement options require --fast');
          return 1;
        }
        if (
          ['--title', '--kind', '--writers', '--reviewers'].some(
            (flag) => (values.get(flag)?.length ?? 0) > 1,
          )
        ) {
          errOut('Specify --title, --kind, --writers and --reviewers at most once');
          return 1;
        }
        const writers = values.get('--writers')?.[0]?.split(',').map((id) => id.trim());
        const reviewers = values.get('--reviewers')?.[0]?.split(',').map((id) => id.trim());
        if ([writers, reviewers].some((list) => list?.some((id) => !id))) {
          errOut('Model lists cannot contain empty IDs');
          return 1;
        }
        const pos = stripFlags(rest, ['--request-id', ...planFlags], ['--fast', '--strict-critic']);
        const requestText = pos.join(' ').trim();
        const res = await app.submitRequest({
          projectId: targetProj.id,
          text: requestText,
          fast: isFast,
          ...(values.has('--title') ? { title: values.get('--title')![0]! } : {}),
          ...(values.has('--kind') ? { kind: values.get('--kind')![0]! } : {}),
          ...(values.has('--accept') ? { acceptance: values.get('--accept')! } : {}),
          ...(writers || reviewers ? { modelPlan: { ...(writers ? { writers } : {}), ...(reviewers ? { reviewers } : {}) } } : {}),
          strictCritic: strictCriticFlag,
          ...(requestId !== undefined ? { requestId } : {}),
          onProgress: (msg) => out(msg),
        });
        return renderExecutionOutcome(res, out, errOut);
      } finally {
        unsubInbox();
      }
    }

    errOut(`Unknown command: ${cmd}`);
    printUsage(errOut);
    return 1;
  } finally {
    owned?.close();
  }
}
