import { z } from 'zod';

/**
 * A strict ISO 8601 instant: the value must carry an explicit `Z` or numeric
 * offset. Date-only and offset-less strings are rejected, matching the
 * reference's `AwareDatetime` fields. Valid values parse to a `Date`.
 */
export const awareDateTimeSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));

/**
 * Serialize a `Date` as an ISO 8601 UTC instant ending in `Z`.
 *
 * A zero-millisecond fraction is dropped so an input such as
 * `2026-12-31T10:30:00Z` round-trips byte-for-byte like the reference.
 */
export function toIsoInstant(value: Date): string {
  return value.toISOString().replace(/\.000Z$/, 'Z');
}
