import type { ModelProfile } from './types.ts';

function shellQuote(text: string) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

export function formatNativeTakeoverCommand(
  profile: Pick<ModelProfile, 'channel'>,
  wsPath: string,
  sessionId?: string,
): string {
  const quotedDir = /^[a-zA-Z0-9/._ -]+$/.test(wsPath) ? JSON.stringify(wsPath) : shellQuote(wsPath);
  const session = sessionId && (/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(sessionId) ? sessionId : shellQuote(sessionId));
  switch (profile.channel) {
    case 'claude':
      return sessionId
        ? `cd ${quotedDir} && claude --resume ${session}`
        : `cd ${quotedDir} && claude`;
    case 'codex':
      return sessionId
        ? `cd ${quotedDir} && codex resume ${session}`
        : `cd ${quotedDir} && codex`;
    case 'agy':
      return sessionId
        ? `cd ${quotedDir} && agy --conversation ${session}`
        : `cd ${quotedDir} && agy`;
    case 'dsh':
      return sessionId
        ? `cd ${quotedDir} && dsh --session-id ${session}`
        : `cd ${quotedDir} && dsh`;
  }
}
