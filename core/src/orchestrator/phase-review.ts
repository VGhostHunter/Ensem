import { randomUUID } from 'node:crypto';
import { allowedProjectProfiles, createReviewVerdictSchema } from '@ensem/shared';
import type { ModelId, ModelProfile, Requirement, ReviewVerdict } from '@ensem/shared';
import type { RunResult } from '../agents/runner.ts';
import { pickCritic, pickReviewer } from '../models/select.ts';
import type { UpdateRequirementPatch } from '../store/repos.ts';
import { scanDiffRiskSignals } from '../workspace/diff-signals.ts';
import { adjudicateCriticObjections, runCritic } from './critic.ts';
import type { BuiltinCriticOutcome, RunCriticOutcome } from './critic.ts';
import {
  classifyCallFailure,
  formatCandidateEscalation,
  formatDiagnosticSnippet,
  formatFailureDiagnostic,
  isRetryableInspectionFailure,
  isReviewerConflicted,
  settleAbortedDispatch,
  settleNonCurrentDispatch,
} from './invocation.ts';
import type { RequirementRunContext, StepOutcome } from './invocation.ts';
import {
  getContributorActualModels,
  getContributors,
  getRoleActualModels,
  returnForChanges,
  resolveWriterProfile,
  verifyCheckpointCandidate,
} from './phase-writing.ts';
import type { PhaseRunnerDeps } from './phase-writing.ts';
import {
  buildReviewPrompt,
  buildTakeoverContext,
  collectRequirementClarifications,
  formatDiffForPrompt,
} from './prompts.ts';
import {
  carryOverPayload,
  computeReviewerSessionHealPatch,
  computeReviewTransition,
  validateReviewVerdictContract,
} from './transitions.ts';
import { chooseRoleModel } from './role-selection.ts';
import { selectReviewWriters } from './writer-switch.ts';
import { cleanupPublishedWorkspace } from './workspace-protection.ts';

function findLastCandidateAttempt(
  store: PhaseRunnerDeps['store'],
  reqId: string,
  role: 'reviewer' | 'critic',
  modelId: ModelId | undefined,
  headSha: string,
  baseSha: string,
) {
  if (!modelId) return undefined;
  return store
    .listCalls(reqId)
    .filter((c) => c.role === role && c.modelId === modelId)
    .flatMap((c) => c.attempts ?? [])
    .findLast((a) => a.candidateHeadSha === headSha && a.candidateBaseSha === baseSha);
}

