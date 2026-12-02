/**
 * RFC 9457 problem details with stable machine-readable codes.
 *
 * Clients branch on `code`, never on human-readable titles or details.
 */
export const ERROR_CODES = {
  validationError: 'validation_error',
  invalidRequest: 'invalid_request',
  invalidToken: 'invalid_token',
  invalidGoogleToken: 'invalid_google_token',
  invalidCredentials: 'invalid_credentials',
  emailTaken: 'email_taken',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not_found',
  conflict: 'conflict',
  emptyRoles: 'empty_roles',
  duplicateRoles: 'duplicate_roles',
  unknownRole: 'unknown_role',
  inactiveRole: 'inactive_role',
  lastAdministrator: 'last_administrator',
  tooManyRequests: 'too_many_requests',
  internalError: 'internal_error',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ProblemDetail {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: ErrorCode;
  message: string;
}

const DEFAULT_TITLES: Record<ErrorCode, string> = {
  validation_error: 'Validation error',
  invalid_request: 'Invalid request',
  invalid_token: 'Invalid token',
  invalid_google_token: 'Invalid Google token',
  invalid_credentials: 'Invalid credentials',
  email_taken: 'Email already taken',
  unauthorized: 'Unauthorized',
  forbidden: 'Forbidden',
  not_found: 'Not found',
  conflict: 'Conflict',
  empty_roles: 'Role set cannot be empty',
  duplicate_roles: 'Duplicate roles',
  unknown_role: 'Unknown role',
  inactive_role: 'Inactive role',
  last_administrator: 'Last administrator',
  too_many_requests: 'Too many requests',
  internal_error: 'Internal server error',
};

const STATUS_TO_CODE: Readonly<Record<number, ErrorCode>> = {
  400: ERROR_CODES.invalidRequest,
  401: ERROR_CODES.unauthorized,
  403: ERROR_CODES.forbidden,
  404: ERROR_CODES.notFound,
  405: ERROR_CODES.notFound,
  409: ERROR_CODES.conflict,
  422: ERROR_CODES.validationError,
  429: ERROR_CODES.tooManyRequests,
};

/** Build the JSON body for an RFC 9457 problem detail. */
export function buildProblemDetail(
  problemsBaseUrl: string,
  status: number,
  code: ErrorCode,
  detail: string,
  title?: string,
): ProblemDetail {
  return {
    type: `${problemsBaseUrl}/${code}`,
    title: title ?? DEFAULT_TITLES[code],
    status,
    detail,
    code,
    message: detail,
  };
}

/** Map an HTTP status to the code used when no more specific code is known. */
export function codeForStatus(status: number): ErrorCode {
  return STATUS_TO_CODE[status] ?? ERROR_CODES.internalError;
}

export function titleForCode(code: ErrorCode): string {
  return DEFAULT_TITLES[code];
}

/**
 * Throw this from a handler to produce a problem-detail response.
 *
 * The global error handler serializes it; handlers never build responses by hand.
 */
export class ProblemDetailError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly title: string | undefined;
  readonly headers: Record<string, string> | undefined;

  constructor(
    statusCode: number,
    code: ErrorCode,
    detail: string,
    options: { title?: string; headers?: Record<string, string> } = {},
  ) {
    super(detail);
    this.name = 'ProblemDetailError';
    this.statusCode = statusCode;
    this.code = code;
    this.title = options.title;
    this.headers = options.headers;
  }
}
