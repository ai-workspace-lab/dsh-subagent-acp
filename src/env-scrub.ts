/**
 * Environment scrubbing & secret redaction utilities for ACP child processes.
 */

export const DENIED_ENV_KEYS = [
  'VAULT_TOKEN',
  'VAULT_SECRET_ID',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'GITEA_TOKEN',
  'GITLAB_TOKEN',
  'OWL_TEMP_CODE',
] as const

const DENIED_ENV_SET = new Set<string>(DENIED_ENV_KEYS.map((k) => k.toUpperCase()))

const ALLOWLIST_EXACT = new Set<string>([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  // Engine-specific non-admin auth/config (never on deny list)
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_HOME',
  'CODEX_API_KEY',
])

const ALLOWLIST_PREFIXES = ['XDG_', 'LC_'] as const

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bhvs\.[A-Za-z0-9._-]{12,}\b/g,
  /\bsk-[A-Za-z0-9._-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*\b/gi,
]

export function isDeniedEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (DENIED_ENV_SET.has(upper)) return true
  if (upper.startsWith('DSH_')) return true
  return false
}

export function isAllowedParentEnvKey(key: string): boolean {
  if (isDeniedEnvKey(key)) return false
  if (ALLOWLIST_EXACT.has(key)) return true
  return ALLOWLIST_PREFIXES.some((prefix) => key.startsWith(prefix))
}

/**
 * Build a scrubbed child environment starting from an explicit allowlist of
 * `sourceEnv` (defaulting to `process.env`) and always stripping denied tokens.
 */
export function buildScrubbedEnv(
  extraEnv?: Record<string, string | undefined>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {}

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue
    if (isAllowedParentEnvKey(key)) {
      result[key] = value
    }
  }

  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (isDeniedEnvKey(key)) {
        delete result[key]
        continue
      }
      if (value === undefined) {
        delete result[key]
      } else {
        result[key] = value
      }
    }
  }

  for (const denied of DENIED_ENV_KEYS) {
    delete result[denied]
  }

  return result
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redact known secret patterns, denied environment values, and caller-supplied
 * secret strings from diagnostic or output text.
 */
export function redactSecrets(
  text: string,
  extraSecrets: readonly string[] = [],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): string {
  if (!text) return text
  let out = text

  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }

  const literals = new Set<string>()
  for (const key of DENIED_ENV_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length >= 6) {
      literals.add(val)
    }
  }
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      literals.add(secret)
    }
  }

  for (const secret of literals) {
    out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
  }

  return out
}
