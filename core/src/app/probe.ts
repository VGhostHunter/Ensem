import { execFile } from 'node:child_process';
import type { Channel, ModelProfile } from '@ensem/shared';
import { channelEnvironment } from '../agents/channel-env.ts';
import { AGY_HEADLESS_ENV } from '../agents/channels/agy.ts';
import { CLAUDE_HEADLESS_ENV } from '../agents/channels/claude.ts';
import type { Availability } from '../models/availability.ts';
import type { ProbeCommandSpec, ProbeExecutor } from './types.ts';

export type ProbeMode = 'auth_verified' | 'binary_only';
type ProbeOutcome = 'up' | 'not_installed' | 'not_logged_in' | 'transient_error';

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const AGY_USAGE_PROBE_TIMEOUT_MS = 15_000;
const TRANSIENT_PROBE_BACKOFF_MS = 15_000;

const AGY_AUTH_ERROR_RE =
  /authentication required|authentication failed|please visit the url to log in|please sign in|not logged in|unauthenticated|\b401\b/i;

export function probeModeOf(channel: Channel): ProbeMode {
  return channel === 'dsh' ? 'binary_only' : 'auth_verified';
}

export function buildProbeCommand(channel: Channel): ProbeCommandSpec {
  switch (channel) {
    case 'claude':
      return { cmd: 'claude', args: ['auth', 'status'], env: { ...CLAUDE_HEADLESS_ENV } };
    case 'codex':
      return { cmd: 'codex', args: ['login', 'status'] };
    case 'agy':
      return {
        cmd: 'agy',
        args: ['-p', '/usage', '--output-format', 'json'],
        env: { ...AGY_HEADLESS_ENV },
        timeoutMs: AGY_USAGE_PROBE_TIMEOUT_MS,
      };
    case 'dsh':
      return { cmd: 'dsh', args: ['--version'] };
  }
}

export const defaultExecProbe: ProbeExecutor = (spec) =>
  new Promise((done) => {
    execFile(
      spec.cmd,
      spec.args,
      {
        timeout: spec.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        env: channelEnvironment(spec.cmd, process.env, spec.env),
      },
      (err, stdout, stderr) => {
        if (!err) {
          done({ ok: true, out: `${stdout}\n${stderr}`.trim() });
          return;
        }
        const code = (err as NodeJS.ErrnoException).code;
        done({ ok: false, out: code === 'ENOENT' ? 'ENOENT' : `${stdout}\n${stderr}`.trim() });
      },
    );
  });

function classifyAgyJsonPayload(
  obj: Record<string, unknown>,
  rawOut: string,
): ProbeOutcome | undefined {
  const status = typeof obj.status === 'string' ? obj.status : undefined;
  if (obj.is_error === true || (status !== undefined && status !== 'SUCCESS')) {
    const detail = `${typeof obj.error === 'string' ? obj.error : ''}\n${typeof obj.response === 'string' ? obj.response : ''}\n${rawOut}`;
    return AGY_AUTH_ERROR_RE.test(detail) ? 'not_logged_in' : 'transient_error';
  }
  return undefined;
}

function classifyAgyProbe(r: { ok: boolean; out: string }): ProbeOutcome {
  if (AGY_AUTH_ERROR_RE.test(r.out)) return 'not_logged_in';

  const trimmed = r.out.trim();
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(braceStart, braceEnd + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const outcome = classifyAgyJsonPayload(parsed as Record<string, unknown>, r.out);
        if (outcome) return outcome;
        return r.ok ? 'up' : 'transient_error';
      }
    } catch {
      // Fall back to line-by-line JSON parsing when stdout/stderr contains multiple lines or diagnostics.
    }

    for (const line of trimmed.slice(braceStart).split('\n')) {
      const candidate = line.trim();
      if (!candidate.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const outcome = classifyAgyJsonPayload(parsed as Record<string, unknown>, r.out);
          if (outcome) return outcome;
        }
      } catch {
        // Ignore non-JSON diagnostic lines and fall through to exit status check.
      }
    }
  }

  return r.ok ? 'up' : 'transient_error';
}

function classifyProbeOutcome(
  channel: Channel,
  r: { ok: boolean; out: string },
): ProbeOutcome {
  if (r.out === 'ENOENT') return 'not_installed';
  if (channel === 'claude') {
    if (!r.ok || /"loggedIn"\s*:\s*false/i.test(r.out)) return 'not_logged_in';
    return 'up';
  }
  if (channel === 'agy') {
    return classifyAgyProbe(r);
  }
  return r.ok ? 'up' : 'not_logged_in';
}

