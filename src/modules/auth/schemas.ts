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
