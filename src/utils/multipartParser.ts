/**
 * @description Multipart form-data parser for file uploads and form fields.
 */

export interface MultipartFile {
  filename: string;
  contentType: string;
  data: Buffer;
  size: number;
}

export interface MultipartFormData {
  fields: Record<string, string | string[]>;
  files: Record<string, MultipartFile | MultipartFile[]>;
}

/**
 * @description Index of the first occurrence of `needle` in `buffer` at or
 * after `fromIndex`. A plain byte-scan — works on every Buffer-like and does
 * not rely on `Buffer.prototype.indexOf`, which is unavailable on some
 * runtimes the package supports (e.g. the Mikro engine).
 */
function indexOfSubarray(
  buffer: Buffer,
  needle: Buffer,
  fromIndex = 0
): number {
  if (needle.length === 0) return Math.max(0, fromIndex);
  const lastStart = buffer.length - needle.length;
  for (let i = Math.max(0, fromIndex); i <= lastStart; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (buffer[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

/**
 * @description Parses multipart/form-data from a Buffer.
 */
export function parseMultipartFormData(
  body: Buffer,
  contentType: string
): MultipartFormData {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) {
    throw new Error('Invalid multipart/form-data: missing boundary');
  }

  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuffer = Buffer.from(`--${boundary}`);
  const endBoundaryBuffer = Buffer.from(`--${boundary}--`);

  const fields: Record<string, string | string[]> = {};
  const files: Record<string, MultipartFile | MultipartFile[]> = {};

  const parts = splitByBoundary(body, boundaryBuffer);

  for (const part of parts) {
    if (part.length === 0) continue;
    if (part.equals(endBoundaryBuffer.subarray(boundaryBuffer.length)))
      continue;

    const parsed = parsePart(part);
    if (!parsed) continue;

    const { name, filename, contentType: partContentType, data } = parsed;

    if (filename) {
      // This is a file upload
      const file: MultipartFile = {
        filename,
        contentType: partContentType || 'application/octet-stream',
        data,
        size: data.length
      };

      if (files[name]) {
        // Multiple files with same name
        if (Array.isArray(files[name])) {
          (files[name] as MultipartFile[]).push(file);
        } else {
          files[name] = [files[name] as MultipartFile, file];
        }
      } else {
        files[name] = file;
      }
    } else {
      // This is a regular field
      const value = data.toString('utf8');

      if (fields[name]) {
        // Multiple values with same name
        if (Array.isArray(fields[name])) {
          (fields[name] as string[]).push(value);
        } else {
          fields[name] = [fields[name] as string, value];
        }
      } else {
        fields[name] = value;
      }
    }
  }

  return { fields, files };
}

/**
 * @description Reduce a filename to a safe basename: strip any directory
 * components (both Unix and Windows style), dot segments, and control characters.
 */
function sanitizeFilename(filename: string): string {
  const base = filename
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .pop()
    ?.split('')
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim();

  return base || 'unnamed';
}

/**
 * @description Splits a buffer by boundary markers.
 */
function splitByBoundary(buffer: Buffer, boundary: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;

  while (start < buffer.length) {
    const index = indexOfSubarray(buffer, boundary, start);
    if (index === -1) break;

    if (start !== index) {
      parts.push(buffer.subarray(start, index));
    }

    start = index + boundary.length;

    // Skip CRLF after boundary
    if (
      start < buffer.length &&
      buffer[start] === 0x0d &&
      buffer[start + 1] === 0x0a
    ) {
      start += 2;
    }
  }

  return parts;
}

/**
 * @description Parses a single part of multipart data.
 */
function parsePart(part: Buffer): {
  disposition: string;
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
} | null {
  // Find double CRLF that separates headers from body
  const doubleCRLF = Buffer.from('\r\n\r\n');
  const headerEndIndex = indexOfSubarray(part, doubleCRLF);

  if (headerEndIndex === -1) return null;

  const headersBuffer = part.subarray(0, headerEndIndex);
  const dataBuffer = part.subarray(headerEndIndex + 4);

  const headers = headersBuffer.toString('utf8');
  const headerLines = headers.split('\r\n');

  let disposition = '';
  let name = '';
  let filename: string | undefined;
  let contentType: string | undefined;

  for (const line of headerLines) {
    const lowerLine = line.toLowerCase();

    if (lowerLine.startsWith('content-disposition:')) {
      disposition = line.substring('content-disposition:'.length).trim();

      // Extract name
      const nameMatch = disposition.match(/name="([^"]+)"/);
      if (nameMatch) {
        name = nameMatch[1];
      }

      // Extract filename (sanitize to a plain basename so that a crafted name like
      // "../../etc/passwd" cannot escape the upload directory when saved to disk)
      const filenameMatch = disposition.match(/filename="([^"]*)"/);
      if (filenameMatch) {
        filename = sanitizeFilename(filenameMatch[1]);
      }
    } else if (lowerLine.startsWith('content-type:')) {
      contentType = line.substring('content-type:'.length).trim();
    }
  }

  if (!name) return null;

  // Remove trailing CRLF from data if present
  let data = dataBuffer;
  if (
    data.length >= 2 &&
    data[data.length - 2] === 0x0d &&
    data[data.length - 1] === 0x0a
  ) {
    data = data.subarray(0, data.length - 2);
  }

  return { disposition, name, filename, contentType, data };
}
