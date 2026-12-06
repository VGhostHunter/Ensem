const MASK = '[REDACTED]';
const SECRET_KEY_SUFFIX = /(?:api[_-]?key|secret|access[_-]?key|private[_-]?key|password|passwd)$/i;
const TOKEN_KEY = /^(?:(?:auth|access|refresh|bearer|id|session|rpc|api|bot|gh|github|gitlab|slack|npm|hf|webhook|csrf|jwt|oauth|service|personal|admin|user|client)[_-]?)?token$/i;
const HEADER_KEY = /^(?:(?:proxy[-_])?authorization|(?:set[-_])?cookie)$/i;
const CONNECTION_KEY = /^database[_-]?url$/i;

// Consume each identifier from its actual start, then inspect its name. Testing
// a suffix from every position in a long identifier rescans the same text.
const KEY_VALUE_START = /(["'])([\w.-]+)\1\s*:\s*|(?<![\w."'-])([\w.-]+)[ \t]*[:=][ \t]*/g;
const VALUE_TOKEN = /"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[^\s,;&'"#}\])]+/y;
const HEADER_VALUE = /[^\r\n]+/y;
const PRIVATE_KEY_MARKER = /-----(BEGIN|END) [A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?-----/g;
export const PRIVATE_KEY_MARKER_MAX_LENGTH = 100;

function isSensitiveKey(key: string): boolean {
  return SECRET_KEY_SUFFIX.test(key) || TOKEN_KEY.test(key) || HEADER_KEY.test(key) || CONNECTION_KEY.test(key);
}

const TOKEN_PATTERNS: readonly [RegExp, string][] = [
  [/(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#@"'<>\\]+@/g, '$1[REDACTED]@'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g, '[REDACTED]'],
  [/\bya29\.[A-Za-z0-9._~-]{10,}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/\bnpm_[A-Za-z0-9]{16,}\b/g, '[REDACTED]'],
  [/\bglpat-[A-Za-z0-9_=-]{12,}\b/g, '[REDACTED]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/:=-]{8,}/gi, '$1[REDACTED]'],
];

export function redactPrivateKeyBlocks(input: string, open = false): { text: string; open: boolean } {
  let cursor = 0;
  let text = '';
  PRIVATE_KEY_MARKER.lastIndex = 0;
  for (const match of input.matchAll(PRIVATE_KEY_MARKER)) {
    if (match[1] === 'BEGIN') {
      if (!open) text += input.slice(cursor, match.index) + MASK;
      open = true;
    } else if (open) {
      open = false;
      cursor = match.index + match[0].length;
    }
  }
  return { text: open ? text : text + input.slice(cursor), open };
}

function isBenignOrRedactedScalar(rawValue: string): boolean {
  const isQuoted =
    rawValue.length >= 2 &&
    ((rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'")));

  if (isQuoted) {
    const inner = rawValue.slice(1, -1);
    return inner.length === 0 || inner === '[REDACTED]';
  }

  if (rawValue === '[REDACTED]') return true;
  if (rawValue.startsWith('{') || rawValue.startsWith('[')) return true;
  if (/^(?:true|false|null|undefined|~)$/i.test(rawValue)) return true;
  if (/^-?\d+(?:\.\d+)?$/.test(rawValue)) return true;
  if (/^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(rawValue)) return true;
  return false;
}

function formatRedactedValue(rawValue: string): string {
  if (rawValue.startsWith('"') && rawValue.endsWith('"')) return '"[REDACTED]"';
  if (rawValue.startsWith("'") && rawValue.endsWith("'")) return "'[REDACTED]'";
  return '[REDACTED]';
}

function redactKeyValues(input: string): string {
  KEY_VALUE_START.lastIndex = 0;
  let cursor = 0;
  let out = '';
  for (let match = KEY_VALUE_START.exec(input); match; match = KEY_VALUE_START.exec(input)) {
    const key = (match[2] ?? match[3]!).replace(/^--/, '');
    if (!isSensitiveKey(key)) continue;
    const start = KEY_VALUE_START.lastIndex;
    const first = input[start];
    const quoted = first === '"' || first === "'";
    const header = HEADER_KEY.test(key);
    const pattern = header && !quoted ? HEADER_VALUE : VALUE_TOKEN;
    pattern.lastIndex = start;
    const value = pattern.exec(input);
    if (!value) {
      if (quoted) {
        // A log can end mid-value. Keep the opening quote without publishing
        // the partial credential when there is no closing quote to match.
        HEADER_VALUE.lastIndex = start;
        HEADER_VALUE.exec(input);
        out += input.slice(cursor, start) + first + MASK;
        cursor = HEADER_VALUE.lastIndex;
        KEY_VALUE_START.lastIndex = cursor;
      }
      continue;
    }
    if (!header && isBenignOrRedactedScalar(value[0])) continue;
    const raw = value[0];
    // Preserve the scheme in header diagnostics and the quotes in structured text.
    const scheme = header && !quoted ? /^(?:Basic|Bearer)[ \t]+/i.exec(raw)?.[0] ?? '' : '';
    if (scheme && raw.slice(scheme.length) === MASK) continue;
    out += input.slice(cursor, start) + scheme + formatRedactedValue(raw);
    cursor = pattern.lastIndex;
    KEY_VALUE_START.lastIndex = cursor;
  }
  return out + input.slice(cursor);
}

export function redactSecrets(input: string): string {
  let out = redactPrivateKeyBlocks(input).text;
  for (const [re, replacement] of TOKEN_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return redactKeyValues(out);
}

export function redactUnknown<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) {
        if (typeof val === 'string' && val.length > 0 && isSensitiveKey(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = redactUnknown(val);
        }
      }
      return out as T;
    }
  }
  return value;
}
