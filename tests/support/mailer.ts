import type { Mailer, PasswordResetEmail } from '../../src/lib/mailer.js';

/** One captured Reset email; the token is read back out of the link. */
export interface SentResetEmail {
  to: string;
  resetLink: string;
  expiresInMinutes: number;
}

/** Test double that captures what the endpoint would have delivered. */
export class RecordingMailer implements Mailer {
  readonly sent: SentResetEmail[] = [];

  async sendPasswordReset(email: PasswordResetEmail): Promise<void> {
    this.sent.push({ ...email });
  }
}

/** Install a RecordingMailer on the app (mirrors the Python dependency override). */
export function recordingMailer(app: { mailer: Mailer }): RecordingMailer {
  const mailer = new RecordingMailer();
  app.mailer = mailer;
  return mailer;
}

/** Read the opaque Reset token out of a delivered reset link. */
export function tokenFromResetLink(resetLink: string): string {
  const token = new URL(resetLink).searchParams.get('token');
  if (token === null) {
    throw new Error(`Reset link has no token: ${resetLink}`);
  }
  return token;
}
