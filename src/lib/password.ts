import { hash, verify } from '@node-rs/argon2';
import type { Algorithm } from '@node-rs/argon2';

/**
 * `@node-rs/argon2` declares Algorithm as an ambient const enum, which cannot be
 * read at runtime under `verbatimModuleSyntax`; the library's numeric value for
 * Argon2id is 2.
 */
const ARGON2ID = 2 as Algorithm;

export const MIN_PASSWORD_LENGTH = 8;

/**
 * Argon2id parameters matching the reference implementation's
 * `argon2.PasswordHasher` defaults, so hashes remain portable between the
 * FastAPI and Fastify services during cutover.
 */
const ARGON2_OPTIONS = {
  algorithm: ARGON2ID,
  timeCost: 3,
  memoryCost: 65_536,
  parallelism: 4,
} as const;

/** Raise when a password is shorter than the minimum accepted length. */
export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
}

/** Hash a password with Argon2id. */
export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

/** Return true if `password` verifies against an Argon2id hash. */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}
