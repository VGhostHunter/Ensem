const MODEL_STYLES: ReadonlyArray<[RegExp, string, string, string]> = [
  [/^(?:system|后台)$/i, 'cx', 'BG', '后台'],
  [/sonnet/i, 'cs', 'CS', 'Claude Sonnet'],
  [/haiku/i, 'ch', 'CH', 'Claude Haiku'],
  [/opus/i, 'cx', 'OP', 'Claude Opus'],
  [/gemini.*flash/i, 'gf', 'GF', 'Gemini Flash'],
  [/gemini/i, 'gp', 'GP', 'Gemini Pro'],
  [/deepseek/i, 'ds', 'DS', 'DeepSeek'],
  [/codex/i, 'cx', 'CX', 'Codex'],
  [/gpt|openai/i, 'ot', 'GP', 'GPT'],
];

export function avatarClass(modelId: string): string {
  return MODEL_STYLES.find(([pattern]) => pattern.test(modelId))?.[1] ?? 'unknown';
}

export function avatarText(modelId: string): string {
  const known = MODEL_STYLES.find(([pattern]) => pattern.test(modelId));
  if (known) return known[2];
  return modelId.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?';
}

const SHORT_LABELS: Record<string, string> = {
  system: '后台', claude: 'Claude', 'claude-opus': 'Claude Opus', 'claude-sonnet': 'Claude Sonnet',
  'claude-haiku': 'Claude Haiku', 'gemini-flash': 'Gemini Flash', 'gemini-pro': 'Gemini Pro',
  'gpt-codex': 'Codex', codex: 'Codex', deepseek: 'DeepSeek',
};

export function modelLabel(modelId: string): string {
  if (SHORT_LABELS[modelId]) return SHORT_LABELS[modelId];
  return modelId.replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/[_-]/g, ' ')
    .replace(/\b(claude|opus|sonnet|haiku|gemini|flash|pro|codex|deepseek)\b/gi, word => word[0]!.toUpperCase() + word.slice(1))
    .replace(/^./, letter => letter.toUpperCase());
}

export function ModelAvatar({ modelId, size = 26, dim = false, label }: { modelId: string; size?: number; dim?: boolean; label?: string }) {
  return (
    <span
      className={`av ${avatarClass(modelId)}${dim ? ' dim' : ''}`}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size / 3)) }}
      title={modelId}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'img' : undefined}
    >
      {avatarText(modelId)}
    </span>
  );
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '—';
}
