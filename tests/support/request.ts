import type { AppInstance } from '../../src/app.js';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';

type RequestOverrides = Omit<InjectOptions, 'method' | 'url'>;

/** Inject one request through Fastify's real request lifecycle. */
export function inject(
  app: AppInstance,
  method: InjectOptions['method'],
  url: string,
  overrides: RequestOverrides = {},
): Promise<LightMyRequestResponse> {
  return app.inject({ method, url, ...overrides });
}

/** Small method-named wrapper over `app.inject()` for readable tests. */
export function api(app: AppInstance): {
  get(url: string, overrides?: RequestOverrides): Promise<LightMyRequestResponse>;
  post(url: string, overrides?: RequestOverrides): Promise<LightMyRequestResponse>;
  put(url: string, overrides?: RequestOverrides): Promise<LightMyRequestResponse>;
  patch(url: string, overrides?: RequestOverrides): Promise<LightMyRequestResponse>;
  delete(url: string, overrides?: RequestOverrides): Promise<LightMyRequestResponse>;
} {
  return {
    get: (url, overrides = {}) => app.inject({ method: 'GET', url, ...overrides }),
    post: (url, overrides = {}) => app.inject({ method: 'POST', url, ...overrides }),
    put: (url, overrides = {}) => app.inject({ method: 'PUT', url, ...overrides }),
    patch: (url, overrides = {}) => app.inject({ method: 'PATCH', url, ...overrides }),
    delete: (url, overrides = {}) => app.inject({ method: 'DELETE', url, ...overrides }),
  };
}
