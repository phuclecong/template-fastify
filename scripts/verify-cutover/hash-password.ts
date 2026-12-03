/**
 * Print one Argon2id hash for the cutover verification fixtures.
 *
 * The FastAPI (argon2-cffi) and Fastify (@node-rs/argon2) services use the same
 * Argon2id parameters, so one hash is verifiable by both. The password never
 * leaves this local process; verification fixtures are synthetic.
 *
 * Usage: tsx scripts/verify-cutover/hash-password.ts "<password>"
 */
import { hashPassword } from '../../src/lib/password.js';

const password = process.argv[2];

if (password === undefined || password === '') {
  console.error('Usage: tsx scripts/verify-cutover/hash-password.ts "<password>"');
  process.exit(2);
}

process.stdout.write(`${await hashPassword(password)}\n`);
