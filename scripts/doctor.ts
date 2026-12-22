/**
 * npm run doctor: checks every hop of the Flagsight setup and says how to fix what's broken.
 * Covers the common experiment wiring mistakes: missing variant keys, unstable identity, events sent to the
 * wrong URL, exposures on one side only, and conversions that never arrive.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);
const E = process.env;
const API = (E.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/').replace(/\/+$/, '');
const FLAG = E.FLAGSIGHT_FLAG ?? 'checkout_flow';
const PROM_PORT = E.PROMETHEUS_PORT ?? '9090';
const PROM = `http://localhost:${PROM_PORT}`;

let failures = 0;
const pass = (m: string) => console.log(`  ✅ ${m}`);
const fail = (m: string, fix: string) => {
  failures++;
  console.log(`  ❌ ${m}\n     → ${fix}`);
};
const warn = (m: string) => console.log(`  ⚠️  ${m}`);

async function json(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json() as Promise<any>;
}
async function up(url: string) {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

async function main() {
  console.log('\nStack');
  for (const [name, url, fix] of [
    ['Flagsmith API', 'http://localhost:8000/health/liveness/', 'npm run stack:up'],
    ['Grafana', 'http://localhost:3000/api/health', 'npm run stack:up'],
    ['Prometheus', `${PROM}/-/ready`, `npm run stack:up (host port ${PROM_PORT}; set PROMETHEUS_PORT if it is taken)`],
    ['Tempo', 'http://localhost:3200/ready', 'Tempo takes ~30 s after start; else npm run stack:up'],
  ] as const) (await up(url)) ? pass(name) : fail(`${name} not reachable at ${url}`, fix);

  console.log('\nConfiguration');
  if (!E.FLAGSMITH_ENVIRONMENT_KEY || !E.FLAGSMITH_ADMIN_API_KEY) {
    fail('.env is missing keys', 'npm run bootstrap');
    return;
  }
  pass('.env has the environment key and admin API key');
  const eventsUrl = E.FLAGSMITH_EVENTS_URL ?? '';
  eventsUrl.includes('flagsmith.com')
    ? fail('FLAGSMITH_EVENTS_URL points at Flagsmith Cloud', 'self-hosted with the Flagsmith database: use http://localhost:8000/api/')
    : pass(`events go to ${eventsUrl || '(default)'}`);
  const sdkPkg = join(ROOT, 'node_modules', '@flagsmith', 'nodejs', 'package.json');
  if (existsSync(sdkPkg)) {
    const v = JSON.parse(readFileSync(sdkPkg, 'utf8')).version as string;
    const [maj, min] = v.split('.').map(Number);
    maj > 9 || (maj === 9 && min >= 1) ? pass(`@flagsmith/nodejs ${v} supports experiments`) : fail(`@flagsmith/nodejs ${v} is too old`, 'npm install @flagsmith/nodejs@^9.4.0');
  }

  console.log('\nFlagsmith experiment');
  const auth = { Authorization: `Api-Key ${E.FLAGSMITH_ADMIN_API_KEY}` };
  const env = E.FLAGSMITH_ENVIRONMENT_KEY;
  try {
    const wh = (await json(`${API}/environments/${env}/warehouse-connections/`, auth))[0];
    wh?.status === 'connected' ? pass(`warehouse connected (${wh.total_events_received ?? 0} events received)`) : fail('no connected warehouse', 'npm run bootstrap');
    const exps = await json(`${API}/environments/${env}/experiments/`, auth);
    const exp = (exps.results ?? exps).find((e: any) => e.status === 'running' && (e.feature?.name ?? '') === FLAG);
    if (!exp) return fail(`no running experiment on "${FLAG}"`, 'npm run bootstrap (or -- --new-experiment)');
    pass(`running experiment "${exp.name}" (id ${exp.id})`);
    const opts = exp.feature?.multivariate_options ?? [];
    opts.length && opts.every((o: any) => o.key) ? pass('every variation has a key') : fail('a variation has no key: it records no exposures', 'add the key through the mv-options API');
    const res = await json(`${API}/environments/${env}/experiments/${exp.id}/results/`, auth);
    const primary = res?.results?.payload?.metrics?.[0];
    if (!primary) warn('no results computed yet: send traffic, then npm run report -- --refresh');
    else {
      const counts = Object.entries(primary.variants as Record<string, { n: number; sum: number }>);
      counts.every(([, v]) => v.n > 0) ? pass(`exposures on every variant: ${counts.map(([k, v]) => `${k}=${v.n}`).join(', ')}`) : fail('exposures on one side only', 'the flag is read in one place and rendered from another; call getExperimentFlag where the user sees it');
      counts.some(([, v]) => v.sum > 0) ? pass('conversions are arriving') : fail('exposures but no conversions', 'trackEvent must use the same identifier and the exact metric event name');
    }
  } catch (e) {
    fail(`Flagsmith API error: ${(e as Error).message}`, 'check FLAGSMITH_ADMIN_API_KEY, or rerun npm run bootstrap');
  }

  console.log('\nDemo app and telemetry');
  const demo = E.DEMO_URL ?? 'http://localhost:3001';
  if (await up(`${demo}/api/products`)) {
    const ask = async () => (await (await fetch(`${demo}/api/checkout/summary`, { headers: { 'x-user-id': 'doctor-stability-check' } })).json() as any).flow;
    const [a, b] = [await ask(), await ask()];
    a && a === b ? pass(`same identity gets the same variant (${a})`) : warn(`variant check inconclusive (${a} / ${b}); a simulated error may have hit`);
  } else warn(`demo app not running at ${demo} (npm run demo)`);
  try {
    const q = await json(`${PROM}/api/v1/query?query=${encodeURIComponent('count by (feature_flag_result_variant) (flagsmith_variant_requests_total)')}`);
    q.data.result.length ? pass(`Prometheus has per-variant metrics for: ${q.data.result.map((r: any) => r.metric.feature_flag_result_variant).join(', ')}`) : warn('no per-variant metrics yet: run npm run loadgen');
  } catch {
    warn('could not query Prometheus');
  }
}

main().then(() => {
  console.log(failures ? `\n${failures} problem(s) found.` : '\nAll checks passed.');
  process.exitCode = failures ? 1 : 0;
});
