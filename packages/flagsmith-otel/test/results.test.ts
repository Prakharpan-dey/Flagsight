import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FlagsmithApiError, FlagsmithResultsClient, formatReport } from '../src/index.js';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));
const API = 'http://flagsmith.test/api/v1/';
const KEY = 'ser.SECRET-KEY-should-never-be-printed';

type Route = (url: URL, init: RequestInit) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined;

/** A fake fetch that answers from routes and records every call. */
function fakeFetch(route: Route) {
  const calls: { url: string; method: string; auth: string | null }[] = [];
  const fn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url: url.pathname + url.search, method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization') });
    const r = route(url, init) ?? { status: 404, body: { detail: 'Not found.' } };
    return new Response(r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return { fn, calls };
}

const client = (route: Route, extra: Partial<ConstructorParameters<typeof FlagsmithResultsClient>[0]> = {}) => {
  const f = fakeFetch(route);
  return { c: new FlagsmithResultsClient({ apiUrl: API, apiKey: KEY, environmentKey: 'envkey', fetch: f.fn, sleep: async () => {}, ...extra }), calls: f.calls };
};

const standard: Route = (url) => {
  const p = url.pathname;
  if (p.endsWith('/experiments/')) return { status: 200, body: fixture('list.json') };
  const m = /experiments\/(\d+)\/(results\/)?$/.exec(p);
  if (m && !m[2]) return { status: 200, body: fixture(`experiment-${m[1]}.json`) };
  if (m && m[2]) return { status: 200, body: fixture(`results-${m[1]}.json`) };
  return undefined;
};

describe('FlagsmithResultsClient', () => {
  it('reads a real experiment report: metrics, roles, intervals, start time and as-of', async () => {
    const { c, calls } = client(standard);
    const r = await c.report(4);
    expect(r).toMatchObject({ experimentId: 4, name: 'One-click checkout v4', status: 'running', flag: 'checkout_flow' });
    expect(r.startedAt).toBe('2026-11-29T13:08:27.619051Z');
    expect(r.asOf).toBeTruthy();
    expect(r.metrics.map((m) => [m.name, m.role, m.primary])).toEqual([
      ['Purchase', 'goal', true],
      ['Latency guardrail (mean ms)', 'guardrail', false],
      ['Error guardrail', 'guardrail', false],
    ]);
    const latency = r.metrics[1];
    expect(latency.control!.n).toBeGreaterThan(1000);
    expect(latency.variants[0].variant).toBe('one_click');
    // lift is raw (variant / control - 1), not flipped for "should not increase": slower means positive
    expect(latency.variants[0].lift).toBeGreaterThan(1.5);
    expect(calls.every((call) => call.auth === `Api-Key ${KEY}`)).toBe(true);
  });

  it('finds the experiment for a flag, preferring the running one', async () => {
    const { c } = client(standard);
    expect((await c.findExperiment('checkout_flow'))?.id).toBe(4);
  });

  it('returns undefined for a flag without an experiment, never another flag\'s experiment', async () => {
    const { c } = client(standard);
    expect(await c.findExperiment('chekout_flow')).toBeUndefined();
  });

  it('follows pagination', async () => {
    const all = fixture('list.json');
    const { c, calls } = client((url) => {
      if (url.searchParams.get('page') === '2') return { status: 200, body: { ...all, results: all.results.slice(2), next: null } };
      if (url.pathname.endsWith('/experiments/')) return { status: 200, body: { ...all, results: all.results.slice(0, 2), next: `${API}environments/envkey/experiments/?page=2` } };
      return undefined;
    });
    expect((await c.listExperiments()).map((e) => e.id)).toEqual([4, 3, 2, 1]);
    expect(calls).toHaveLength(2);
  });

  it('retries a rate-limited read, then fails loudly instead of reading the error as results', async () => {
    let n = 0;
    const { c, calls } = client(() => { n++; return { status: 429, body: { detail: 'Request was throttled.' } }; });
    await expect(c.report(4)).rejects.toThrow(FlagsmithApiError);
    expect(n).toBeGreaterThanOrEqual(4); // first try plus three retries, for at least one of the two reads
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('recovers when a retry succeeds', async () => {
    let first = true;
    const { c } = client((url, init) => {
      if (first && url.pathname.endsWith('/results/')) { first = false; return { status: 503 }; }
      return standard(url, init);
    });
    expect((await c.report(4)).metrics).toHaveLength(3);
  });

  it('treats 429 on refresh as "rate limited", not an error', async () => {
    const { c } = client((url) => (url.pathname.endsWith('/refresh/') ? { status: 429 } : undefined));
    expect(await c.refresh(4)).toBe(false);
  });

  it('explains auth failures without printing the key', async () => {
    const { c } = client(() => ({ status: 401, body: { detail: 'Invalid API key.' } }));
    const err = await c.report(4).catch((e: Error) => e);
    expect(err).toBeInstanceOf(FlagsmithApiError);
    expect((err as Error).message).toMatch(/401.*check the API key/);
    expect((err as Error).message).not.toContain(KEY);
  });

  it('rejects an unexpected response shape instead of reporting "no data"', async () => {
    const { c } = client((url, init) => (url.pathname.endsWith('/4/') ? { status: 200, body: { id: 4, name: 'x' } } : standard(url, init)));
    await expect(c.report(4)).rejects.toThrow(/expected an object with a "metrics" list/);
    const bad = client((url, init) => (url.pathname.endsWith('/results/') ? { status: 200, body: { results: { payload: { metrics: 'nope' } } } } : standard(url, init)));
    await expect(bad.c.report(4)).rejects.toThrow(/payload.metrics/);
  });

  it('waits for newer results after a refresh', async () => {
    let refreshed = false;
    const { c } = client((url, init) => {
      if (url.pathname.endsWith('/refresh/')) { refreshed = true; return { status: 202 }; }
      if (url.pathname.endsWith('/4/results/') && refreshed) {
        const body = fixture('results-4.json');
        body.results.as_of = '2026-12-01T00:00:00Z';
        return { status: 200, body };
      }
      return standard(url, init);
    });
    const r = await c.refreshAndWait(4, 10_000, 1);
    expect(r.refreshed).toBe(true);
    expect(r.report.asOf).toBe('2026-12-01T00:00:00Z');
  });

  it('formats a report with the gate verdict and margins', async () => {
    const { c } = client(standard);
    const text = formatReport(await c.report(4));
    expect(text).toContain('[PRIMARY] Purchase');
    expect(text).toMatch(/FAIL \(margin 5%\)/);
    expect(text).toMatch(/Gate: /);
  });
});