function applyChannelOutcomes(
  profiles: readonly ModelProfile[],
  outcomes: ReadonlyMap<Channel, ProbeOutcome>,
  avail: Availability,
  resetAuthErrors: boolean,
): void {
  for (const p of profiles) {
    const st = outcomes.get(p.channel);
    if (!st || st === 'transient_error') continue;
    if (st === 'not_installed' || st === 'not_logged_in') {
      avail.markDown(p.id, st);
    } else if (st === 'up') {
      const cur = avail.statusOf(p.id);
      const mode = probeModeOf(p.channel);
      if (
        !cur.up &&
        (cur.reason === 'not_installed' ||
          ((mode === 'auth_verified' || resetAuthErrors) && cur.reason === 'not_logged_in'))
      ) {
        avail.clear(p.id);
      }
    }
  }
}

export async function probeChannelAvailability(
  profiles: readonly ModelProfile[],
  avail: Availability,
  execProbe: ProbeExecutor = defaultExecProbe,
  opts?: { resetAuthErrors?: boolean },
): Promise<void> {
  const uniqueChannels = [...new Set(profiles.map((p) => p.channel))];
  const checked = new Map<Channel, ProbeOutcome>();

  await Promise.all(
    uniqueChannels.map(async (channel) => {
      const spec = buildProbeCommand(channel);
      const res = await execProbe(spec);
      checked.set(channel, classifyProbeOutcome(channel, res));
    }),
  );

  applyChannelOutcomes(profiles, checked, avail, Boolean(opts?.resetAuthErrors));
}

export class ChannelProbeCoordinator {
  readonly #allProfiles: readonly ModelProfile[];
  readonly #avail: Availability;
  readonly #execProbe: ProbeExecutor;
  readonly #ttlMs: number;
  readonly #probedAt = new Map<Channel, number>();
  readonly #transientBackoffUntil = new Map<Channel, number>();
  readonly #inFlight = new Map<Channel, Promise<ProbeOutcome>>();

  constructor(opts: {
    profiles: readonly ModelProfile[];
    availability: Availability;
    execProbe?: ProbeExecutor;
    ttlMs: number;
  }) {
    this.#allProfiles = opts.profiles;
    this.#avail = opts.availability;
    this.#execProbe = opts.execProbe ?? defaultExecProbe;
    this.#ttlMs = opts.ttlMs;
  }

  invalidate(channel?: Channel): void {
    if (channel === undefined) {
      this.#probedAt.clear();
      this.#transientBackoffUntil.clear();
      return;
    }
    this.#probedAt.delete(channel);
    this.#transientBackoffUntil.delete(channel);
  }

  async probeForProfiles(
    requested: readonly ModelProfile[],
    opts?: { force?: boolean; resetAuthErrors?: boolean },
  ): Promise<void> {
    const force = Boolean(opts?.force) || Boolean(opts?.resetAuthErrors);
    const now = Date.now();
    const channelsToProbe = [...new Set(requested.map((p) => p.channel))].filter((ch) => {
      if (force || this.#ttlMs <= 0) return true;
      const backoffUntil = this.#transientBackoffUntil.get(ch);
      if (backoffUntil !== undefined && now < backoffUntil) return false;
      const last = this.#probedAt.get(ch);
      return last === undefined || now - last >= this.#ttlMs;
    });
    if (channelsToProbe.length === 0) return;

    const outcomes = new Map<Channel, ProbeOutcome>();
    await Promise.all(
      channelsToProbe.map(async (channel) => {
        let task = !force ? this.#inFlight.get(channel) : undefined;
        if (!task) {
          const spec = buildProbeCommand(channel);
          const launched = this.#execProbe(spec)
            .then((res) => classifyProbeOutcome(channel, res))
            .finally(() => {
              if (this.#inFlight.get(channel) === launched) {
                this.#inFlight.delete(channel);
              }
            });
          this.#inFlight.set(channel, launched);
          task = launched;
        }
        outcomes.set(channel, await task);
      }),
    );

    const doneAt = Date.now();
    for (const channel of channelsToProbe) {
      if (outcomes.get(channel) === 'transient_error') {
        if (this.#ttlMs > 0) {
          this.#transientBackoffUntil.set(
            channel,
            doneAt + Math.min(this.#ttlMs, TRANSIENT_PROBE_BACKOFF_MS),
          );
        }
      } else {
        this.#transientBackoffUntil.delete(channel);
        this.#probedAt.set(channel, doneAt);
      }
    }

    applyChannelOutcomes(this.#allProfiles, outcomes, this.#avail, Boolean(opts?.resetAuthErrors));
  }
}
