import { describe, expect, it } from 'vitest';
import { RPC_SUBPROTOCOL } from './protocol.ts';
import { isAllowedWsOrigin, selectWsSubprotocol, verifyWsHandshake } from './auth.ts';

describe('daemon WebSocket authentication & Origin allowlist', () => {
  const token = 'a'.repeat(64);

  it('allows loopback dev, file://, and ensem://app origins while rejecting untrusted or null origins', () => {
    for (const allowed of [
      'http://127.0.0.1:5173',
      'http://127.0.0.1',
      'http://localhost:3000',
      'http://localhost',
      'http://[::1]:5173',
      'file://',
      'ensem://app',
    ]) {
      expect(isAllowedWsOrigin(allowed)).toBe(true);
    }

    for (const untrusted of [
      '',
      'null',
      'https://evil.example',
      'http://evil.localhost:5173',
      'http://127.0.0.1.evil.com',
      'http://localhost@evil.com',
      'https://127.0.0.1:5173',
      'ws://127.0.0.1:47821',
    ]) {
      expect(isAllowedWsOrigin(untrusted)).toBe(false);
    }
  });

  it('accepts CLI Bearer header without Origin and rejects Bearer with untrusted Origin', () => {
    expect(
      verifyWsHandshake(
        { authorization: `Bearer ${token}`, url: '/' },
        token,
      ),
    ).toEqual({ ok: true });

    expect(
      verifyWsHandshake(
        { authorization: `Bearer ${'b'.repeat(64)}`, url: '/' },
        token,
      ),
    ).toEqual({ ok: false, code: 401, message: 'Unauthorized' });

    expect(
      verifyWsHandshake(
        { authorization: `Bearer ${token}`, origin: 'https://evil.example', url: '/' },
        token,
      ),
    ).toEqual({ ok: false, code: 403, message: 'Forbidden origin' });
  });

  it('accepts Sec-WebSocket-Protocol [ensem-rpc, token] with allowed Origin and rejects missing/untrusted Origin or query token', () => {
    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: `${RPC_SUBPROTOCOL}, ${token}`,
          origin: 'http://localhost:5173',
          url: '/',
        },
        token,
      ),
    ).toEqual({ ok: true });

    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: `${RPC_SUBPROTOCOL}, ${token}`,
          origin: 'file://',
          url: '/',
        },
        token,
      ),
    ).toEqual({ ok: true });

    // Missing Origin on browser subprotocol handshake is rejected.
    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: `${RPC_SUBPROTOCOL}, ${token}`,
          url: '/',
        },
        token,
      ),
    ).toEqual({ ok: false, code: 403, message: 'Forbidden origin' });

    // Untrusted Origin is rejected with 403 even when token matches.
    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: `${RPC_SUBPROTOCOL}, ${token}`,
          origin: 'https://evil.example',
          url: '/',
        },
        token,
      ),
    ).toEqual({ ok: false, code: 403, message: 'Forbidden origin' });

    // Wrong token or wrong subprotocol tuple is rejected with 401.
    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: `${RPC_SUBPROTOCOL}, wrong-token`,
          origin: 'http://127.0.0.1:5173',
          url: '/',
        },
        token,
      ),
    ).toEqual({ ok: false, code: 401, message: 'Unauthorized' });

    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: token,
          origin: 'http://127.0.0.1:5173',
          url: '/',
        },
        token,
      ),
    ).toEqual({ ok: false, code: 401, message: 'Unauthorized' });

    // Token leaked in URL query is always rejected.
    expect(
      verifyWsHandshake(
        {
          secWebSocketProtocol: `${RPC_SUBPROTOCOL}, ${token}`,
          origin: 'http://127.0.0.1:5173',
          url: `/?token=${token}`,
        },
        token,
      ),
    ).toEqual({ ok: false, code: 401, message: 'Token in URL query is forbidden' });
  });

  it('selectWsSubprotocol echoes only ensem-rpc and never echoes secret tokens', () => {
    expect(selectWsSubprotocol(new Set([RPC_SUBPROTOCOL, token]))).toBe(RPC_SUBPROTOCOL);
    expect(selectWsSubprotocol(new Set([token]))).toBe(false);
  });
});
