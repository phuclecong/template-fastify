/** Lowercase and trim an email for case-insensitive uniqueness. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Escape LIKE/ILIKE metacharacters in user input.
 *
 * PostgreSQL's default LIKE escape character is backslash, so escaping `\`,
 * `%`, and `_` makes a user-supplied `%` a literal instead of a wildcard.
 */
export function escapeLike(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}
