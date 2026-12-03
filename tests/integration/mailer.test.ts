import { describe, expect, it, vi } from 'vitest';

import { loadConfig, type Config } from '../../src/config/index.js';
import {
  buildPasswordResetLink,
  ConsoleMailer,
  NullMailer,
  selectMailer,
  SmtpMailer,
  warnIfPasswordResetUndeliverable,
} from '../../src/lib/mailer.js';

function config(overrides: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ NODE_ENV: 'development', ...overrides });
}

function logger() {
  return { warn: vi.fn(), error: vi.fn() };
}

describe('mailer adapter', () => {
  it('builds the frontend reset link, dropping a trailing slash', () => {
    const link = buildPasswordResetLink(
      config({ FRONTEND_BASE_URL: 'http://localhost:5173/' }),
      'opaque-token',
    );

    expect(link).toBe('http://localhost:5173/reset-password?token=opaque-token');
  });

  it('selects SMTP when SMTP_HOST is configured', () => {
    const mailer = selectMailer(config({ SMTP_HOST: 'smtp.example.com' }), logger());

    expect(mailer).toBeInstanceOf(SmtpMailer);
  });

  it('logs the link in development when SMTP is unconfigured', async () => {
    const log = logger();
    const mailer = selectMailer(config(), log);

    expect(mailer).toBeInstanceOf(ConsoleMailer);
    await mailer.sendPasswordReset({
      to: 'ada@example.com',
      resetLink: 'http://localhost:5173/reset-password?token=secret',
      expiresInMinutes: 30,
    });
    expect(log.warn).toHaveBeenCalledWith(
      { resetLink: 'http://localhost:5173/reset-password?token=secret' },
      'Password reset link (console delivery)',
    );
  });

  it('discards the message in production when SMTP is unconfigured', async () => {
    const log = logger();
    const mailer = selectMailer(config({ NODE_ENV: 'production' }), log);

    expect(mailer).toBeInstanceOf(NullMailer);
    await expect(
      mailer.sendPasswordReset({
        to: 'ada@example.com',
        resetLink: 'http://localhost:5173/reset-password?token=secret',
        expiresInMinutes: 30,
      }),
    ).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('rejects mutually exclusive SMTP transport flags', () => {
    expect(() =>
      selectMailer(
        config({ SMTP_HOST: 'smtp.example.com', SMTP_STARTTLS: 'true', SMTP_USE_TLS: 'true' }),
        logger(),
      ),
    ).toThrow('SMTP_STARTTLS and SMTP_USE_TLS are mutually exclusive.');
  });

  it('warns at startup when production has no mail transport', () => {
    const log = logger();
    warnIfPasswordResetUndeliverable(config({ NODE_ENV: 'production' }), log);

    expect(log.warn).toHaveBeenCalledWith(
      'SMTP_HOST is not set; password reset emails will be discarded in production.',
    );
  });

  it('stays quiet at startup when mail is deliverable or not production', () => {
    const productionWithSmtp = logger();
    warnIfPasswordResetUndeliverable(
      config({ NODE_ENV: 'production', SMTP_HOST: 'smtp.example.com' }),
      productionWithSmtp,
    );
    expect(productionWithSmtp.warn).not.toHaveBeenCalled();

    const development = logger();
    warnIfPasswordResetUndeliverable(config(), development);
    expect(development.warn).not.toHaveBeenCalled();
  });
});
