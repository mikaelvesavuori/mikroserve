import fs from 'node:fs';
import type { HandlerResponse } from '../interfaces';

const DEFAULT_CHUNK = 64 * 1024;

/**
 * Headers that frame the response itself. They are refused loudly rather
 * than merged:
 *
 * - `Content-Length` would lie whenever a mid-stream read error truncates
 *   the body (client waits for bytes that never arrive).
 * - `Transfer-Encoding: chunked` on top of the progressive pump would
 *   produce doubly-framed output.
 * - `Connection` is forced to `close` so both lanes print the same
 *   no-resume header.
 *
 * Mikro additionally refuses Content-Length/Transfer-Encoding on live
 * (write-then-return) responses by design — the no-resume law — so the
 * progressive response is always chunked with Connection: close.
 */
const REFUSED_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection'
]);

const sanitizeHeaders = (
  headers?: Record<string, string>
): Record<string, string> => {
  if (!headers) return {};

  const out: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (REFUSED_HEADERS.has(name.toLowerCase()))
      throw new Error(
        `binaryStream: "${name}" is not allowed on a progressive response. ` +
          'It is always chunked with Connection: close (mikro’s no-resume law); ' +
          'a Content-Length would lie if the stream truncated.'
      );
    out[name] = value;
  }

  return out;
};

export interface BinaryStreamOptions {
  res: any;
  path: string;
  contentType?: string;
  status?: number;
  chunkSize?: number;
  /**
   * Extra response headers (e.g. ETag, Cache-Control) so a streamed 200
   * can carry a validator and conditional requests can earn a 304.
   * Content-Length, Transfer-Encoding and Connection are refused loudly.
   */
  headers?: Record<string, string>;
}

/**
 * @description Stream a file to the client progressively, in one code
 * path that runs byte-identically on Node and mikro:
 *
 * - Neither lane sets Content-Length on a progressive response (mikro
 *   refuses it by design — the no-resume law for live responses), so
 *   both emit Transfer-Encoding: chunked; Connection: close is set
 *   explicitly so both lanes print the same no-resume header.
 * - Extra headers (ETag, Cache-Control, …) may be supplied via `headers`;
 *   the framing headers Content-Length, Transfer-Encoding and Connection
 *   are refused loudly because they break the no-resume law or would
 *   lie on a truncated stream.
 * - The first chunk is read synchronously; the rest pumps on loop
 *   turns. Each write frames one chunk, so framing boundaries are
 *   identical on both engines for the same chunk size.
 * - A read error mid-stream truncates the body: the client sees an
 *   incomplete chunked response, never a silently short Content-Length.
 *
 * The handler's return value carries _handled so the adapter skips its
 * whole-response path and the raw response drives itself.
 */
export function binaryStream(options: BinaryStreamOptions): HandlerResponse {
  const { res, path } = options;
  const contentType = options.contentType ?? 'application/octet-stream';
  const status = options.status ?? 200;
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK;
  const headers = sanitizeHeaders(options.headers);

  const size = fs.statSync(path).size;
  const fd = fs.openSync(path, 'r');

  res.writeHead(status, {
    'Content-Type': contentType,
    ...headers,
    Connection: 'close'
  });

  let offset = 0;

  const readChunk = (): Buffer => {
    const len = Math.min(chunkSize, size - offset);
    const buf = Buffer.alloc(len);
    let read = 0;
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    offset += read;
    return read === len ? buf : buf.subarray(0, read);
  };

  const closeAndEnd = () => {
    try {
      fs.closeSync(fd);
    } catch {
      /* fd already gone */
    }
    res.end();
  };

  const pump = () => {
    try {
      res.write(readChunk());
    } catch {
      closeAndEnd();
      return;
    }
    if (offset < size) setTimeout(pump, 0);
    else closeAndEnd();
  };

  res.write(readChunk());
  if (offset < size) setTimeout(pump, 0);
  else closeAndEnd();

  return { statusCode: status, body: null, _handled: true };
}
