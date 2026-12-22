export interface RedactionResult {
  sanitizedText: string;
  redactedCount: number;
}

const SECRET_PATTERNS: Array<{ regex: RegExp; replacer: string | ((...args: string[]) => string) }> = [
  // PEM private key blocks
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacer: '[REDACTED_PRIVATE_KEY]'
  },
  // Anthropic keys
  {
    regex: /\bsk-ant-[a-zA-Z0-9_-]{16,}\b/g,
    replacer: '[REDACTED_ANTHROPIC_KEY]'
  },
  // OpenAI project/service/standard keys
  {
    regex: /\bsk-(?:proj|svcacct|live|test)-[a-zA-Z0-9_-]{16,}\b/g,
    replacer: '[REDACTED_OPENAI_KEY]'
  },
  {
    regex: /\bsk-[a-zA-Z0-9]{24,}\b/g,
    replacer: '[REDACTED_API_KEY]'
  },
  // Google API keys
  {
    regex: /\bAIza[0-9A-Za-z_-]{35,}\b/g,
    replacer: '[REDACTED_GOOGLE_KEY]'
  },
  // GitHub tokens
  {
    regex: /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/g,
    replacer: '[REDACTED_GITHUB_TOKEN]'
  },
  // AWS access key ids, Slack, npm, Hugging Face
  { regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacer: '[REDACTED_AWS_KEY]' },
  { regex: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, replacer: '[REDACTED_SLACK_TOKEN]' },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, replacer: '[REDACTED_GITHUB_TOKEN]' },
  { regex: /\bnpm_[A-Za-z0-9]{30,}\b/g, replacer: '[REDACTED_NPM_TOKEN]' },
  { regex: /\bhf_[A-Za-z0-9]{30,}\b/g, replacer: '[REDACTED_HF_TOKEN]' },
  // JSON web tokens
  { regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacer: '[REDACTED_JWT]' },
  // user:password@ inside URLs
  {
    regex: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{3,})(@)/gi,
    replacer: (_m: string, head: string, _pw: string, at: string) => `${head}[REDACTED]${at}`
  },
  // Bearer / Basic auth headers
  {
    regex: /(\bAuthorization\s*[:=]\s*["']?(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replacer: (_m: string, prefix: string) => `${prefix}[REDACTED_TOKEN]`
  },
  {
    regex: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{20,})\b/g,
    replacer: (_m: string, prefix: string) => `${prefix}[REDACTED_TOKEN]`
  },
  // .env style sensitive assignments
  {
    regex: /^([ \t]*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|CSRF_TOKEN|CLIENT_SECRET|_KEY|_SECRET|_TOKEN)\s*=\s*)(["']?)([^"'\r\n#]+)\2/gm,
    replacer: (_m: string, lhs: string, quote: string, val: string) => {
      if (val.trim().startsWith('[REDACTED')) return `${lhs}${quote}${val}${quote}`;
      return `${lhs}${quote}[REDACTED_SECRET]${quote}`;
    }
  }
];

export function redactSecrets(input: string): RedactionResult {
  if (!input) return { sanitizedText: '', redactedCount: 0 };
  let text = input;
  let redactedCount = 0;

  for (const rule of SECRET_PATTERNS) {
    text = text.replace(rule.regex, (...args) => {
      const full = args[0] as string;
      const replacement =
        typeof rule.replacer === 'function' ? rule.replacer(...(args as string[])) : rule.replacer;
      if (replacement !== full) {
        redactedCount += 1;
      }
      return replacement;
    });
  }

  return {
    sanitizedText: text,
    redactedCount
  };
}
