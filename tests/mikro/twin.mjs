// The mikro-vs-node twin runner for mikroserve.
//
// Builds the src/MikroServe.ts bundle with esbuild (the same recipe the
// vendored census bundle uses), appends the plain-JS driver, and executes
// it under BOTH node and mikro. Transcripts are byte-diffed per row; any
// divergence — including a loud refusal from mikro — fails the gate with
// the differing lines printed.
//
// Usage:  npm run test:mikro
// Env:    MIKRO_BIN — path to the mikro binary (default: ../mikro/build/mikro)
//
// Scratch files land in build/mikro-conformance/ (gitignored via build/).

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const buildDir = join(repoRoot, 'build', 'mikro-conformance');
const mikroBin =
  process.env.MIKRO_BIN || resolve(repoRoot, '..', 'mikro', 'build', 'mikro');

if (!existsSync(mikroBin)) {
  console.error(`twin: mikro binary not found at "${mikroBin}".`);
  console.error(
    'twin: build it first (make -C ../mikro) or set MIKRO_BIN=/path/to/mikro'
  );
  process.exit(1);
}

const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild');
if (!existsSync(esbuild)) {
  console.error(
    'twin: esbuild not found at node_modules/.bin/esbuild — run npm install first'
  );
  process.exit(1);
}

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });

// Bundle src/MikroServe.ts, strip the export tail, append the driver.
const bundleOut = join(buildDir, 'bundle.mjs');
try {
  execFileSync(
    esbuild,
    [
      'src/MikroServe.ts',
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node24',
      `--outfile=${bundleOut}`
    ],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit'] }
  );
} catch {
  console.error('twin: esbuild failed');
  process.exit(1);
}
const bundle = readFileSync(bundleOut, 'utf8');
const exportAt = bundle.search(/^export \{/m);
if (exportAt === -1) {
  console.error(
    "twin: could not find the bundle's `export {` tail — mikroserve build output changed shape?"
  );
  process.exit(1);
}
const driver = readFileSync(
  join(repoRoot, 'tests', 'mikro', 'driver.mjs'),
  'utf8'
);
const smokeOut = join(buildDir, 'smoke.mjs');
writeFileSync(smokeOut, bundle.slice(0, exportAt) + driver);

const engines = [
  { name: 'node', cmd: process.execPath },
  { name: 'mikro', cmd: mikroBin }
];

const outputs = engines.map((engine) => {
  const result = spawnSync(engine.cmd, [smokeOut], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status
  };
});

const [node, mikro] = outputs;
writeFileSync(join(buildDir, 'full-node.txt'), node.stdout);
writeFileSync(join(buildDir, 'full-mikro.txt'), mikro.stdout);

if (node.stdout === mikro.stdout && node.status === 0 && mikro.status === 0) {
  console.log('twin: ok (mikroserve ≡ node under mikro, all rows)');
  process.exit(0);
}

console.error(
  `twin: DIVERGED (node exit ${node.status}, mikro exit ${mikro.status})`
);
const nodeLines = node.stdout.split('\n');
const mikroLines = mikro.stdout.split('\n');
const max = Math.max(nodeLines.length, mikroLines.length);
let shown = 0;
for (let i = 0; i < max && shown < 10; i += 1) {
  if (nodeLines[i] !== mikroLines[i]) {
    console.error(`  line ${i + 1}:`);
    console.error(`    node : ${JSON.stringify(nodeLines[i])}`);
    console.error(`    mikro: ${JSON.stringify(mikroLines[i])}`);
    shown += 1;
  }
}
if (mikro.stderr.trim())
  console.error(
    `  mikro stderr: ${mikro.stderr.trim().split('\n').slice(0, 5).join('\n  ')}`
  );
if (node.stderr.trim())
  console.error(
    `  node stderr: ${node.stderr.trim().split('\n').slice(0, 5).join('\n  ')}`
  );
console.error(
  `  full transcripts: ${join(buildDir, 'full-node.txt')} / ${join(buildDir, 'full-mikro.txt')}`
);
process.exit(1);
