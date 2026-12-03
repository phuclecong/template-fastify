import nodemailer from 'nodemailer';

import type { Config } from '../config/index.js';

/** One Reset email to deliver to the account's address. */
export interface PasswordResetEmail {
  to: string;
  resetLink: string;
  expiresInMinutes: number;
}

/**
 * Delivers a Reset token to the account's email address.
 *
 * Tests install a recording implementation on `app.mailer`, mirroring the
 * FastAPI `Mailer` dependency seam.
 */
export interface Mailer {
  sendPasswordReset(email: PasswordResetEmail): Promise<void>;
}

/** The subset of the Fastify logger the console adapter uses. */
export interface MailerLogger {
  warn(entry: Record<string, unknown>, message: string): void;
}

/** A logger that accepts the one-string startup warning form. */
export interface StartupWarnLogger {
  warn(message: string): void;
}

/** Development delivery: emit the reset link to the server log. */
export class ConsoleMailer implements Mailer {
  constructor(private readonly log: MailerLogger) {}

  async sendPasswordReset(email: PasswordResetEmail): Promise<void> {
    this.log.warn({ resetLink: email.resetLink }, 'Password reset link (console delivery)');
  }
}

/** Production fallback when SMTP is unconfigured; discards the message. */
export class NullMailer implements Mailer {
  async sendPasswordReset(_email: PasswordResetEmail): Promise<void> {
    return;
  }
}

/** Deliver the reset link over SMTP. */
export class SmtpMailer implements Mailer {
  private readonly transporter: ReturnType<typeof nodemailer.createTransport>;
  private readonly mailFrom: string;

  constructor(config: Config) {
    if (config.smtpHost === undefined) {
      throw new Error('SMTP_HOST is required for SmtpMailer.');
    }
    if (config.smtpStarttls && config.smtpUseTls) {
      throw new Error('SMTP_STARTTLS and SMTP_USE_TLS are mutually exclusive.');
    }

    this.mailFrom = config.mailFrom;
    this.transporter = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpUseTls,
      requireTLS: config.smtpStarttls,
      auth:
        config.smtpUsername === undefined
          ? undefined
          : { user: config.smtpUsername, pass: config.smtpPassword ?? '' },
    });
  }

  async sendPasswordReset(email: PasswordResetEmail): Promise<void> {
    const text =
      'Use this link to set a new password:\n\n' +
      `${email.resetLink}\n\n` +
      `The link expires in ${email.expiresInMinutes} minutes. ` +
      'If you did not request it, you can ignore this email.';
    await this.transporter.sendMail({
      from: this.mailFrom,
      to: email.to,
      subject: 'Reset your password',
      text,
    });
  }
}

/** Build the frontend reset URL carrying the opaque token. */
export function buildPasswordResetLink(config: Config, token: string): string {
  const base = config.frontendBaseUrl.replace(/\/+$/, '');
  return `${base}/reset-password?token=${encodeURIComponent(token)}`;
}

/** Select the transport for the current settings (mirrors `get_mailer`). */
export function selectMailer(config: Config, log: MailerLogger): Mailer {
  if (config.smtpHost !== undefined) {
    return new SmtpMailer(config);
  }
  if (config.nodeEnv === 'production') {
    return new NullMailer();
  }
  return new ConsoleMailer(log);
}

/** Warn at startup when production has no mail transport. */
export function warnIfPasswordResetUndeliverable(config: Config, log: StartupWarnLogger): void {
  if (config.nodeEnv === 'production' && config.smtpHost === undefined) {
    log.warn('SMTP_HOST is not set; password reset emails will be discarded in production.');
  }
}