export async function stepReviewing(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  const check = await verifyCheckpointCandidate(
    deps,
    ctx,
    req,
    req.phasePayload.candidateHeadSha,
    req.phasePayload.candidateBaseSha,
  );
  if (!check.ok) return check.outcome;
  const { candidate } = check;
  const riskScan = scanDiffRiskSignals(candidate.diff, candidate.changedManifests);

  const history = deps.historyFn ? deps.historyFn(ctx.project.id) : {};
  const contributors = getContributors(deps.store, req);
  const currentWriter =
    resolveWriterProfile(deps, ctx, req) ??
    ctx.allowed.find((p) => p.id === req.writerModel) ??
    null;
  const writerIdForScore = req.writerModel ?? [...contributors].at(-1) ?? 'unknown';

  if (!ctx.stillOwns()) return 'blocked';
  if (!deps.isProjectActive(ctx.project.id)) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }
  const attempted = req.phasePayload.attemptedReviewers ?? [];
  const lastAttempt = findLastCandidateAttempt(
    deps.store,
    req.id,
    'reviewer',
    attempted.at(-1),
    candidate.headSha,
    candidate.baseSha,
  );
  const lastDiag = formatDiagnosticSnippet(lastAttempt?.diagnostic);
  const previousResult = lastAttempt
    ? ` Previous reviewer ${attempted.at(-1)}: ${lastAttempt.outcome}${lastDiag ? ` (${lastDiag})` : ''}.`
    : '';
  if (lastAttempt && (lastAttempt.outcome === 'failed' || lastAttempt.outcome === 'schema_invalid')) {
    if (
      lastAttempt.outcome === 'failed' &&
      lastAttempt.resumedSession === true &&
      req.phasePayload.reviewerSessionId !== undefined &&
      attempted.at(-1) === req.phasePayload.reviewerModel
    ) {
      const healed = deps.store.transitionRequirement(
        req.id,
        deps.ownerId,
        computeReviewerSessionHealPatch({ req, reviewerId: attempted.at(-1)! }),
        {
          event: {
            id: randomUUID(),
            projectId: ctx.project.id,
            requirementId: req.id,
            type: 'session.healed',
            payload: {
              role: 'reviewer',
              modelId: attempted.at(-1)!,
              staleSessionId: req.phasePayload.reviewerSessionId,
            },
          },
        },
      );
      return healed ? 'continue' : 'blocked';
    }
    return ctx.blockWithEscalation(attempted.at(-1)!,
      `Review of ${candidate.headSha} requires attention.${previousResult}`.trim(),
      buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId));
  }
  const exclude = new Set([...contributors, ...attempted]);
  const contributorActualModels = getContributorActualModels(deps.store, req.id, contributors);
  const project = deps.store.getProject(ctx.project.id)!;
  const pool = allowedProjectProfiles(project, deps.profiles);
  const eligible = pool.filter(
    (p) =>
      deps.availability.isUp(p.id) &&
      !isReviewerConflicted(p, exclude, deps.profiles, contributorActualModels),
  );
  const planned = req.modelPlan?.reviewers;
  const previous = eligible.find((p) => p.id === req.phasePayload.reviewerModel);
  const pick = (choices: ModelProfile[]) => pickReviewer(
    [...exclude], choices, history, deps.availability, Date.now(), deps.profiles, contributorActualModels,
    !req.highRisk && !req.strictCritic && !deps.strictCritic && riskScan.signals.length === 0,
  );
  const policy = project.config.roleModels?.reviewer;
  const reviewerProfile = chooseRoleModel(eligible, policy, choices => {
    if (planned) {
      const plannedId = planned.find(id => choices.some(p => p.id === id));
      return choices.find(p => p.id === plannedId) ?? (policy ? pick(choices) : null);
    }
    return choices.find(p => p.id === previous?.id) ?? pick(choices);
  }, pick);
  const reviewerSessionId = previous && reviewerProfile?.id === previous.id
    ? req.phasePayload.reviewerSessionId : undefined;
  if (!reviewerProfile || attempted.length >= 2) {
    return ctx.blockWithEscalation(
      ctx.mainProfile?.id ?? currentWriter?.id ?? 'system',
      `No eligible heterogeneous reviewer available for "${req.title}" on ${candidate.headSha}.${previousResult}`,
      buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
    );
  }

  if (!deps.hasCallBudget(ctx.project.id)) {
    const pNow = deps.store.getProject(ctx.project.id)!;
    return ctx.blockWithEscalation(
      ctx.mainProfile?.id ?? currentWriter?.id ?? 'system',
      `Project call budget (${pNow.config.callBudget}) reached before reviewing "${req.title}".${previousResult}`,
      buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
      'budget',
    );
  }

  if (riskScan.signals.length > 0) {
    const riskEventId = `diff.risk:${req.id}:${candidate.baseSha}:${candidate.headSha}`;
    if (!deps.store.getEvent(riskEventId)) {
      deps.store.insertEvent({
        id: riskEventId,
        projectId: ctx.project.id,
        requirementId: req.id,
        type: 'diff.risk_signals',
        payload: {
          candidateHeadSha: candidate.headSha,
          candidateBaseSha: candidate.baseSha,
          escalatesCritic: riskScan.escalatesCritic,
          signals: riskScan.signals,
        },
      });
    }
  }

  const clarifications = collectRequirementClarifications(
    deps.store.listRequirementFeedback(ctx.project.id, req.id),
    req.id,
  );
  const reviewPrompt = buildReviewPrompt({
    reviewerId: reviewerProfile.id,
    req,
    candidateHeadSha: candidate.headSha,
    diff: candidate.diff,
    riskSignals: riskScan.signals,
    clarifications,
    ...(reviewerSessionId !== undefined ? { reviewerSessionId } : {}),
  });

  deps.onProgress?.(`[${req.title}] reviewer=${reviewerProfile.id} reviewing...`);
  if (lastAttempt?.outcome === 'timeout') {
    deps.onProgress?.(`${reviewerProfile.model} 接手审阅同一候选 ${candidate.headSha.slice(0, 12)}`);
  }
  ctx.round += 1;
  const reviewBudget = deps.createBudgetScope(ctx.project.id, {
    requirementId: req.id,
    modelId: reviewerProfile.id,
    role: 'reviewer',
    round: ctx.round,
    resumedSession: reviewerSessionId !== undefined,
    reviewCandidate: { headSha: candidate.headSha, baseSha: candidate.baseSha },
  });
  const expectedAcceptanceCount = req.acceptance.length;
  const reviewSchema = createReviewVerdictSchema(expectedAcceptanceCount);
  const reviewTicket = ctx.beginDispatch({
    phase: 'reviewing',
    candidateHeadSha: candidate.headSha,
  });
  let reviewRes: RunResult<ReviewVerdict>;
  let healedBrokenReviewerSession = false;
  let rejectEscalation: { from: ModelId; text: string; context: string } | undefined;
  try {
    reviewRes = await deps.runner.run({
      profile: reviewerProfile,
      cwd: ctx.ws.path,
      sandbox: 'read-only',
      timeoutMs: deps.timeoutMs,
      schema: reviewSchema,
      prompt: reviewPrompt,
      signal: reviewTicket.signal,
      reserveInvocation: reviewBudget.reserve,
      registerWorkspaceProcess: ctx.registerWorkspaceProcess,
      ...(reviewerSessionId !== undefined ? { resumeSessionId: reviewerSessionId } : {}),
    });
    const latestAfterRun = deps.store.getRequirement(req.id);
    if (!reviewTicket.isCurrent(latestAfterRun)) {
      return settleNonCurrentDispatch({
        store: deps.store,
        ownerId: deps.ownerId,
        projectId: ctx.project.id,
        requirementId: req.id,
        role: 'reviewer',
        modelId: reviewerProfile.id,
        round: ctx.round,
        ticket: reviewTicket,
        latestReq: latestAfterRun,
        result: reviewRes,
        takeReservedIds: reviewBudget.takeReservedIds,
      });
    }
    if (!ctx.stillOwns()) return 'blocked';
    if (reviewRes.error === 'aborted') {
      return settleAbortedDispatch({
        store: deps.store,
        ownerId: deps.ownerId,
        projectId: ctx.project.id,
        requirementId: req.id,
        role: 'reviewer',
        modelId: reviewerProfile.id,
        round: ctx.round,
        result: reviewRes,
        takeReservedIds: reviewBudget.takeReservedIds,
      });
    }
    if (reviewRes.error === 'budget_exhausted' && (reviewRes.invocations ?? 0) === 0) {
      const pNow = deps.store.getProject(ctx.project.id)!;
      return ctx.blockWithEscalation(
        ctx.mainProfile?.id ?? currentWriter?.id ?? 'system',
        `Project call budget (${pNow.config.callBudget}) reached before reviewing "${req.title}"`,
        buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
        'budget',
      );
    }

    // Defense-in-depth deterministic contract guard (in case a custom AgentRunner bypassed req.schema)
    let normalizedChecks = reviewRes.json?.acceptanceChecks;
    if (reviewRes.ok && reviewRes.json) {
      const contractCheck = validateReviewVerdictContract(
        reviewRes.json,
        expectedAcceptanceCount,
      );
      if (!contractCheck.ok) {
        const { json: _droppedJson, ...withoutJson } = reviewRes;
        reviewRes = {
          ...withoutJson,
          ok: false,
          error: 'schema_invalid',
          diagnostic: contractCheck.error,
        };
      } else {
        normalizedChecks = contractCheck.normalizedChecks;
      }
    }

    if (!reviewRes.ok || !reviewRes.json || !normalizedChecks) {
      const latest = deps.store.getRequirement(req.id) ?? latestAfterRun ?? req;
      healedBrokenReviewerSession =
        reviewerSessionId !== undefined &&
        !reviewRes.ok &&
        reviewRes.error === 'failed';
      deps.store.insertCall(
        {
          id: randomUUID(),
          projectId: ctx.project.id,
          requirementId: req.id,
          modelId: reviewerProfile.id,
          role: 'reviewer',
          round: ctx.round,
          durationMs: reviewRes.durationMs,
          invocations: reviewRes.invocations ?? 1,
          ...(reviewRes.costUsd !== undefined ? { costUsd: reviewRes.costUsd } : {}),
          ...(reviewRes.sessionId !== undefined && !healedBrokenReviewerSession
            ? { sessionId: reviewRes.sessionId }
            : {}),
        },
        {
          releaseReservationIds: reviewBudget.takeReservedIds(),
          ...(healedBrokenReviewerSession
            ? {
                requirement: {
                  id: req.id,
                  expectedOwnerId: deps.ownerId,
                  event: {
                    id: randomUUID(),
                    projectId: ctx.project.id,
                    requirementId: req.id,
                    type: 'session.healed',
                    payload: {
                      role: 'reviewer',
                      modelId: reviewerProfile.id,
                      staleSessionId: reviewerSessionId,
                    },
                  },
                  patch: computeReviewerSessionHealPatch({
                    req: latest,
                    reviewerId: reviewerProfile.id,
                  }),
                },
              }
            : {}),
        },
      );
    } else {
      const nextReviewerSessionId = reviewRes.sessionId ?? reviewerSessionId;
      const latest = latestAfterRun ?? req;
      const { fallbackWriter, nextWriterId } = selectReviewWriters(
        deps.writerSwitchDeps(),
        ctx,
        req,
        latest,
        currentWriter,
        history,
        contributors,
      );
      const plan = computeReviewTransition({
        req: latest,
        verdict: reviewRes.json,
        normalizedChecks,
        candidateHeadSha: candidate.headSha,
        candidateBaseSha: candidate.baseSha,
        reviewerId: reviewerProfile.id,
        ...(nextReviewerSessionId !== undefined ? { reviewerSessionId: nextReviewerSessionId } : {}),
        currentWriterId: fallbackWriter.id,
        nextWriterId,
        contributors,
      });

      if (plan.kind === 'reject' && plan.escalationText) {
        rejectEscalation = {
          from: ctx.mainProfile?.id ?? fallbackWriter.id,
          text: plan.escalationText,
          context: buildTakeoverContext(ctx.ws.path, fallbackWriter, latest.writerSessionId),
        };
      }

      deps.store.insertCall(
        {
          id: randomUUID(),
          projectId: ctx.project.id,
          requirementId: req.id,
          modelId: reviewerProfile.id,
          role: 'reviewer',
          round: ctx.round,
          verdict: reviewRes.json.verdict,
          durationMs: reviewRes.durationMs,
          invocations: reviewRes.invocations ?? 1,
          ...(reviewRes.costUsd !== undefined ? { costUsd: reviewRes.costUsd } : {}),
          ...(reviewRes.sessionId !== undefined ? { sessionId: reviewRes.sessionId } : {}),
        },
        {
          releaseReservationIds: reviewBudget.takeReservedIds(),
          requirement: {
            id: req.id,
            expectedOwnerId: deps.ownerId,
            ...(req.phasePayload.writerCallId && plan.writerCallVerdict !== undefined
              ? {
                  callVerdict: {
                    callId: req.phasePayload.writerCallId,
                    verdict: plan.writerCallVerdict,
                  },
                }
              : {}),
            ...(!req.phasePayload.manualDraft && plan.recordQualityScore
              ? {
                  score: {
                    id: randomUUID(),
                    requirementId: req.id,
                    modelId: writerIdForScore,
                    score: reviewRes.json.score,
                    reason: plan.scoreReason,
                    by: 'reviewer',
                  },
                }
              : {}),
            events: [
              {
                id: randomUUID(),
                projectId: ctx.project.id,
                requirementId: req.id,
                type: 'review.verdict',
                payload: {
                  modelId: reviewerProfile.id,
                  candidateHeadSha: candidate.headSha,
                  verdict: reviewRes.json.verdict,
                  score: reviewRes.json.score,
                  acceptanceChecks: normalizedChecks,
                  blockingIssues: reviewRes.json.blockingIssues.map((s) => s.trim()).filter(Boolean),
                  nonBlockingNotes: plan.nonBlockingNotes,
                  questionsForUser: reviewRes.json.questionsForUser.map((s) => s.trim()).filter(Boolean),
                },
              },
              ...(plan.nonBlockingNotes.length > 0
                ? [
                    {
                      id: randomUUID(),
                      projectId: ctx.project.id,
                      requirementId: req.id,
                      type: 'quality.notes',
                      payload: {
                        role: 'reviewer',
                        modelId: reviewerProfile.id,
                        candidateHeadSha: candidate.headSha,
                        candidateBaseSha: candidate.baseSha,
                        notes: plan.nonBlockingNotes,
                      },
                    },
                  ]
                : []),
            ],
            patch: plan.patch,
          },
        },
      );
    }
  } finally {
    reviewTicket.dispose();
    reviewBudget.release();
  }

  if (!reviewRes.ok || !reviewRes.json) {
    if (healedBrokenReviewerSession) {
      deps.onProgress?.(
        `[${req.title}] reviewer=${reviewerProfile.id} resumed session failed; retrying once with fresh session on ${candidate.headSha}`,
      );
      return 'continue';
    }
    const failureKind = classifyCallFailure(reviewRes);
    const canRetry =
      failureKind === 'timeout' ||
      ctx.markDownIfChannelError(
        reviewerProfile.id,
        reviewRes.error,
        reviewRes.retryAfterMs,
        reviewRes.resetAt,
      );
    const dispatched = deps.store.getRequirement(req.id)?.phasePayload.attemptedReviewers ?? [];
    if (canRetry && dispatched.includes(reviewerProfile.id) && dispatched.length < 2) {
      deps.onProgress?.(`[${req.title}] reviewer=${reviewerProfile.id} ${reviewRes.error}; checking backup for ${candidate.headSha}`);
      return 'continue';
    }
    const diag = formatFailureDiagnostic(reviewRes);
    return ctx.blockWithEscalation(
      reviewerProfile.id,
      formatCandidateEscalation({
        role: 'reviewer',
        modelId: reviewerProfile.id,
        candidateHeadSha: candidate.headSha,
        failureKind,
        ...(reviewRes.error !== undefined ? { error: reviewRes.error } : {}),
        diagnostic: diag,
        ...(previousResult ? { previousSummary: previousResult } : {}),
      }),
      buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
    );
  }

  if (rejectEscalation) {
    return ctx.blockWithEscalation(
      rejectEscalation.from,
      rejectEscalation.text,
      rejectEscalation.context,
    );
  }

  return 'continue';
}

