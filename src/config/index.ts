import { z } from 'zod';

const DEFAULT_CORS_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174',
];

const optionalString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().optional(),
);

const optionalEmail = z.preprocess((value) => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}, z.email().optional());

const booleanString = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .describe('"true" or "false"');

function parseCorsOrigins(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === '') {
    return [];
  }
  if (trimmed.startsWith('[')) {
    return z.array(z.string().url()).parse(JSON.parse(trimmed));
  }
  return z.array(z.string().url()).parse(
    trimmed
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8000),
  API_PREFIX: z
    .string()
    .default('/api/v1')
    .transform((value) => {
      const withLeadingSlash = value.startsWith('/') ? value : `/${value}`;
      return withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, '') : withLeadingSlash;
    }),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://template:template@localhost:5432/template_fastify'),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
  DB_SCHEMA: optionalString,

  CORS_ORIGINS: z
    .string()
    .default(JSON.stringify(DEFAULT_CORS_ORIGINS))
    .transform(parseCorsOrigins),

  JWT_SECRET: z.string().min(1).default('dev-only-secret-change-me-in-production'),
  JWT_ALGORITHM: z.string().default('HS256'),
  ACCESS_TOKEN_EXPIRE_MINUTES: z.coerce.number().int().min(1).default(15),
  REFRESH_TOKEN_EXPIRE_DAYS: z.coerce.number().int().min(1).default(30),

  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_JWKS_URL: z.string().url().default('https://www.googleapis.com/oauth2/v3/certs'),
  GOOGLE_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(0).default(60),

  PASSWORD_RESET_TOKEN_EXPIRE_MINUTES: z.coerce.number().int().min(1).default(30),
  FRONTEND_BASE_URL: z.string().url().default('http://localhost:5173'),
  PROBLEMS_BASE_URL: z
    .string()
    .url()
    .default('https://api.example.com/problems')
    .transform((value) => value.replace(/\/+$/, '')),

  SMTP_HOST: optionalString,
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_USERNAME: optionalString,
  SMTP_PASSWORD: optionalString,
  SMTP_STARTTLS: booleanString.default(true),
  SMTP_USE_TLS: booleanString.default(false),
  MAIL_FROM: z.string().default('no-reply@example.com'),

  AUTH_RATE_LIMIT_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),

  ADMIN_NAME: z.string().default('Admin'),
  ADMIN_EMAIL: optionalEmail,
  ADMIN_PASSWORD: optionalString,

  // Applied by the entrypoint before listen; buildApp() (tests) never runs it.
  STARTUP_MIGRATIONS_ENABLED: booleanString.default(true),

  DOCS_ENABLED: booleanString.default(true),
  METRICS_ENABLED: booleanString.default(false),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalString,
  // Root trace sampling ratio when tracing is enabled. Unset means full
  // sampling in development/test and 10% in production.
  OTEL_TRACES_SAMPLER_ARG: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().min(0).max(1).optional(),
  ),
});

export type Config = {
  nodeEnv: z.infer<typeof envSchema>['NODE_ENV'];
  host: string;
  port: number;
  apiPrefix: string;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  databaseUrl: string;
  dbPoolMax: number;
  dbSchema: string | undefined;
  corsOrigins: string[];
  jwtSecret: string;
  jwtAlgorithm: string;
  accessTokenExpireMinutes: number;
  refreshTokenExpireDays: number;
  googleClientId: string | undefined;
  googleJwksUrl: string;
  googleClockSkewSeconds: number;
  passwordResetTokenExpireMinutes: number;
  frontendBaseUrl: string;
  problemsBaseUrl: string;
  smtpHost: string | undefined;
  smtpPort: number;
  smtpUsername: string | undefined;
  smtpPassword: string | undefined;
  smtpStarttls: boolean;
  smtpUseTls: boolean;
  mailFrom: string;
  authRateLimitMaxAttempts: number;
  authRateLimitWindowSeconds: number;
  adminName: string;
  adminEmail: string | undefined;
  adminPassword: string | undefined;
  startupMigrationsEnabled: boolean;
  docsEnabled: boolean;
  metricsEnabled: boolean;
  otelExporterOtlpEndpoint: string | undefined;
  otelTracesSamplerArg: number | undefined;
};

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `  ${path}: ${issue.message}`;
    })
    .join('\n');
}

/**
 * Validate and normalize environment configuration.
 *
 * Called once at startup. A validation failure is fatal: the caller should let
 * the thrown error abort the process rather than guess at defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid configuration:\n${formatIssues(result.error)}`);
  }

  const parsed = result.data;
  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    apiPrefix: parsed.API_PREFIX,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    dbPoolMax: parsed.DB_POOL_MAX,
    dbSchema: parsed.DB_SCHEMA,
    corsOrigins: parsed.CORS_ORIGINS,
    jwtSecret: parsed.JWT_SECRET,
    jwtAlgorithm: parsed.JWT_ALGORITHM,
    accessTokenExpireMinutes: parsed.ACCESS_TOKEN_EXPIRE_MINUTES,
    refreshTokenExpireDays: parsed.REFRESH_TOKEN_EXPIRE_DAYS,
    googleClientId: parsed.GOOGLE_CLIENT_ID,
    googleJwksUrl: parsed.GOOGLE_JWKS_URL,
    googleClockSkewSeconds: parsed.GOOGLE_CLOCK_SKEW_SECONDS,
    passwordResetTokenExpireMinutes: parsed.PASSWORD_RESET_TOKEN_EXPIRE_MINUTES,
    frontendBaseUrl: parsed.FRONTEND_BASE_URL,
    problemsBaseUrl: parsed.PROBLEMS_BASE_URL,
    smtpHost: parsed.SMTP_HOST,
    smtpPort: parsed.SMTP_PORT,
    smtpUsername: parsed.SMTP_USERNAME,
    smtpPassword: parsed.SMTP_PASSWORD,
    smtpStarttls: parsed.SMTP_STARTTLS,
    smtpUseTls: parsed.SMTP_USE_TLS,
    mailFrom: parsed.MAIL_FROM,
    authRateLimitMaxAttempts: parsed.AUTH_RATE_LIMIT_MAX_ATTEMPTS,
    authRateLimitWindowSeconds: parsed.AUTH_RATE_LIMIT_WINDOW_SECONDS,
    adminName: parsed.ADMIN_NAME,
    adminEmail: parsed.ADMIN_EMAIL,
    adminPassword: parsed.ADMIN_PASSWORD,
    startupMigrationsEnabled: parsed.STARTUP_MIGRATIONS_ENABLED,
    docsEnabled: parsed.DOCS_ENABLED,
    metricsEnabled: parsed.METRICS_ENABLED,
    otelExporterOtlpEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelTracesSamplerArg: parsed.OTEL_TRACES_SAMPLER_ARG,
  };
}
