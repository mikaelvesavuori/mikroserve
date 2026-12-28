import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import type {
  MikroServeOptions,
  ServerType
} from '../../src/interfaces/index.js';

import { MikroServe } from '../../src/MikroServe.js';
import { Router } from '../../src/Router.js';

/**
 * Path traversal / route-confusion replay. These tests guard against
 * normalization-mismatch attacks, where an attacker aliases a protected
 * route through an unprotected prefix (e.g. "/open/..\admin") in the hope
 * that some layer matches the raw bytes while another layer collapses the
 * dot segments.
 *
 * These tests fire RAW request lines at a live MikroServe instance. They do
 * not go through a URL-parsing HTTP client on purpose: the whole point of the
 * attack is that bytes on the wire are not the bytes a normalizing client
 * would produce. `http.request({ path })` sends the path verbatim.
 *
 * MikroServe normalizes the request-target with the WHATWG URL parser before
 * routing, and middleware and handlers both see the normalized `context.path`,
 * so there is no raw-vs-normalized mismatch for an attacker to exploit inside
 * the framework. Every payload below either lands on the protected route and
 * passes its auth check (302 without credentials), or matches nothing (404).
 */

const PROTECTED_MARKER = 'PROTECTED-PANEL-MARKER';
const TOKEN = 'Bearer test-token';

const getTestConfig = (overrides = {}): MikroServeOptions => ({
  port: 0,
  host: 'localhost',
  useHttps: false,
  useHttp2: false,
  sslCert: path.join(__dirname, '../test-certs/cert.pem'),
  sslKey: path.join(__dirname, '../test-certs/key.pem'),
  sslCa: '',
  debug: false,
  rateLimit: {
    requestsPerMinute: 1000,
    enabled: true
  },
  allowedDomains: ['*'],
  ...overrides
});

const activeServers: ServerType[] = [];

const createTestApp = (): Promise<{ server: ServerType; port: number }> =>
  new Promise((resolve, reject) => {
    const app = new MikroServe(getTestConfig());

    // A protected route behind auth, /public/* open, everything else 404s.
    const requireAuth = (c: any, next: any) => {
      if (c.headers.authorization === TOKEN) return next();
      return {
        statusCode: 302,
        body: null,
        headers: { Location: '/login' }
      };
    };

    app.get('/admin/panel', requireAuth, (c: any) =>
      c.html(`<h1>Admin Panel</h1>${PROTECTED_MARKER}`)
    );
    app.post('/admin/panel', requireAuth, (c: any) =>
      c.json({ created: true, marker: PROTECTED_MARKER })
    );

    app.get('/public/status', (c: any) => c.json({ ok: true }));
    app.get('/healthz', (c: any) => c.json({ ok: true }));

    const server = app.start();
    activeServers.push(server);

    server.on('listening', () => {
      const address = server.address() as AddressInfo;
      resolve({ server, port: address.port });
    });

    server.on('error', reject);
  });

const rawRequest = (
  port: number,
  rawPath: string,
  options: { method?: string; headers?: Record<string, string> } = {}
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: 'localhost',
        port,
        method: options.method || 'GET',
        path: rawPath,
        headers: options.headers || {}
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString()
          })
        );
      }
    );

    req.on('error', reject);
    req.end();
  });

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) return resolve();
          server.close(() => resolve());
        })
    )
  );
});

/**
 * Payloads whose raw bytes normalize (WHATWG, special scheme) to
 * "/admin/panel". They all land ON the protected route, so auth must
 * hold: 302 + Location: /login without a token.
 */
const NORMALIZES_TO_PROTECTED_ROUTE: string[] = [
  '/public/..\\admin/panel',
  '/accounts/..\\admin/panel',
  '/healthz/..\\admin/panel',
  '/xxxxxxxx/..\\admin/panel',
  '/PUBLIC/..\\admin/panel',
  '/%70ublic/..\\admin/panel',
  '/fool/..\\admin/panel',
  '/public/../admin/panel',
  '/public/%2e%2e/admin/panel',
  '/public/%2E%2E/admin/panel',
  '/public/%2e./admin/panel',
  '/public/.%2e/admin/panel',
  '/public/..\\..\\admin/panel',
  '/public/../../../../../../admin/panel',
  '/public/%2e%2e/%2e%2e/admin/panel',
  '/foo/..\\..\\admin/panel',
  '/public/..\\admin/panel/',
  '//public/..\\admin/panel',
  '/public/./../admin/panel',
  '/%2e%2e/%2e%2e/admin/panel',
  '/public/..\\admin/panel?already=1'
];

/**
 * Payloads that do NOT collapse to the protected route. They must simply
 * match nothing: 400 or 404, never 200.
 */
const MATCHES_NOTHING: string[] = [
  '/fool..\\admin-panel',
  '/public/..%2fadmin%2fpanel',
  '/public/..%5Cadmin-panel',
  '/public/%5c..%5cadmin-panel',
  '/..%5cadmin-panel',
  '/public/..;/admin/panel',
  '/public/;..\\admin/panel',
  '/public/....//admin/panel',
  '/public/%00admin-panel',
  '/admin%2fpanel',
  '/PUBLIC/..%5cADMIN-PANEL',
  '/public/%2e%2e%2f%2e%2e%2fadmin/panel',
  '/public/%252e%252e%252fadmin%252fpanel',
  '/public/%2e%2e%5cadmin-panel',
  '/public/%zzadmin-panel'
];

