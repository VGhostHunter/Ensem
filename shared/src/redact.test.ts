import { describe, expect, it } from 'vitest';
import { redactSecrets, redactUnknown } from './redact.ts';

describe('redactSecrets and redactUnknown security audit coverage', () => {
  it('masks credentials in service tokens, URL userinfo, and authorization and cookie headers', () => {
    const secret = 'fixtureCredential0123456789';
    const basic = Buffer.from('fixture:' + secret).toString('base64');
    const text = [
      `payment sk_live_${secret}`,
      `oauth ya29.${secret}`,
      `fatal: https://fixture:${secret}@example.invalid/repo`,
      `Authorization: Basic ${basic}`,
      `Cookie: fixture=${secret}; second=${secret}`,
      `DATABASE_URL=postgres://fixture:${secret}@example.invalid/db`,
      `AWS_SECRET_ACCESS_KEY=${secret}`,
      'next line',
    ].join('\n');
    const masked = redactSecrets(text);
    expect(masked).not.toContain(secret);
    expect(masked).not.toContain(basic);
    expect(masked).toContain('@example.invalid/repo');
    expect(masked).toContain('next line');
    expect(redactSecrets(masked)).toBe(masked);
    expect(redactUnknown({ cookie: 'fixture=' + secret, databaseUrl: 'postgres://fixture:' + secret + '@example.invalid/db' }))
      .toEqual({ cookie: '[REDACTED]', databaseUrl: '[REDACTED]' });
  });

  it('handles a long log identifier and still masks a named credential afterward', () => {
    const identifier = 'project-component-'.repeat(1_024);
    expect(redactSecrets(identifier + '\ncustom_api_key=fixture')).toBe(identifier + '\ncustom_api_key=[REDACTED]');
  });

  it('masks a partial quoted credential when output ends before the closing quote', () => {
    const output = redactSecrets('status ok\npassword="fixture');
    expect(output).toBe('status ok\npassword="[REDACTED]');
    expect(redactSecrets(output)).toBe(output);
  });
  it('redacts Gemini AIza, GitHub gho_/ghs_/ghu_/ghr_, Slack xox*, AWS ASIA, JWT, npm_, and glpat- tokens', () => {
    // Construct synthetic fixture tokens at runtime so static secret scanners do not flag test literals.
    const samples = [
      ['gemini', ['AIza', 'SyD-9k8L7m6N5p4Q3r2S1t0U9v8W7x6Y5z4'].join('')],
      ['gh-oauth', ['gho', '1234567890abcdefghijklmnop'].join('_')],
      ['gh-server', ['ghs', '1234567890abcdefghijklmnop'].join('_')],
      ['gh-user', ['ghu', '1234567890abcdefghijklmnop'].join('_')],
      ['gh-refresh', ['ghr', '1234567890abcdefghijklmnop'].join('_')],
      ['slack-bot', ['xoxb', '123456789012', '987654321098', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-')],
      ['slack-user', ['xoxp', '123456789012', '987654321098', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-')],
      ['aws-sts', ['ASIA', 'IOSFODNN7EXAMPLE'].join('')],
      [
        'jwt',
        [
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
          'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ',
          'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
        ].join('.'),
      ],
      ['npm', ['npm', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_')],
      ['gitlab', ['glpat', '1234567890abcdefghij'].join('-')],
    ] as const;

    for (const [label, secret] of samples) {
      const redacted = redactSecrets(`Leak [${label}]: ${secret} end`);
      expect(redacted, `failed to redact ${label}`).not.toContain(secret);
      expect(redacted, `missing [REDACTED] for ${label}`).toContain('[REDACTED]');
    }
  });

  it('redacts JSON/YAML colon key-value secrets and sensitive object keys in redactUnknown without clobbering token counts', () => {
    const jsonLog = JSON.stringify({
      api_key: 'plain-unprefixed-gemini-secret-value',
      clientSecret: 'my-oauth-client-secret-999',
      access_token: 'opaque-token-without-prefix-888',
      password: 'correct-horse-battery-staple',
      input_tokens: 7344,
      outputTokens: 256,
    });
    const scrubbedJson = redactSecrets(jsonLog);
    expect(scrubbedJson).not.toContain('plain-unprefixed-gemini-secret-value');
    expect(scrubbedJson).not.toContain('my-oauth-client-secret-999');
    expect(scrubbedJson).not.toContain('opaque-token-without-prefix-888');
    expect(scrubbedJson).not.toContain('correct-horse-battery-staple');
    expect(scrubbedJson).toContain('"input_tokens":7344');
    expect(scrubbedJson).toContain('"outputTokens":256');

    const yamlSnippet = '  api_key: unprefixed_yaml_secret_12345\n  model: gemini-2.5-pro-high\n';
    const scrubbedYaml = redactSecrets(yamlSnippet);
    expect(scrubbedYaml).not.toContain('unprefixed_yaml_secret_12345');
    expect(scrubbedYaml).toContain('gemini-2.5-pro-high');

    const structured = redactUnknown({
      title: 'Safe summary',
      apiKey: 'raw-unprefixed-key-abc123',
      nested: {
        rpcToken: '64charhextoken00112233445566778899aabbccddeeff',
        password: 'super-secret-password',
        maxOutputTokens: 32000,
        roleTag: 'main',
      },
    });
    expect(structured).toEqual({
      title: 'Safe summary',
      apiKey: '[REDACTED]',
      nested: {
        rpcToken: '[REDACTED]',
        password: '[REDACTED]',
        maxOutputTokens: 32000,
        roleTag: 'main',
      },
    });
  });

  it('redacts unquoted secrets starting with digits or boolean/null prefixes, URL/CLI key=value pairs, and escaped JSON quotes while remaining idempotent', () => {
    const trickyCases = [
      ['telegram-bot-token', 'token: 123456789:ABCdefGHIjklMNOpqrs', '123456789:ABCdefGHIjklMNOpqrs'],
      ['digit-leading-uuid', 'api_key: 12345678-abcd-efgh-ijkl-1234567890ab', '12345678-abcd-efgh-ijkl-1234567890ab'],
      ['boolean-prefix', 'api_key: true-secret-value', 'true-secret-value'],
      ['null-prefix', 'client_secret: null_prefixed_secret_99', 'null_prefixed_secret_99'],
      ['query-param', 'GET https://example.com/v1?api_key=12345678-abcd-secret&limit=20', '12345678-abcd-secret'],
      ['cli-flag', 'curl --rpc-token=99887766:aabbccdd http://localhost', '99887766:aabbccdd'],
      ['escaped-json', '{"client_secret":"sec\\"ret\\"val"}', 'sec\\"ret\\"val'],
    ] as const;

    for (const [label, input, rawSecret] of trickyCases) {
      const once = redactSecrets(input);
      expect(once, `failed to redact ${label}`).not.toContain(rawSecret);
      expect(once, `missing [REDACTED] for ${label}`).toContain('[REDACTED]');
      // Strictly idempotent on repeated redaction passes
      expect(redactSecrets(once), `not idempotent for ${label}`).toBe(once);
    }

    // Escaped-quote JSON stays valid parseable JSON after redaction
    expect(JSON.parse(redactSecrets('{"client_secret":"sec\\"ret\\"val","ok":true}'))).toEqual({
      client_secret: '[REDACTED]',
      ok: true,
    });

    // Benign scalars, token counts, env placeholders, and empty strings are preserved untouched
    const benign = [
      'api_key: null',
      'token: false',
      'secret: 0',
      'input_tokens: 7344',
      'MAX_TOKENS=4096',
      'api_key: $OPENAI_API_KEY',
      'api_key: ""',
    ].join('\n');
    expect(redactSecrets(benign)).toBe(benign);
  });
});
