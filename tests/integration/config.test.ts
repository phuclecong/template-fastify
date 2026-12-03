import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';

describe('configuration', () => {
  it('applies documented defaults', () => {
    const config = loadConfig({});

    expect(config.port).toBe(8000);
    expect(config.host).toBe('0.0.0.0');
    expect(config.apiPrefix).toBe('/api/v1');
    expect(config.nodeEnv).toBe('development');
    expect(config.databaseUrl).toContain('postgresql://');
    expect(config.corsOrigins).toContain('http://localhost:5173');
    expect(config.logLevel).toBe('info');
  });

  it('parses CORS origins from a JSON array', () => {
    const config = loadConfig({
      CORS_ORIGINS: '["https://app.example.com","http://localhost:5174"]',
    });

    expect(config.corsOrigins).toEqual(['https://app.example.com', 'http://localhost:5174']);
  });

  it('parses CORS origins from a comma-separated list', () => {
    const config = loadConfig({
      CORS_ORIGINS: 'https://one.example.com, https://two.example.com',
    });

    expect(config.corsOrigins).toEqual(['https://one.example.com', 'https://two.example.com']);
  });

  it('coerces numeric environment values', () => {
    const config = loadConfig({
      PORT: '9000',
      ACCESS_TOKEN_EXPIRE_MINUTES: '30',
      REFRESH_TOKEN_EXPIRE_DAYS: '7',
      DB_POOL_MAX: '20',
    });

    expect(config.port).toBe(9000);
    expect(config.accessTokenExpireMinutes).toBe(30);
    expect(config.refreshTokenExpireDays).toBe(7);
    expect(config.dbPoolMax).toBe(20);
  });

  it('rejects a non-numeric port with a helpful error', () => {
    expect(() => loadConfig({ PORT: 'not-a-port' })).toThrow(/PORT/);
  });

  it('normalizes the API prefix to have no trailing slash', () => {
    const config = loadConfig({ API_PREFIX: '/api/v2/' });

    expect(config.apiPrefix).toBe('/api/v2');
  });

  it('treats blank optional values as unset', () => {
    const config = loadConfig({ GOOGLE_CLIENT_ID: '', ADMIN_EMAIL: '  ' });

    expect(config.googleClientId).toBeUndefined();
    expect(config.adminEmail).toBeUndefined();
  });

  it('trims a configured admin email before validating it', () => {
    const config = loadConfig({ ADMIN_EMAIL: '  ADMIN@Example.com ' });

    expect(config.adminEmail).toBe('ADMIN@Example.com');
  });
});
