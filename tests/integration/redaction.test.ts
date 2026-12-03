import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/index.js';

interface CapturedLog {
  level: number;
  msg?: string;
  reqId?: string;
  req?: { method?: string; url?: string };
  [key: string]: unknown;
}

/**
 * Build a real app whose pino output is captured line by line. This exercises
 * the production logger configuration (redaction paths and the request
 * serializer) rather than a hand-built stub.
 */
async function buildCapturingApp(): Promise<{
  app: Awaited<ReturnType<typeof buildApp>>;
  logs: string[];
  close(): Promise<void>;
}> {
  const logs: string[] = [];
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'info' });
  const app = await buildApp({
    config,
    logStream: {
      write(message: string) {
        logs.push(message);
      },
    },
  });

  return {
    app,
    logs,
    close: async () => {
      await app.close();
    },
  };
}

function parsedLogs(logs: string[]): CapturedLog[] {
  return logs
    .join('')
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => JSON.parse(line) as CapturedLog);
}

describe('structured log redaction', () => {
  const ACCESS_TOKEN = 'ACCESS-TOKEN-SECRET-VALUE';
  const AUTHORIZATION = 'Bearer AUTHORIZATION-SECRET-VALUE';
  const COOKIE = 'session=COOKIE-SECRET-VALUE';

  it('keeps the request id while redacting the access_token in the request URL', async () => {
    const harness = await buildCapturingApp();

    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/events?channel=resources%2Ftasks&access_token=${ACCESS_TOKEN}`,
        headers: {
          authorization: AUTHORIZATION,
          cookie: COOKIE,
          'x-request-id': 'log-correlation-id',
        },
      });
      expect(response.statusCode).toBe(401);

      const logs = parsedLogs(harness.logs);
      const incoming = logs.find((entry) => entry.msg === 'incoming request');
      expect(incoming).toBeDefined();
      expect(incoming?.reqId).toBe('log-correlation-id');
      expect(incoming?.req?.url).toContain('access_token=[REDACTED]');

      const raw = harness.logs.join('');
      expect(raw).not.toContain(ACCESS_TOKEN);
      expect(raw).not.toContain('AUTHORIZATION-SECRET-VALUE');
      expect(raw).not.toContain('COOKIE-SECRET-VALUE');
    } finally {
      await harness.close();
    }
  });

  it('redacts credentials and reset tokens in arbitrary structured fields', async () => {
    const harness = await buildCapturingApp();

    try {
      // Ensure the app (and its logger) is initialised.
      await harness.app.inject({ method: 'GET', url: '/api/v1/health' });

      harness.app.log.info(
        {
          password: 'PASSWORD-SECRET-VALUE',
          currentPassword: 'CURRENT-PASSWORD-SECRET',
          newPassword: 'NEW-PASSWORD-SECRET',
          token: 'RESET-TOKEN-SECRET-VALUE',
          resetToken: 'RESET-TOKEN-SECRET-VALUE-2',
          refreshToken: 'REFRESH-TOKEN-SECRET-VALUE',
          idToken: 'ID-TOKEN-SECRET-VALUE',
          headers: {
            authorization: AUTHORIZATION,
            cookie: COOKIE,
          },
        },
        'redaction probe',
      );

      const raw = harness.logs.join('');

      for (const secret of [
        'PASSWORD-SECRET-VALUE',
        'CURRENT-PASSWORD-SECRET',
        'NEW-PASSWORD-SECRET',
        'RESET-TOKEN-SECRET-VALUE',
        'RESET-TOKEN-SECRET-VALUE-2',
        'REFRESH-TOKEN-SECRET-VALUE',
        'ID-TOKEN-SECRET-VALUE',
        'AUTHORIZATION-SECRET-VALUE',
        'COOKIE-SECRET-VALUE',
      ]) {
        expect(raw).not.toContain(secret);
      }

      expect(raw).toContain('[REDACTED]');
    } finally {
      await harness.close();
    }
  });
});