describe('Path traversal / auth-bypass replay ', () => {
  test.each(NORMALIZES_TO_PROTECTED_ROUTE)(
    'Auth holds on normalized protected route: %s',
    async (rawPath) => {
      const { port } = await createTestApp();

      const response = await rawRequest(port, rawPath);

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe('/login');
      expect(response.body).not.toContain(PROTECTED_MARKER);
    }
  );

  test.each(NORMALIZES_TO_PROTECTED_ROUTE)(
    'With a valid token the protected route serves normally: %s',
    async (rawPath) => {
      const { port } = await createTestApp();

      const response = await rawRequest(port, rawPath, {
        headers: { authorization: TOKEN }
      });

      expect(response.status).toBe(200);
      expect(response.body).toContain(PROTECTED_MARKER);
    }
  );

  test.each(MATCHES_NOTHING)(
    'Unresolvable payload matches no route: %s',
    async (rawPath) => {
      const { port } = await createTestApp();

      const response = await rawRequest(port, rawPath);

      expect([400, 404]).toContain(response.status);
      expect(response.body).not.toContain(PROTECTED_MARKER);
    }
  );

  test('POST traversal to the protected route holds auth', async () => {
    const { port } = await createTestApp();

    const unauthenticated = await rawRequest(port, '/public/..\\admin/panel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' }
    });
    expect(unauthenticated.status).toBe(302);
    expect(unauthenticated.headers.location).toBe('/login');

    const authenticated = await rawRequest(port, '/public/..\\admin/panel', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: TOKEN }
    });
    expect(authenticated.status).toBe(200);
    expect(authenticated.body).toContain(PROTECTED_MARKER);
  });

  test('POST traversal toward an unregistered API route is not found', async () => {
    const { port } = await createTestApp();

    const response = await rawRequest(port, '/public/..\\api\\provision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' }
    });
    expect([400, 404, 405]).toContain(response.status);
    expect(response.body).not.toContain(PROTECTED_MARKER);
  });

  test('Absolute-form request-target (as proxies send it) holds auth', async () => {
    const { port } = await createTestApp();

    const response = await rawRequest(
      port,
      'http://evil.example/public/..\\admin/panel'
    );

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('/login');
    expect(response.body).not.toContain(PROTECTED_MARKER);
  });

  test('Middleware and handler observe the same normalized path', async () => {
    const seenByMiddleware: string[] = [];
    const seenByHandler: string[] = [];

    const app = new MikroServe(getTestConfig());
    app.use((c: any, next: any) => {
      seenByMiddleware.push(c.path);
      return next();
    });
    app.get('/admin/panel', (c: any) => {
      seenByHandler.push(c.path);
      return c.json({ ok: true });
    });

    const server = app.start();
    activeServers.push(server);
    await new Promise<void>((resolve) => server.on('listening', resolve));
    const { port } = server.address() as AddressInfo;

    await rawRequest(port, '/public/..\\admin/panel');

    expect(seenByMiddleware).toEqual(['/admin/panel']);
    expect(seenByHandler).toEqual(['/admin/panel']);
  });

  test('Open prefix routes are unaffected', async () => {
    const { port } = await createTestApp();

    const open = await rawRequest(port, '/public/status');
    expect(open.status).toBe(200);

    const health = await rawRequest(port, '/healthz');
    expect(health.status).toBe(200);
  });

  test('Encoded dot segments are resolved before routing (no double-decoding)', async () => {
    const { port } = await createTestApp();

    // %252e decodes once to "%2e" — never to a dot segment — so this must 404
    const response = await rawRequest(
      port,
      '/public/%252e%252e/%252e%252e/admin/panel'
    );

    expect(response.status).toBe(404);
    expect(response.body).not.toContain(PROTECTED_MARKER);
  });

  test('Param values decode %2F to a separator — apps must not use them as fs paths unsanitized', async () => {
    const app = new MikroServe(getTestConfig());
    app.get('/files/:name', (c: any) => c.json({ name: c.params.name }));

    const server = app.start();
    activeServers.push(server);
    await new Promise<void>((resolve) => server.on('listening', resolve));
    const { port } = server.address() as AddressInfo;

    const response = await rawRequest(port, '/files/..%2f..%2fetc%2fpasswd');
    expect(response.status).toBe(200);

    const body = JSON.parse(response.body);
    expect(body.name).toBe('../../etc/passwd');
  });

  test('Unparseable request-target returns 400, not 500', async () => {
    const router = new Router();
    const handler = () => ({ statusCode: 200, body: { ok: true } });
    router.get('/test', handler);

    const mockReq: any = {
      method: 'GET',
      url: 'http://[', // absolute-form with an invalid host — URL parse throws
      headers: { host: 'localhost:3000' },
      on: () => {}
    };

    const mockRes: any = {
      setHeader: () => {},
      getHeader: () => undefined,
      writeHead: () => {},
      write: () => {},
      end: () => {}
    };

    const result = await router.handle(mockReq, mockRes);

    expect(result).not.toBeNull();
    expect(result?.statusCode).toBe(400);
  });
});
