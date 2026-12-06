import { timingSafeEqual } from 'node:crypto';
import { RPC_SUBPROTOCOL } from './protocol.ts';

const STATIC_ALLOWED_ORIGINS = new Set(['file://', 'ensem://app']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isAllowedWsOrigin(
  origin: string,
  extraAllowedOrigins?: readonly string[],
): boolean {
  if (!origin || origin === 'null') return false;
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return true;
  if (extraAllowedOrigins?.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === 'http:' &&
      parsed.origin === origin &&
      LOOPBACK_HOSTS.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function safeEqual(candidate: string, expected: Buffer): boolean {
  const actual = Buffer.from(candidate, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface WsHandshakeInput {
  authorization?: string | undefined;
  secWebSocketProtocol?: string | undefined;
  origin?: string | undefined;
  url?: string | undefined;
}

export type WsHandshakeVerdict =
  | { ok: true }
  | { ok: false; code: 401 | 403; message: string };

export function verifyWsHandshake(
  input: WsHandshakeInput,
  token: string,
  extraAllowedOrigins?: readonly string[],
): WsHandshakeVerdict {
  if (!token) {
    return { ok: false, code: 401, message: 'Unauthorized' };
  }
  try {
    const parsedUrl = new URL(input.url ?? '/', 'http://127.0.0.1');
    if (parsedUrl.searchParams.has('token')) {
      return { ok: false, code: 401, message: 'Token in URL query is forbidden' };
    }
  } catch {
    return { ok: false, code: 401, message: 'Unauthorized' };
  }

  if (input.origin !== undefined && !isAllowedWsOrigin(input.origin, extraAllowedOrigins)) {
    return { ok: false, code: 403, message: 'Forbidden origin' };
  }

  if (input.authorization !== undefined) {
    const expectedBearer = Buffer.from('Bearer ' + token, 'utf8');
    return safeEqual(input.authorization, expectedBearer)
      ? { ok: true }
      : { ok: false, code: 401, message: 'Unauthorized' };
  }

  if (input.secWebSocketProtocol !== undefined) {
    if (input.origin === undefined) {
      return { ok: false, code: 403, message: 'Forbidden origin' };
    }
    const protocols = input.secWebSocketProtocol
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (protocols.length !== 2 || protocols[0] !== RPC_SUBPROTOCOL) {
      return { ok: false, code: 401, message: 'Unauthorized' };
    }
    const expectedToken = Buffer.from(token, 'utf8');
    return safeEqual(protocols[1]!, expectedToken)
      ? { ok: true }
      : { ok: false, code: 401, message: 'Unauthorized' };
  }

  return { ok: false, code: 401, message: 'Unauthorized' };
}

export function selectWsSubprotocol(protocols: ReadonlySet<string>): string | false {
  return protocols.has(RPC_SUBPROTOCOL) ? RPC_SUBPROTOCOL : false;
}
