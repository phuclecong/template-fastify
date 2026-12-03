/**
 * RFC 4180 CSV encoding shared by Task export.
 *
 * The reference uses Python's `csv.QUOTE_MINIMAL`: a field is quoted only when it
 * contains a comma, a double quote, CR, or LF, and embedded quotes are doubled.
 * Every record, including the last, ends with CRLF; the output is UTF-8 with no
 * BOM.
 */

/** The seven columns shared with import, in their exact order. */
export const TASK_EXPORT_COLUMNS = [
  'id',
  'title',
  'description',
  'status',
  'priority',
  'assignee',
  'dueDate',
] as const;

const NEEDS_QUOTING = /[",\r\n]/;

/** Encode one field with minimal quoting. */
export function csvField(value: string): string {
  if (!NEEDS_QUOTING.test(value)) {
    return value;
  }
  return `"${value.replaceAll('"', '""')}"`;
}

/** Encode one record as UTF-8 bytes terminated by CRLF. */
export function csvRecord(values: readonly string[]): Buffer {
  return Buffer.from(`${values.map(csvField).join(',')}\r\n`, 'utf8');
}
