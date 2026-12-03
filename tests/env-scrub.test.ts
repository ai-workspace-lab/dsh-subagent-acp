import { describe, expect, it } from 'vitest'
import { buildScrubbedEnv, DENIED_ENV_KEYS, redactSecrets } from '../src/env-scrub.js'

describe('env-scrub', () => {
  it('strips VAULT_TOKEN, GITHUB_TOKEN, OWL_TEMP_CODE and all denied keys from child env', () => {
    const fakeParent: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      USER: 'tester',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TERM: 'xterm-256color',
      TMPDIR: '/tmp',
      SSL_CERT_FILE: '/etc/ssl/cert.pem',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/custom.pem',
      XDG_CONFIG_HOME: '/tmp/home/.config',
      GEMINI_API_KEY: 'must-not-forward-api-key',
      OPENAI_API_KEY: 'must-not-forward-openai-key',
      CODEX_API_KEY: 'must-not-forward-codex-key',
      DSH_INTERNAL_SECRET: 'should-be-stripped',
      UNRELATED_CUSTOM_VAR: 'should-not-leak',
      VAULT_TOKEN: 'hvs.secret-vault-token',
      VAULT_SECRET_ID: 'secret-id-123',
      GITHUB_TOKEN: 'ghp_1234567890abcdef123456',
      GH_TOKEN: 'gho_1234567890abcdef123456',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-key',
      AWS_SESSION_TOKEN: 'aws-session-token',
      CLOUDFLARE_API_TOKEN: 'cf-token-xyz',
      GITEA_TOKEN: 'gitea-token-xyz',
      GITLAB_TOKEN: 'glpat-xyz',
      OWL_TEMP_CODE: 'owl-code-999',
    }

    const scrubbed = buildScrubbedEnv(
      {
        SAFE_OVERRIDE: 'ok',
        VAULT_TOKEN: 'attempt-override-must-fail',
        GITHUB_TOKEN: 'attempt-override-must-fail',
        OWL_TEMP_CODE: 'attempt-override-must-fail',
      },
      fakeParent,
    )

    expect(scrubbed.PATH).toBe('/usr/bin:/bin')
    expect(scrubbed.HOME).toBe('/tmp/home')
    expect(scrubbed.XDG_CONFIG_HOME).toBe('/tmp/home/.config')
    expect(scrubbed.SSL_CERT_FILE).toBe('/etc/ssl/cert.pem')
    expect(scrubbed.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/custom.pem')
    expect(scrubbed.GEMINI_API_KEY).toBeUndefined()
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined()
    expect(scrubbed.CODEX_API_KEY).toBeUndefined()
    expect(scrubbed.SAFE_OVERRIDE).toBe('ok')
    expect(scrubbed.UNRELATED_CUSTOM_VAR).toBeUndefined()
    expect(scrubbed.DSH_INTERNAL_SECRET).toBeUndefined()

    for (const denied of DENIED_ENV_KEYS) {
      expect(scrubbed[denied]).toBeUndefined()
    }
  })

  it('redacts known secret formats, denied env values, and caller-provided secrets', () => {
    const fakeEnv: NodeJS.ProcessEnv = {
      VAULT_TOKEN: 'super-secret-vault-value',
      OWL_TEMP_CODE: 'owl-987654',
    }
    const raw = [
      'token=ghp_1234567890abcdefghij',
      'vault=super-secret-vault-value',
      'owl=owl-987654',
      'auth=Bearer abcdefghijklmnopqrstuvwxyz123456',
      'custom=my-custom-secret-token',
    ].join(' ')

    const redacted = redactSecrets(raw, ['my-custom-secret-token'], fakeEnv)
    expect(redacted).not.toContain('ghp_1234567890abcdefghij')
    expect(redacted).not.toContain('super-secret-vault-value')
    expect(redacted).not.toContain('owl-987654')
    expect(redacted).not.toContain('abcdefghijklmnopqrstuvwxyz123456')
    expect(redacted).not.toContain('my-custom-secret-token')
    expect(redacted).toContain('[REDACTED]')
  })
})