export async function stepCritic(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  const latestProjForCritic = deps.store.getProject(ctx.project.id)!;
  if (latestProjForCritic.status !== 'active') {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }

  const expectedHead = req.approvedCommit ?? req.phasePayload.candidateHeadSha;
  const expectedBase = req.approvedBase ?? req.phasePayload.candidateBaseSha;
  const check = await verifyCheckpointCandidate(deps, ctx, req, expectedHead, expectedBase);
  if (!check.ok) return check.outcome;
  const { candidate } = check;

  const contributors = getContributors(deps.store, req);
  const currentWriter = resolveWriterProfile(deps, ctx, req);
  const alreadyCriticApproved = req.criticApprovedCommit === candidate.headSha;
  const riskScan = scanDiffRiskSignals(candidate.diff, candidate.changedManifests);
  const riskEscalatesCritic =
    req.kind !== 'chore' &&
    req.kind !== 'test' &&
    riskScan.escalatesCritic;
  const shouldRunCritic =
    deps.customCritic !== undefined ||
    deps.strictCritic ||
    latestProjForCritic.config.strictCritic === true ||
    Boolean(req.strictCritic) ||
    req.highRisk ||
    riskEscalatesCritic;

  if (!alreadyCriticApproved && shouldRunCritic) {
    if (!ctx.mainProfile) {
      return ctx.blockWithEscalation('system', 'No eligible lead for required critic');
    }

    let criticAction: BuiltinCriticOutcome | undefined;

    if (deps.customCritic) {
      criticAction = await deps.customCritic({
        requirement: req,
        workspace: ctx.ws,
        diff: candidate.diff,
        contributors: [...contributors],
        allowed: ctx.allowed,
        main: ctx.mainProfile,
      });
    } else {
      const pool = allowedProjectProfiles(latestProjForCritic, deps.profiles);
      const contributorActualModels = getContributorActualModels(deps.store, req.id, contributors);
      const savedPending =
        req.phasePayload.pendingCriticObjections &&
        req.phasePayload.pendingCriticObjections.candidateHeadSha === candidate.headSha &&
        (req.phasePayload.pendingCriticObjections.candidateBaseSha === undefined ||
          req.phasePayload.pendingCriticObjections.candidateBaseSha === candidate.baseSha)
          ? req.phasePayload.pendingCriticObjections
          : undefined;

      let objectionsToAdjudicate = savedPending?.objections;

      if (!objectionsToAdjudicate) {
        const attempted = req.phasePayload.attemptedCritics ?? [];
        const lastAttempt = findLastCandidateAttempt(
          deps.store,
          req.id,
          'critic',
          attempted.at(-1),
          candidate.headSha,
          candidate.baseSha,
        );
        const prevDiag = formatDiagnosticSnippet(lastAttempt?.diagnostic);
        const previousResult = lastAttempt
          ? ` Previous critic "${attempted.at(-1)}" ${lastAttempt.outcome}${prevDiag ? `: ${prevDiag}` : ''}.`
          : '';

        if (lastAttempt && (lastAttempt.outcome === 'failed' || lastAttempt.outcome === 'schema_invalid')) {
          return ctx.blockWithEscalation(
            attempted.at(-1)!,
            `Required critic for "${req.title}" on ${candidate.headSha.slice(0, 12)} requires attention.${previousResult} Reply retry when ready.`,
            buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
          );
        }

        if (attempted.length >= 2) {
          return ctx.blockWithEscalation(
            attempted.at(-1) ?? ctx.mainProfile.id,
            `No remaining critic retry for "${req.title}" on ${candidate.headSha.slice(0, 12)}.${previousResult} Reply retry when ready.`,
            buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
          );
        }

        const history = deps.historyFn ? deps.historyFn(ctx.project.id) : {};
        const attemptedActualModels = attempted.length
          ? getRoleActualModels(deps.store, req.id, 'critic', new Set(attempted))
          : [];
        const priorReviewers = [
          ...new Set(
            deps.store
              .listCalls(req.id)
              .filter((c) => c.role === 'reviewer')
              .map((c) => c.modelId),
          ),
        ];
        const priorReviewerActualModels = priorReviewers.length
          ? getRoleActualModels(deps.store, req.id, 'reviewer', new Set(priorReviewers))
          : [];

        const criticProfile = chooseRoleModel(pool, latestProjForCritic.config.roleModels?.critic, choices => pickCritic(
          [...contributors, ...attempted],
          choices,
          deps.rng,
          deps.availability,
          Date.now(),
          deps.profiles,
          [...contributorActualModels, ...attemptedActualModels],
          {
            ...(priorReviewers.length > 0 ? { preferExclude: priorReviewers } : {}),
            ...(priorReviewerActualModels.length > 0
              ? { preferExcludeActualModels: priorReviewerActualModels }
              : {}),
            allowPreferExcludeFallback: attempted.length === 0,
            history,
          },
        ));

        if (!criticProfile) {
          return ctx.blockWithEscalation(
            attempted.at(-1) ?? ctx.mainProfile.id,
            `No eligible critic is available for "${req.title}" on ${candidate.headSha.slice(0, 12)}.${previousResult} Reply retry when ready.`,
            buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
          );
        }

        if (!deps.hasCallBudget(ctx.project.id)) {
          return ctx.blockWithEscalation(
            ctx.mainProfile.id,
            `Project call budget (${latestProjForCritic.config.callBudget}) reached before critic check on "${req.title}".${previousResult}`,
            buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
            'budget',
          );
        }

        deps.onProgress?.(`[${req.title}] critic=${criticProfile.id} reviewing...`);
        if (
          lastAttempt &&
          (lastAttempt.outcome === 'timeout' ||
            lastAttempt.outcome === 'rate_limited' ||
            lastAttempt.outcome === 'usage_limit' ||
            lastAttempt.outcome === 'not_logged_in' ||
            lastAttempt.outcome === 'not_installed' ||
            lastAttempt.outcome === 'interrupted')
        ) {
          deps.onProgress?.(
            `${criticProfile.model} 接手挑刺同一候选 ${candidate.headSha.slice(0, 12)}`,
          );
        }

        ctx.round += 1;
        const criticRound = ctx.round;
        const criticBudget = deps.createBudgetScope(ctx.project.id, {
          requirementId: req.id,
          modelId: criticProfile.id,
          role: 'critic',
          round: criticRound,
          reviewCandidate: { phase: 'critic', headSha: candidate.headSha, baseSha: candidate.baseSha },
        });

        const clarifications = collectRequirementClarifications(
          deps.store.listRequirementFeedback(ctx.project.id, req.id),
          req.id,
        );
        const criticTicket = ctx.beginDispatch({
          phase: 'critic',
          candidateHeadSha: candidate.headSha,
        });
        let criticOut: RunCriticOutcome;
        try {
          criticOut = await runCritic({
            stage: 'requirement',
            profile: criticProfile,
            subject: `子需求：${req.title}\n说明：${req.detail}\n候选提交 SHA：${candidate.headSha.slice(0, 12)}\n\nGit Diff：\n${candidate.diff ? formatDiffForPrompt(candidate.diff) : '(empty diff - no file changes)'}`,
            acceptance: req.acceptance,
            riskSignals: riskScan.signals,
            clarifications,
            author: [...contributors],
            allowed: pool,
            runner: deps.runner,
            rng: deps.rng,
            cwd: ctx.ws.path,
            availability: deps.availability,
            allKnownProfiles: deps.profiles,
            extraActualModels: contributorActualModels,
            timeoutMs: deps.timeoutMs,
            signal: criticTicket.signal,
            reserveInvocation: criticBudget.reserve,
            registerWorkspaceProcess: ctx.registerWorkspaceProcess,
          });

          const criticRes = criticOut.result;
          const freshAfterCritic = deps.store.getRequirement(req.id);
          if (!criticTicket.isCurrent(freshAfterCritic)) {
            return settleNonCurrentDispatch({
              store: deps.store,
              ownerId: deps.ownerId,
              projectId: ctx.project.id,
              requirementId: req.id,
              role: 'critic',
              modelId: criticProfile.id,
              round: criticRound,
              ticket: criticTicket,
              latestReq: freshAfterCritic,
              result: criticRes,
              takeReservedIds: criticBudget.takeReservedIds,
            });
          }
          if (criticRes?.error === 'aborted') {
            return settleAbortedDispatch({
              store: deps.store,
              ownerId: deps.ownerId,
              projectId: ctx.project.id,
              requirementId: req.id,
              role: 'critic',
              modelId: criticProfile.id,
              round: criticRound,
              result: criticRes,
              takeReservedIds: criticBudget.takeReservedIds,
            });
          }

          if (
            criticRes &&
            (criticRes.error !== 'budget_exhausted' || (criticRes.invocations ?? 0) > 0)
          ) {
            const criticSucceeded = criticRes.ok && criticRes.json !== undefined;
            const trimmedCriticNotes = criticSucceeded
              ? criticOut.nonBlockingNotes.map((s) => s.trim()).filter(Boolean)
              : [];
            let successPatch: UpdateRequirementPatch | undefined;
            if (criticSucceeded && criticOut.objections.length > 0) {
              const freshReq = freshAfterCritic ?? req;
              successPatch = {
                phasePayload: {
                  ...freshReq.phasePayload,
                  pendingCriticObjections: {
                    critic: criticProfile.id,
                    candidateHeadSha: candidate.headSha,
                    candidateBaseSha: candidate.baseSha,
                    objections: criticOut.objections,
                  },
                },
              };
            }
            const criticEvents =
              trimmedCriticNotes.length > 0
                ? [
                    {
                      id: randomUUID(),
                      projectId: ctx.project.id,
                      requirementId: req.id,
                      type: 'quality.notes',
                      payload: {
                        role: 'critic',
                        modelId: criticProfile.id,
                        candidateHeadSha: candidate.headSha,
                        candidateBaseSha: candidate.baseSha,
                        notes: trimmedCriticNotes,
                      },
                    },
                  ]
                : [];
            deps.store.insertCall(
              {
                id: randomUUID(),
                projectId: ctx.project.id,
                requirementId: req.id,
                modelId: criticProfile.id,
                role: 'critic',
                round: criticRound,
                durationMs: criticRes.durationMs,
                invocations: criticRes.invocations ?? 1,
                ...(criticRes.costUsd !== undefined ? { costUsd: criticRes.costUsd } : {}),
                ...(criticRes.sessionId !== undefined ? { sessionId: criticRes.sessionId } : {}),
              },
              {
                releaseReservationIds: criticBudget.takeReservedIds(),
                ...(successPatch || criticEvents.length > 0
                  ? {
                      requirement: {
                        id: req.id,
                        expectedOwnerId: deps.ownerId,
                        patch: successPatch ?? {},
                        ...(criticEvents.length > 0 ? { events: criticEvents } : {}),
                      },
                    }
                  : {}),
              },
            );
          }
        } finally {
          criticTicket.dispose();
          criticBudget.release();
        }

        if (!ctx.stillOwns()) return 'blocked';
        const criticRes = criticOut.result;
        if (criticRes?.error === 'budget_exhausted') {
          const freshProj = deps.store.getProject(ctx.project.id)!;
          return ctx.blockWithEscalation(
            ctx.mainProfile.id,
            `Project call budget (${freshProj.config.callBudget}) reached before critic check on "${req.title}".${previousResult}`,
            buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
            'budget',
          );
        }

        if (!criticRes || !criticRes.ok || !criticRes.json) {
          const failureKind = criticOut.failureKind ?? classifyCallFailure(criticRes);
          const diag = formatFailureDiagnostic(criticRes);
          deps.store.insertEvent({
            id: randomUUID(),
            projectId: ctx.project.id,
            requirementId: req.id,
            type: `critic.${failureKind}`,
            payload: {
              critic: criticProfile.id,
              error: criticRes?.error ?? failureKind,
              diagnostic: diag,
              candidateHeadSha: candidate.headSha,
            },
          });
          const dispatched = deps.store.getRequirement(req.id)?.phasePayload.attemptedCritics ?? [];
          if (
            isRetryableInspectionFailure(failureKind) &&
            dispatched.includes(criticProfile.id) &&
            dispatched.length < 2
          ) {
            deps.onProgress?.(
              `[${req.title}] critic=${criticProfile.id} ${criticRes?.error ?? failureKind}; checking backup for ${candidate.headSha}`,
            );
            return 'continue';
          }
          return ctx.blockWithEscalation(
            criticProfile.id,
            formatCandidateEscalation({
              role: 'critic',
              modelId: criticProfile.id,
              candidateHeadSha: candidate.headSha,
              failureKind,
              ...(criticRes?.error !== undefined ? { error: criticRes.error } : {}),
              diagnostic: diag,
              ...(previousResult ? { previousSummary: previousResult } : {}),
            }),
            buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
          );
        }

        if (criticOut.objections.length === 0) {
          if (criticOut.nonBlockingNotes.length > 0) {
            deps.onProgress?.(
              `[${req.title}] critic=${criticProfile.id} passed (${criticOut.nonBlockingNotes.length} non-blocking note(s) recorded)`,
            );
          }
          criticAction = { action: 'ignore' };
        } else {
          objectionsToAdjudicate = criticOut.objections;
        }
      }

      if (objectionsToAdjudicate) {
        criticAction = await adjudicateCriticObjections(
          {
            store: deps.store,
            ownerId: deps.ownerId,
            runner: deps.runner,
            availability: deps.availability,
            profiles: deps.profiles,
            timeoutMs: deps.timeoutMs,
            hasCallBudget: deps.hasCallBudget,
            createBudgetScope: deps.createBudgetScope,
          },
          {
            projectId: ctx.project.id,
            req,
            ws: ctx.ws,
            candidateHeadSha: candidate.headSha,
            objections: objectionsToAdjudicate,
            contributors: [...contributors],
            contributorActualModels,
            allowed: pool,
            beginDispatch: ctx.beginDispatch,
            registerWorkspaceProcess: ctx.registerWorkspaceProcess,
            roundRef: () => ++ctx.round,
          },
        );
      } else {
        criticAction ??= { action: 'ignore' };
      }
    }

    if (criticAction.action === 'superseded') {
      return 'blocked';
    }
    if (!ctx.stillOwns()) return 'blocked';
    if (criticAction.action === 'aborted') {
      deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
      return 'blocked';
    }
    if (criticAction.action === 'budget_exhausted') {
      return ctx.blockWithEscalation(
        ctx.mainProfile.id,
        criticAction.reason,
        buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
        'budget',
      );
    }
    if (criticAction.action === 'unavailable') {
      return ctx.blockWithEscalation(
        ctx.mainProfile.id,
        criticAction.reason,
        buildTakeoverContext(ctx.ws.path),
      );
    }
    if (criticAction.action === 'interrupt') {
      deps.pauseProject(ctx.project.id);
      deps.onInterrupt?.(req.id, criticAction.reason ?? 'Interrupted by critic');
      return ctx.blockWithEscalation(
        ctx.mainProfile.id,
        `Critic triggered interrupt on "${req.title}": ${criticAction.reason ?? ''}`,
        buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
      );
    }
    if (criticAction.action === 'amend') {
      return returnForChanges(deps, req, {
        feedbackForWriter:
          criticAction.amendInstructions ??
          `挑刺发现了需要补充处理的风险，请在当前基础上修正：\n${criticAction.reason ?? ''}`,
      });
    }
  }

  if (!ctx.stillOwns()) return 'blocked';
  const latest = deps.store.getRequirement(req.id) ?? req;
  const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
    approvedCommit: candidate.headSha,
    approvedBase: candidate.baseSha,
    criticApprovedCommit: candidate.headSha,
    phase: 'publishing',
    phasePayload: {
      ...carryOverPayload(latest.phasePayload),
      candidateHeadSha: candidate.headSha,
      candidateBaseSha: candidate.baseSha,
    },
  });
  return ok ? 'continue' : 'blocked';
}

