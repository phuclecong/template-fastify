/**
 * Shared audit and soft-delete stamps.
 *
 * Timestamps and their actors are always produced as one atomic pair, so
 * `updatedAt` can never advance without also recording `updatedBy`. The
 * returned objects are spread into Drizzle `insert`/`update` values; there is
 * no history beyond the last writer.
 */

export interface AuditFields {
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface TouchFields {
  updatedAt: Date;
  updatedBy: string | null;
}

export interface DeleteFields extends TouchFields {
  deletedAt: Date;
  deletedBy: string | null;
}

/** Record creation and the initial last-writer pair. */
export function stampCreation(actorId: string | null, now: Date = new Date()): AuditFields {
  return {
    createdAt: now,
    updatedAt: now,
    createdBy: actorId,
    updatedBy: actorId,
  };
}

/** Advance the last-writer pair without touching creation fields. */
export function touch(actorId: string | null, now: Date = new Date()): TouchFields {
  return {
    updatedAt: now,
    updatedBy: actorId,
  };
}

/** Soft-delete a row, recording who deleted it and advancing the audit pair. */
export function markDeleted(actorId: string | null, now: Date = new Date()): DeleteFields {
  return {
    deletedAt: now,
    deletedBy: actorId,
    ...touch(actorId, now),
  };
}

/**
 * The next audit instant for a row whose previous `updatedAt` is `previous`.
 *
 * JavaScript dates have millisecond resolution, so a read-then-write in the
 * same millisecond would leave `updatedAt` unchanged. Advancing by at least
 * 1 ms guarantees the pair moves on every write, matching the reference.
 */
export function advanceAuditTime(previous: Date, now: Date = new Date()): Date {
  return new Date(Math.max(now.getTime(), previous.getTime() + 1));
}
