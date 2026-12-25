// Mikro-conformance driver for mikroserve.
//
// This file is APPENDED to the esbuild bundle of src/MikroServe.ts (with the
// bundle's `export {...}` tail stripped) by tests/mikro/twin.mjs, and the
// result is executed under BOTH node and mikro. It is written in plain
// JavaScript in mikro's frozen subset: no imports of its own.
// `MikroServe` is the binding the stripped bundle provides at top level.
//
// One row per line of deterministic JSON; the twin runner byte-diffs the two
// transcripts, so node is the oracle and any divergence — or any loud
// refusal from mikro — fails the gate.
//
// The multipart rows are the regression coverage for the MikroServe parser:
// mikro implements indexOf only for Array and String (not Buffer), and the
// parser historically called buffer.indexOf, which threw inside the request
// body read. Do not remove these rows.

const PORT = 29499;
const app = new MikroServe({
  port: PORT,
  host: '127.0.0.1',
  debug: false,
  rateLimit: { enabled: false, requestsPerMinute: 100 }
});

app.get('/hello', (c) => c.json({ ok: true, who: 'mikro' }));
app.get('/echo/:name', (c) => c.json({ echo: c.params.name, q: c.query }));
app.post('/echo-body', (c) => c.json({ got: c.body }));
app.post('/multipart-echo', (c) => {
  const { fields, files } = c.body;
  const describe = (file) =>
    file
      ? {
          filename: file.filename,
          contentType: file.contentType,
          size: file.size,
          data: file.data.toString('utf8')
        }
      : null;
  const list = (value) =>
    Array.isArray(value) ? value.map(describe) : describe(value);
  const out = { fields, attachment: list(files?.attachment) };
  if (files?.extra) out.extra = list(files.extra);
  return c.json(out);
});
const RAW_FIXTURE = 'binary fixture — row 01\nrow 02\nrow 03\nrow 04\nrow 05\n';
app.get('/binary-raw', (c) => {
  const res = c.raw();
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    Connection: 'close'
  });
  res.write(RAW_FIXTURE);
  res.end();
  return { _handled: true };
});

app.start();

const CRLF = '\r\n';
const boundary = 'mikroserve-conformance-boundary';
const part = (headers, content) =>
  '--' + boundary + CRLF + headers.join(CRLF) + CRLF + CRLF + content + CRLF;
const close = '--' + boundary + '--' + CRLF;
const multipartOne =
  part(['Content-Disposition: form-data; name="title"'], 'mikroserve') +
  part(['Content-Disposition: form-data; name="comment"'], 'multipart gate') +
  part(
    [
      'Content-Disposition: form-data; name="attachment"; filename="fixture.txt"',
      'Content-Type: text/plain'
    ],
    'line one\r\nline two\r\nline three'
  ) +
  close;
const multipartTwo =
  part(
    ['Content-Disposition: form-data; name="attachment"; filename="a.bin"'],
    'AAA'
  ) +
  part(
    ['Content-Disposition: form-data; name="attachment"; filename="b.bin"'],
    'BBB'
  ) +
  close;

const base = `http://127.0.0.1:${PORT}`;
const row = (name, status, text) =>
  console.log(`${name} | ${status} | ${JSON.stringify(text)}`);

const request = async (name, path, init) => {
  const response = await fetch(base + path, init);
  row(name, response.status, await response.text());
};

const waitForServer = async () => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${base}/hello`);
      await response.text();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('server did not come up');
};

const run = async () => {
  await waitForServer();

  await request('get-hello', '/hello');
  await request('get-echo-param', '/echo/mikro?q=science&n=1');
  await request('post-echo-body', '/echo-body', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg: 'hi' })
  });
  await request('post-multipart', '/multipart-echo', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: multipartOne
  });
  await request('post-multipart-multi', '/multipart-echo', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: multipartTwo
  });
  await request('get-404', '/nope');
  await request('get-binary-raw', '/binary-raw');

  console.log('driver: done');
  process.exit(0);
};

run().catch((error) => {
  console.log('FATAL:', error?.message ? error.message : String(error));
  process.exit(1);
});
