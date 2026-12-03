/**
 * PostgreSQL error predicates shared by the write paths.
 *
 * The `pg` driver surfaces SQLSTATE on `code`; only 23505 (unique violation)
 * is meaningful to callers, where it is the race backstop for a partial unique
 * index whose pre-check can lose a concurrent write.
 */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}