export async function stepPublishing(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  if (
    req.criticApprovedCommit &&
    req.approvedCommit === req.criticApprovedCommit &&
    (await deps.workspace.isMergedIntoWork(ctx.project.dir, req.criticApprovedCommit, req.id))
  ) {
    deps.store.updateRequirement(req.id, {
      status: 'done',
      phase: 'done',
      phasePayload: {},
      merged: true,
      claimedBy: null,
      claimedAt: null,
    });
    await cleanupPublishedWorkspace(deps, ctx.project, req, req.criticApprovedCommit, { workspace: ctx.ws });
    return 'done';
  }

  const expectedHead = req.approvedCommit ?? req.phasePayload.candidateHeadSha;
  const expectedBase = req.approvedBase ?? req.phasePayload.candidateBaseSha;
  const check = await verifyCheckpointCandidate(deps, ctx, req, expectedHead, expectedBase);
  if (!check.ok) return check.outcome;
  const { candidate } = check;

  const currentWriter = resolveWriterProfile(deps, ctx, req);

  if (ctx.runSignal.aborted || !deps.isProjectActive(ctx.project.id)) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }

  const merged = await deps.workspace.mergeWorkspace(ctx.ws, candidate.headSha, {
    expectedBase: candidate.baseSha,
    publish: (update) => deps.store.withActiveClaim(req.id, deps.ownerId, update),
  });
  if (merged.paused) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }
  if (merged.baseChanged) {
    if (!req.phasePayload.manualDraft && !(await ctx.prepareIntegratedCandidate())) return 'blocked';
    return returnForChanges(deps, req, {
      feedbackForWriter: '工作分支已更新，请核对改动并重新验证。',
    });
  }
  if (merged.dirtyAfterApproval) {
    return returnForChanges(deps, req, {
      feedbackForWriter:
        '检测到审阅期间工作区有新增修改（可能来自人工接管补充），请确认当前状态完整后输出报告以便重新验证合入。',
      event: {
        type: 'workspace.modified_during_review',
        payload: { previousCandidate: candidate.headSha },
      },
    });
  }
  if (!merged.merged) {
    return ctx.blockWithEscalation(
      ctx.mainProfile?.id ?? currentWriter?.id ?? 'system',
      `Merging "${req.title}" into ensem/work encountered a conflict`,
      buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
    );
  }

  deps.store.updateRequirement(req.id, {
    status: 'done',
    phase: 'done',
    phasePayload: {},
    merged: true,
    approvedCommit: candidate.headSha,
    criticApprovedCommit: candidate.headSha,
    claimedBy: null,
    claimedAt: null,
  });
  await cleanupPublishedWorkspace(deps, ctx.project, req, candidate.headSha, { workspace: ctx.ws });
  deps.onProgress?.(`[${req.title}] merged into ensem/work ✓`);
  return 'done';
}
