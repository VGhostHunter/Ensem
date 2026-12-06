import type { Channel } from '@ensem/shared';

const common = [
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR', 'TERM', 'SSH_AUTH_SOCK', 'SECURITYSESSIONID', '__CF_USER_TEXT_ENCODING',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
];
const authentication: Record<Channel, readonly string[]> = {
  agy: ['AGY_HOME', 'ANTIGRAVITY_HOME', 'AGY_CLI_DISABLE_AUTO_UPDATE'],
  claude: [
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  ],
  codex: ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  dsh: ['DSH_HOME', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'],
};

export function channelEnvironment(
  channel: Channel,
  source: NodeJS.ProcessEnv = process.env,
  overrides?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  // The parent environment is filtered. Explicit flags come from the built-in
  // adapter and also cover deliberately supervised Electron-as-Node commands.
  const env: NodeJS.ProcessEnv = { ...overrides };
  const input = { ...source, ...overrides };
  for (const key of [...common, ...authentication[channel]]) {
    if (input[key] !== undefined) env[key] = input[key];
  }
  if (channel !== 'dsh') {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
      const lower = key.toLowerCase();
      const value = input[lower] || input[key];
      if (value) env[lower] = env[key] = value;
    }
  }
  if (channel === 'agy') {
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI']) {
      delete env[key];
    }
  }
  const exceptions = [input.NO_PROXY, input.no_proxy, '127.0.0.1', 'localhost', '::1'].join(',').split(',');
  env.NO_PROXY = env.no_proxy = [...new Set(exceptions.map(item => item.trim()).filter(Boolean))].join(',');
  return env;
}
