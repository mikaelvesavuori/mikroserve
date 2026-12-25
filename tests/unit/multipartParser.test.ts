import { describe, expect, test } from 'vitest';

import { parseMultipartFormData } from '../../src/utils/multipartParser.js';

const buildMultipartBody = (
  boundary: string,
  parts: Array<{ headers: string[]; content: Buffer | string }>
): Buffer => {
  const chunks: Buffer[] = [];

  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    chunks.push(Buffer.from(`${part.headers.join('\r\n')}\r\n\r\n`));
    chunks.push(
      Buffer.isBuffer(part.content)
        ? part.content
        : Buffer.from(part.content, 'utf8')
    );
    chunks.push(Buffer.from('\r\n'));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`));

  return Buffer.concat(chunks);
};

describe('parseMultipartFormData', () => {
  const boundary = 'test-boundary-123';
  const contentType = `multipart/form-data; boundary=${boundary}`;

  test('It should parse regular fields and files', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: ['Content-Disposition: form-data; name="username"'],
        content: 'john_doe'
      },
      {
        headers: [
          'Content-Disposition: form-data; name="avatar"; filename="photo.jpg"',
          'Content-Type: image/jpeg'
        ],
        content: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01])
      }
    ]);

    const { fields, files } = parseMultipartFormData(body, contentType);

    expect(fields.username).toBe('john_doe');

    const file = files.avatar as { filename: string; size: number };
    expect(file.filename).toBe('photo.jpg');
    expect(file.size).toBe(5);
  });

  test('It should strip Unix-style path components from filenames', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="upload"; filename="../../../etc/passwd"'
        ],
        content: 'malicious'
      }
    ]);

    const { files } = parseMultipartFormData(body, contentType);
    const file = files.upload as { filename: string };
    expect(file.filename).toBe('passwd');
  });

  test('It should collect multiple files with the same name into an array', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="attachment"; filename="a.txt"'
        ],
        content: 'first'
      },
      {
        headers: [
          'Content-Disposition: form-data; name="attachment"; filename="b.txt"'
        ],
        content: 'second'
      }
    ]);

    const { files } = parseMultipartFormData(body, contentType);
    expect(Array.isArray(files.attachment)).toBe(true);
    const list = files.attachment as Array<{ filename: string; data: Buffer }>;
    expect(list.map((file) => file.filename)).toEqual(['a.txt', 'b.txt']);
    expect(list[0].data.toString('utf8')).toBe('first');
    expect(list[1].data.toString('utf8')).toBe('second');
  });

  test('It should collect multiple values for the same field into an array', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: ['Content-Disposition: form-data; name="tag"'],
        content: 'one'
      },
      {
        headers: ['Content-Disposition: form-data; name="tag"'],
        content: 'two'
      }
    ]);

    const { fields } = parseMultipartFormData(body, contentType);
    expect(fields.tag).toEqual(['one', 'two']);
  });

  test('It should preserve binary bytes and reject a missing boundary', () => {
    const payload = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0xff, 0xfe
    ]);
    const body = buildMultipartBody(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="bin"; filename="b.bin"',
          'Content-Type: application/octet-stream'
        ],
        content: payload
      }
    ]);

    const { files } = parseMultipartFormData(body, contentType);
    const file = files.bin as { data: Buffer; size: number };
    expect(file.size).toBe(payload.length);
    expect(file.data.equals(payload)).toBe(true);

    expect(() => parseMultipartFormData(body, 'multipart/form-data')).toThrow(
      'Invalid multipart/form-data: missing boundary'
    );
  });

  test('It should strip Windows-style path components from filenames', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="upload"; filename="C:\\fakepath\\secrets.txt"'
        ],
        content: 'malicious'
      }
    ]);

    const { files } = parseMultipartFormData(body, contentType);
    const file = files.upload as { filename: string };
    expect(file.filename).toBe('secrets.txt');
  });

  test('It should fall back to a safe name when the filename is only path segments', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="upload"; filename="../../"'
        ],
        content: 'malicious'
      }
    ]);

    const { files } = parseMultipartFormData(body, contentType);
    const file = files.upload as { filename: string };
    expect(file.filename).toBe('unnamed');
  });

  test('It should preserve normal nested-looking filenames as a basename', () => {
    const body = buildMultipartBody(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="upload"; filename="reports/2026/summary.pdf"'
        ],
        content: 'data'
      }
    ]);

    const { files } = parseMultipartFormData(body, contentType);
    const file = files.upload as { filename: string };
    expect(file.filename).toBe('summary.pdf');
  });
});
