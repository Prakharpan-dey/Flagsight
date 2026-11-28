/**
 * Simulated shoppers for the checkout demo. SYNTHETIC TRAFFIC: results describe this simulation, not real users.
 *
 *   npm run loadgen                 # 1,000 users
 *   npm run loadgen -- --users 3000 --concurrency 30
 *
 * Each user keeps one stable id for all of their requests (a new id per request would reshuffle variants).
 */
import { randomBytes } from 'node:crypto';

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
};
// --minutes N keeps sending new shoppers for N minutes (alerts need sustained traffic); otherwise --users N.
const MINUTES = arg('minutes', 0);
const DEADLINE = MINUTES > 0 ? Date.now() + MINUTES * 60_000 : 0;
const USERS = MINUTES > 0 ? Number.MAX_SAFE_INTEGER : arg('users', 1000);
const PACE_MS = MINUTES > 0 ? arg('pace', 400) : 0; // per-worker pause in --minutes mode
const CONCURRENCY = arg('concurrency', 25);
const BASE = process.env.DEMO_URL ?? 'http://localhost:3001';
// Simulated purchase intent once the checkout loads. One-click converts better, by design.
const BUY_RATE: Record<string, number> = { control: 0.08, one_click: 0.12 };

const run = randomBytes(3).toString('hex');
type Stats = { users: number; summaryErrors: number; buyers: number; purchases: number; checkoutErrors: number };
const stats: Record<string, Stats> = {};
let done = 0;
let next = 0;

async function call(path: string, user: string, method = 'GET') {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'x-user-id': user, 'content-type': 'application/json' },
    body: method === 'POST' ? '{}' : undefined,
  });
  return { ok: res.ok, body: (await res.json().catch(() => ({}))) as { flow?: string } };
}

async function shopper(user: string) {
  await call('/api/products', user);
  const summary = await call('/api/checkout/summary', user);
  // On an error we still learn the variant from the order attempt below; for stats use a fallback.
  const flow = summary.body.flow ?? 'unknown';
  const s = (stats[flow] ??= { users: 0, summaryErrors: 0, buyers: 0, purchases: 0, checkoutErrors: 0 });
  s.users++;
  if (!summary.ok) {
    s.summaryErrors++;
    return; // the page failed to load: the shopper leaves
  }
  if (Math.random() >= (BUY_RATE[flow] ?? 0)) return;
  s.buyers++;
  const order = await call('/api/checkout', user, 'POST');
  if (order.ok) s.purchases++;
  else s.checkoutErrors++;
}

async function worker() {
  while (next < USERS && (!DEADLINE || Date.now() < DEADLINE)) {
    if (PACE_MS) await new Promise((r) => setTimeout(r, PACE_MS));
    const user = `shopper-${run}-${next++}`;
    try {
      await shopper(user);
    } catch (e) {
      console.error(`request failed: ${(e as Error).message}. Is the demo running? (npm run demo)`);
      process.exit(1);
    }
    if (++done % 100 === 0) process.stdout.write(`  ${done}${DEADLINE ? "" : "/" + USERS} shoppers\r`);
  }
}

async function main() {
  const started = Date.now();
  console.log(`Sending ${DEADLINE ? `shoppers for ${MINUTES} min` : `${USERS} simulated shoppers`} to ${BASE} (run ${run}, concurrency ${CONCURRENCY})...`);
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`\nDone in ${seconds} s. What the simulation did (Flagsmith computes the real results):`);
  console.table(stats);
  console.log('"unknown" = the checkout page failed before showing a variant. Events reach Flagsmith within seconds; then: npm run report -- --refresh');
}

void main();
