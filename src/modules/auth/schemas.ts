import { z } from 'zod';

import { userResponseSchema } from '../../lib/user-serializer.js';

/** Trim an email before format validation (registration lowercases later). */
const trimmedEmail = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() : value),
  z.email(),
);

export const registerBodySchema = z.object({
  name: z.string().min(1).max(255),
  email: trimmedEmail,
  password: z.string().min(8),
});

export const loginBodySchema = z.object({
  email: trimmedEmail,
  password: z.string(),
});

export const refreshBodySchema = z.object({
  refreshToken: z.string(),
});

/**
 * `email` stays a plain string so a malformed address is a contract 400 rather
 * than a schema 422; the handler validates it (matching the reference).
 */
export const forgotPasswordBodySchema = z.object({
  email: z.string(),
});

/** Validator used by the handler after trimming a submitted address. */
export const forgotPasswordEmailSchema = z.email();

/**
 * Neither field carries a schema minimum: a blank or short password must be a
 * 400 `validation_error`, not a 422 (the handler checks it).
 */
export const resetPasswordBodySchema = z.object({
  token: z.string(),
  newPassword: z.string(),
});

export const authResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  user: userResponseSchema,
});

export const refreshResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  user: userResponseSchema,
});
