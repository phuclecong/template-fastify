import { z } from 'zod';

/**
 * Query-string building blocks shared by the list endpoints.
 *
 * `_start`/`_end` are non-negative integers; an empty value is a parse failure
 * (422), not zero, matching the reference. Repeated parameters arrive as a
 * single string (one value) or an array (many), which `repeatedStringSchema`
 * normalizes to an array.
 */
export const INVALID_SORT_FIELD_DETAIL = 'Unknown sort field.';

export const nonNegativeIntSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? Number.NaN : value),
  z.coerce.number().int().min(0),
);

/** Repeated query parameters arrive as a string (one) or an array (many). */
export const repeatedStringSchema = z.preprocess(
  (value) => (value === undefined ? undefined : Array.isArray(value) ? value : [value]),
  z.array(z.string()),
);
