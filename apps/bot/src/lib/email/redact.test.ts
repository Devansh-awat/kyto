import { describe, expect, it } from 'bun:test';
import {
  emailRedactor,
  isGuardedSender,
  redactEmailResult,
  redactSecrets,
} from './redact';

describe('redactSecrets', () => {
  it('redacts hyphenated codes after a label (Slack sends XXX-XXX)', () => {
    // This exact email leaked a real one-time code before the fix.
    const mail =
      'Hi Kyto, use the link below to log in. Your login code is 393-403.\nhttps://hackclub.slack.com/magic-link/abcdef';
    const { redactions, text } = redactSecrets(mail);
    expect(redactions).toBeGreaterThanOrEqual(2);
    expect(text).not.toContain('393-403');
    expect(text).not.toContain('393');
    expect(text).toContain('[redacted: possible auth code]');
    expect(text).not.toMatch(/https?:\/\//u);
  });

  it('redacts a code that comes before its label (a subject line)', () => {
    // This exact subject leaked a live code into a non-owner's turn.
    for (const subject of [
      '600-162 is your Hack Club login code',
      '84213 is your verification code',
      'G-482915 is your Google verification code',
    ]) {
      const { redactions, text } = redactSecrets(subject);
      expect(redactions).toBe(1);
      expect(text).toContain('[redacted: possible auth code]');
      expect(text).not.toMatch(/\d{3}/u);
    }
  });

  it('redacts a bare hyphenated code on its own line', () => {
    const mail = 'Enter this code:\n\n482-915\n\nThanks!';
    const { redactions, text } = redactSecrets(mail);
    expect(redactions).toBe(1);
    expect(text).toBe(
      'Enter this code:\n\n[redacted: possible auth code]\n\nThanks!'
    );
  });

  it('still redacts plain 4-8 digit codes and labelled tokens', () => {
    expect(redactSecrets('your verification code: 84213').text).not.toContain(
      '84213'
    );
    expect(redactSecrets('code\n\n123456\n').text).toContain(
      '[redacted: possible auth code]'
    );
  });

  it('does not redact ordinary prose near the word "code"', () => {
    // A 3-char minimum is the cost of catching XXX-XXX; make sure we don't
    // mangle sentence text that merely mentions the word.
    const { redactions } = redactSecrets(
      'The discount code SPRING expires soon, see https://example.com/shop'
    );
    expect(redactions).toBe(0);
  });

  it('redacts password-reset links', () => {
    const mail =
      'Reset your password: https://example.com/reset/9f3a1c77b2ee4d0a99ca5e8f1234abcd';
    const { text } = redactSecrets(mail);
    expect(text).toContain('[redacted: possible auth link]');
    expect(text).not.toContain('9f3a1c77');
  });

  it('leaves ordinary links alone', () => {
    const mail =
      'Read the docs at https://example.com/docs/getting-started please.';
    const { redactions, text } = redactSecrets(mail);
    expect(redactions).toBe(0);
    expect(text).toContain('https://example.com/docs/getting-started');
  });

  it('handles empty input', () => {
    expect(redactSecrets(undefined)).toEqual({ redactions: 0, text: '' });
    expect(redactSecrets('')).toEqual({ redactions: 0, text: '' });
  });
});

describe('sender scoping', () => {
  const resetMail =
    'Reset: https://example.com/reset/9f3a1c77b2ee4d0a99ca5e8f1234abcd';

  it('guards the services kyto has accounts on, and unparseable senders', () => {
    expect(isGuardedSender('GitHub <noreply@github.com>')).toBe(true);
    expect(isGuardedSender('Slack <no-reply-abc@slack.com>')).toBe(true);
    expect(isGuardedSender('auth@hackclub.com')).toBe(true);
    expect(isGuardedSender('Orchard <orchard@devanshx.com>')).toBe(true);
    expect(isGuardedSender('AgentMail <kyto@agentmail.to>')).toBe(true);
    expect(isGuardedSender('x <a@mail.github.com>')).toBe(true);
    expect(isGuardedSender('nobody')).toBe(true);
    expect(isGuardedSender(undefined)).toBe(true);
    expect(isGuardedSender('Proton <no-reply@notify.proton.me>')).toBe(false);
    // A look-alike domain is not GitHub.
    expect(isGuardedSender('x <a@notgithub.com>')).toBe(false);
    // The display name can't claim the domain.
    expect(isGuardedSender('github.com <a@evil.example>')).toBe(false);
  });

  it('leaves other senders intact and honours --no-redact', () => {
    const other = emailRedactor({ from: 'a <a@proton.me>', redact: true });
    expect(other(resetMail).redactions).toBe(0);
    const github = emailRedactor({ from: 'noreply@github.com', redact: true });
    expect(github(resetMail).redactions).toBe(1);
    const off = emailRedactor({ from: 'noreply@github.com', redact: false });
    expect(off(resetMail).text).toBe(resetMail);
  });

  it('redacts an MCP result message by message', () => {
    const text = JSON.stringify({
      nextPageToken: 'eyJ0aHJlYWRfaWQ',
      threads: [
        { preview: resetMail, senders: ['GitHub <noreply@github.com>'] },
        { preview: resetMail, senders: ['p <p@proton.me>'] },
      ],
    });
    const { redactions, text: out } = redactEmailResult({
      redact: true,
      text,
    });
    expect(redactions).toBe(1);
    const parsed = JSON.parse(out);
    expect(parsed.threads[0].preview).not.toContain('9f3a1c77');
    expect(parsed.threads[1].preview).toBe(resetMail);
  });

  it('a message inside a thread decides for itself', () => {
    const text = JSON.stringify({
      messages: [{ from: 'auth@hackclub.com', text: 'your code: 393-403' }],
      senders: ['p <p@proton.me>', 'auth@hackclub.com'],
      subject: 'code\n\n123456\n',
    });
    const parsed = JSON.parse(redactEmailResult({ redact: true, text }).text);
    expect(parsed.messages[0].text).not.toContain('393-403');
    expect(parsed.subject).not.toContain('123456');
  });

  it('fails closed on text that is not JSON', () => {
    expect(
      redactEmailResult({ redact: true, text: resetMail }).redactions
    ).toBe(1);
    expect(redactEmailResult({ redact: false, text: resetMail }).text).toBe(
      resetMail
    );
  });
});
