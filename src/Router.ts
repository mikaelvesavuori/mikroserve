import { URL } from 'node:url';

import { binaryStream } from './utils/binaryStream.js';
import type {
  Context,
  HandlerResponse,
  Middleware,
  PathPattern,
  RequestType,
  ResponseHelpers,
  ResponseType,
  Route,
  RouteHandler
} from './interfaces/index.js';

/**
 * @description Build the binaryStream context helper bound to a raw response.
 * The third argument accepts either a status override or the headers object
 * (top-level default status is 200; on c.status(N) it is N).
 */
const makeBinaryStream = (res: ResponseType, defaultStatus: number) => {
  return (
    path: string,
    contentType = 'application/octet-stream',
    statusOrHeaders?: number | Record<string, string>,
    headers?: Record<string, string>
  ) => {
    let status = defaultStatus;
    let resolvedHeaders = headers;

    if (typeof statusOrHeaders === 'number') status = statusOrHeaders;
    else if (statusOrHeaders) resolvedHeaders = statusOrHeaders;

    return binaryStream({
      res: res as any,
      path,
      contentType,
      status,
      headers: resolvedHeaders
    });
  };
};

/**
 * @description Router class to manage routes and middleware.
 */
export class Router {
  private routes: Route[] = [];
  private globalMiddlewares: Middleware[] = [];
  private pathPatterns: Map<string, PathPattern> = new Map();

  /**
   * @description Add a global middleware.
   */
  public use(middleware: Middleware): this {
    this.globalMiddlewares.push(middleware);
    return this;
  }

  /**
   * @description Register a GET route.
   */
  public get(path: string, ...handlers: (RouteHandler | Middleware)[]): this {
    const handler = handlers.pop() as RouteHandler;
    return this.register('GET', path, handler, handlers as Middleware[]);
  }

  /**
   * @description Register a POST route.
   */
  public post(path: string, ...handlers: (RouteHandler | Middleware)[]): this {
    const handler = handlers.pop() as RouteHandler;
    return this.register('POST', path, handler, handlers as Middleware[]);
  }

  /**
   * @description Register a PUT route.
   */
  public put(path: string, ...handlers: (RouteHandler | Middleware)[]): this {
    const handler = handlers.pop() as RouteHandler;
    return this.register('PUT', path, handler, handlers as Middleware[]);
  }

  /**
   * @description Register a DELETE route.
   */
  public delete(
    path: string,
    ...handlers: (RouteHandler | Middleware)[]
  ): this {
    const handler = handlers.pop() as RouteHandler;
    return this.register('DELETE', path, handler, handlers as Middleware[]);
  }

  /**
   * @description Register a PATCH route.
   */
  public patch(path: string, ...handlers: (RouteHandler | Middleware)[]): this {
    const handler = handlers.pop() as RouteHandler;
    return this.register('PATCH', path, handler, handlers as Middleware[]);
  }

  /**
   * @description Register a route for any HTTP method.
   */
  public any(path: string, ...handlers: (RouteHandler | Middleware)[]): this {
    const handler = handlers.pop() as RouteHandler;
    const middlewares = handlers as Middleware[];

    this.register('GET', path, handler, middlewares);
    this.register('POST', path, handler, middlewares);
    this.register('PUT', path, handler, middlewares);
    this.register('DELETE', path, handler, middlewares);
    this.register('PATCH', path, handler, middlewares);
    this.register('OPTIONS', path, handler, middlewares);

    return this;
  }

  /**
   * @description Register an OPTIONS route.
   */
  public options(
    path: string,
    ...handlers: (RouteHandler | Middleware)[]
  ): this {
    const handler = handlers.pop() as RouteHandler;
    return this.register('OPTIONS', path, handler, handlers as Middleware[]);
  }

  /**
   * @description Match a request to a route.
   */
  public match(
    method: string,
    path: string
  ): { route: Route; params: Record<string, string> } | null {
    for (const route of this.routes) {
      if (route.method !== method) continue;

      const pathPattern = this.pathPatterns.get(route.path);
      if (!pathPattern) continue;

      const match = pathPattern.pattern.exec(path);
      if (!match) continue;

      const params: Record<string, string> = {};
      pathPattern.paramNames.forEach((name, index) => {
        const rawValue = match[index + 1] || '';
        // Path params are percent-encoded per the URL spec; decode them so
        // handlers receive the actual value (falling back to the raw value
        // if it contains invalid percent sequences)
        try {
          params[name] = decodeURIComponent(rawValue);
        } catch {
          params[name] = rawValue;
        }
      });

      return { route, params };
    }

    return null;
  }

  /**
   * @description Handle a request and find the matching route.
   */
  public async handle(
    req: RequestType,
    res: ResponseType
  ): Promise<HandlerResponse | null> {
    const method = req.method || 'GET';

    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      // A request-target that cannot be parsed is a client error (400),
      // not a server fault (500)
      return {
        statusCode: 400,
        body: {
          error: 'Bad Request',
          message: 'The request URL could not be parsed',
          code: 'BAD_REQUEST'
        }
      };
    }

