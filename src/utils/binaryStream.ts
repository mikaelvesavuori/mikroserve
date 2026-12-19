import fs from 'node:fs';
import type { HandlerResponse } from '../interfaces';

const DEFAULT_CHUNK = 64 * 1024;

export interface BinaryStreamOptions {
  res: any;
  path: string;
  contentType?: string;
  status?: number;
  chunkSize?: number;
}

/**
 * @description Stream a file to the client progressively, in one code
 * path that runs byte-identically on Node and mikro:
 *
 * - Neither lane sets Content-Length on a progressive response (mikro
 *   refuses it by design — the no-resume law for live responses), so
 *   both emit Transfer-Encoding: chunked; Connection: close is set
 *   explicitly so both lanes print the same no-resume header.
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

  const size = fs.statSync(path).size;
  const fd = fs.openSync(path, 'r');

  res.writeHead(status, {
    'Content-Type': contentType,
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
