/** Lowercase and trim an email for case-insensitive uniqueness. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