    const path = url.pathname;

    const matched = this.match(method, path);

    if (!matched) return null;

    const { route, params } = matched;

    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });

    const context: Context = {
      req,
      res: res as any,
      params,
      query,
      // @ts-expect-error
      body: req.body || {},
      headers: req.headers,
      path,
      state: {},
      raw: () => res,
      binary: (
        content: Buffer,
        contentType = 'application/octet-stream',
        status = 200
      ) => ({
        statusCode: status,
        body: content,
        headers: {
          'Content-Type': contentType,
          'Content-Length': content.length.toString()
        },
        isRaw: true
      }),
      binaryStream: makeBinaryStream(res, 200),
      text: (content: any, status = 200) => ({
        statusCode: status,
        body: content,
        headers: { 'Content-Type': 'text/plain' }
      }),
      form: (content: any, status = 200) => ({
        statusCode: status,
        body: content,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      }),
      json: (content: any, status = 200) => ({
        statusCode: status,
        body: content,
        headers: { 'Content-Type': 'application/json' }
      }),
      html: (content: any, status = 200) => ({
        statusCode: status,
        body: content,
        headers: { 'Content-Type': 'text/html' }
      }),
      redirect: (url: string, status = 302) => ({
        statusCode: status,
        body: null,
        headers: { Location: url }
      }),
      status: function (code: number): ResponseHelpers {
        return {
          raw: () => res,
          binary: (content, contentType = 'application/octet-stream') => ({
            statusCode: code,
            body: content,
            headers: {
              'Content-Type': contentType,
              'Content-Length': content.length.toString()
            },
            isRaw: true
          }),
          binaryStream: makeBinaryStream(res, code),
          text: (content) => ({
            statusCode: code,
            body: content,
            headers: { 'Content-Type': 'text/plain' }
          }),
          json: (data) => ({
            statusCode: code,
            body: data,
            headers: { 'Content-Type': 'application/json' }
          }),
          html: (content) => ({
            statusCode: code,
            body: content,
            headers: { 'Content-Type': 'text/html' }
          }),
          form: (content) => ({
            statusCode: code,
            body: content,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
          }),
          redirect: (url, redirectStatus = 302) => ({
            statusCode: redirectStatus,
            body: null,
            headers: { Location: url }
          }),
          status: (updatedCode) => this.status(updatedCode)
        };
      }
    };

    // Combine global and route middlewares
    const middlewares = [...this.globalMiddlewares, ...route.middlewares];

    // Execute middleware chain
    return this.executeMiddlewareChain(context, middlewares, route.handler);
  }

  /**
   * @description Register a route with specified method.
   */
  private register(
    method: string,
    path: string,
    handler: RouteHandler,
    middlewares: Middleware[] = []
  ): this {
    this.routes.push({ method, path, handler, middlewares });
    this.pathPatterns.set(path, this.createPathPattern(path));
    return this;
  }

  /**
   * @description Escape characters that have a special meaning in regular expressions.
   */
  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * @description Create a regex pattern for path matching.
   */
  private createPathPattern(path: string): PathPattern {
    const paramNames: string[] = [];

    const isWildcard = path.endsWith('/*');
    const segmentSource = isWildcard ? path.slice(0, -2) : path;

    // Build the pattern piece by piece, escaping static segments so that
    // characters like '.' or '+' in route paths are matched literally
    let pattern = '';
    let lastIndex = 0;

    for (const match of segmentSource.matchAll(/\/:[^/]+/g)) {
      const index = match.index ?? 0;
      pattern += this.escapeRegExp(segmentSource.slice(lastIndex, index));
      paramNames.push(match[0].slice(2));
      pattern += '/([^/]+)';
      lastIndex = index + match[0].length;
    }

    pattern += this.escapeRegExp(segmentSource.slice(lastIndex));

    if (isWildcard) {
      pattern += '(?:/(.*))?';
      paramNames.push('wildcard');
    } else if (pattern.endsWith('/')) pattern = `${pattern.slice(0, -1)}/?`;
    else pattern += '/?';

    return {
      pattern: new RegExp(`^${pattern}$`),
      paramNames
    };
  }

  /**
   * @description Execute middleware chain and final handler.
   */
  private async executeMiddlewareChain(
    context: Context,
    middlewares: Middleware[],
    finalHandler: RouteHandler
  ): Promise<HandlerResponse> {
    let currentIndex = 0;

    const next = async (): Promise<HandlerResponse> => {
      if (currentIndex < middlewares.length) {
        const middleware = middlewares[currentIndex++];
        return middleware(context, next);
      }

      return finalHandler(context);
    };

    return next();
  }
}
