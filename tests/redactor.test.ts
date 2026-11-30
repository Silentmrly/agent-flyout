import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/main/security/redactor';

describe('Secret Redactor', () => {
  it('masks .env entries, API keys, and Bearer tokens while leaving code intact', () => {
    const sample = [
      `ANTHROPIC_API_KEY=${'sk-ant-' + 'api03-abcdef1234567890XYZ'}`,
      `OPENAI_API_KEY="${'sk-proj-' + '1234567890abcdef123456'}"`,
      `GOOGLE_KEY=${'AIza' + 'SyA1234567890abcdefghijklmnopqrstuvwx'}`,
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
      'const port = 47831; // normal code line must stay untouched'
    ].join('\n');

    const res = redactSecrets(sample);
    expect(res.redactedCount).toBeGreaterThanOrEqual(4);
    expect(res.sanitizedText).not.toContain('sk-ant-' + 'api03');
    expect(res.sanitizedText).not.toContain('sk-proj-' + '123456');
    expect(res.sanitizedText).not.toContain('AIza' + 'SyA12345');
    expect(res.sanitizedText).not.toContain('eyJhbGciOi');
    expect(res.sanitizedText).toContain('const port = 47831; // normal code line must stay untouched');
  });
});
