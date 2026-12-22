/**
 * Black-box tests of the built CLI (dist/cli.cjs) against a local fake Flagsmith API serving real
 * recorded responses. `npm test` builds the package first.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = join(__dirname, '..', 'dist', 'cli.cjs');
const KEY = 'ser.SECRET-KEY-should-never-be-printed';
const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8');

let server: Server;
let apiUrl: string;
/** Skews the traffic split of the recorded results, as a broken assignment would. */
let srm = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.headers.authorization !== `Api-Key ${KEY}`) { res.writeHead(401).end('{"detail":"Invalid API key."}'); return; }
    const p = (req.url ?? '').split('?')[0];
    let body: string | undefined;
    if (p.endsWith('/experiments/')) body = fixture('list.json');
    const m = /experiments\/(\d+)\/(results\/)?$/.exec(p);
    if (m && ['3', '4'].includes(m[1])) {
      body = fixture(m[2] ? `results-${m[1]}.json` : `experiment-${m[1]}.json`);
      if (m[2] && srm) { const j = JSON.parse(body); for (const x of j.results.payload.metrics) x.variants.control.n = 9000; body = JSON.stringify(j); }
    }
    if (body) res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    else res.writeHead(404).end('{"detail":"Not found."}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/`;
});
afterAll(() => server.close());

function run(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: opts.cwd ?? mkdtempSync(join(tmpdir(), 'flagsight-cli-')),
      env: { PATH: process.env.PATH ?? '', FLAGSMITH_API_URL: apiUrl, FLAGSMITH_API_KEY: KEY, FLAGSMITH_ENVIRONMENT_KEY: 'envkey', ...opts.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// The fixtures were recorded on 2026-11-29, so allow old results in these tests.
const DECIDE = ['--min-exposures', '500', '--min-runtime', '1m', '--max-age', '3650d'];

describe('flagsight gate', () => {
  it('exits 1 when a guardrail fails (experiment 4)', async () => {
    const r = await run(['gate', '--flag', 'checkout_flow', ...DECIDE]);
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/Gate: FAIL/);
    expect(r.stdout + r.stderr).not.toContain(KEY);
  });

  it('exits 3 when it cannot decide yet (experiment 3: error interval too wide)', async () => {
    const r = await run(['gate', '--experiment', '3', ...DECIDE]);
    expect(r.code).toBe(3);
    expect(r.stdout).toMatch(/Gate: UNDECIDABLE/);
  });

  it('exits 0 for undecidable with --on-inconclusive pass', async () => {
    const r = await run(['gate', '--experiment', '3', ...DECIDE, '--on-inconclusive', 'pass']);
    expect(r.code).toBe(0);
  });

  it('exits 0 when every guardrail is within its margin, using a config file', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'flagsight-cfg-'));
    writeFileSync(join(cwd, 'flagsight.config.yml'), [
      'experiment: { id: 3 }',
      'required: { min_exposures: 500, min_runtime: 1m }',
      'defaults: { margin: 5%, max_age: 3650d }',
      'metrics:',
      '  "Error guardrail": { margin: 30% }',
    ].join('\n'));
    const r = await run(['gate'], { cwd });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Gate: PASS/);
    expect(r.stdout).toMatch(/traffic split was not checked/); // experiment 3 has no rollout in the recording
  });

  it('exits 4 on sample ratio mismatch', async () => {
    srm = true;
    try {
      const r = await run(['gate', '--experiment', '4', ...DECIDE]);
      expect(r.code).toBe(4);
      expect(r.stdout).toMatch(/sample ratio mismatch/);
    } finally {
      srm = false;
    }
  });

  it('exits 2 without a decision point (min exposures and runtime are required)', async () => {
    const r = await run(['gate', '--experiment', '4']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/needs a decision point/);
  });

  it('exits 2 for a flag without an experiment, instead of judging another one', async () => {
    const r = await run(['gate', '--flag', 'no_such_flag', ...DECIDE]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no experiment found for flag "no_such_flag"/);
  });

  it('exits 2 on a bad API key, without printing the key', async () => {
    const r = await run(['gate', '--experiment', '4', ...DECIDE], { env: { FLAGSMITH_API_KEY: 'wrong-key' } });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/401/);
    expect(r.stderr).not.toContain('wrong-key');
  });

  it('exits 2 for bad input', async () => {
    expect((await run(['gate', '--experiment', 'abc', ...DECIDE])).code).toBe(2);
    expect((await run(['gate', '--bogus'])).code).toBe(2);
    expect((await run(['deploy'])).code).toBe(2);
  });

  it('prints machine-readable JSON and writes a GitHub job summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flagsight-gh-'));
    const summary = join(dir, 'summary.md');
    writeFileSync(summary, '');
    const r = await run(['gate', '--experiment', '4', ...DECIDE, '--json'], { env: { GITHUB_STEP_SUMMARY: summary } });
    const out = JSON.parse(r.stdout);
    expect(out.gate).toMatchObject({ status: 'fail', exitCode: 1, experimentId: 4 });
    expect(readFileSync(summary, 'utf8')).toMatch(/Flagsight gate: FAIL/);
  });

  it('keeps a FAIL sticky through the state file', async () => {
    const state = join(mkdtempSync(join(tmpdir(), 'flagsight-state-')), 'state.json');
    expect((await run(['gate', '--experiment', '4', ...DECIDE, '--state', state])).code).toBe(1);
    const again = await run(['gate', '--experiment', '4', ...DECIDE, '--state', state]);
    expect(again.code).toBe(1);
    expect(JSON.parse(readFileSync(state, 'utf8')).evaluations).toHaveLength(2);
  });
});

describe('flagsight report', () => {
  it('prints every metric and exits 0 even when the gate would fail', async () => {
    const r = await run(['report', '--flag', 'checkout_flow']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('[GUARDRAIL] Latency guardrail (mean ms)');
  });
  it('shows help', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/gate exit codes/);
  });
});
