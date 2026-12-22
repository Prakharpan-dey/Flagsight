import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyStickyState, configHash, evaluateGate, guardrailVerdict, goalVerdict, parseReport, type GateConfig } from '../src/index.js';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));
/** Experiment 4: one_click wins purchases but is ~3x slower and fails twice as often (real Flagsmith output). */
const failing = () => parseReport(4, fixture('experiment-4.json'), fixture('results-4.json'));
/** Experiment 3: the fixed one_click; latency +1.0% [-0.1%, +2.0%], errors -11% with a wide interval. */
const fixed = () => parseReport(3, fixture('experiment-3.json'), fixture('results-3.json'));

/** A moment when both fixtures are fresh and have run long enough. */
const NOW = new Date('2026-11-29T13:30:00Z');
const DECIDE: GateConfig = { minExposures: 500, minRuntimeMs: 0, maxAgeMs: 365 * 86_400_000 };

describe('guardrailVerdict (non-inferiority margin on Flagsmith\'s interval)', () => {
  const cases: [string, string, number, number, number, string][] = [
    // direction, label, ciLow, ciHigh, margin, expected
    ['not_increase', 'tiny but certain regression passes within the margin', 0.001, 0.005, 0.05, 'pass'],
    ['not_increase', 'clearly worse than the margin fails', 0.08, 0.12, 0.05, 'fail'],
    ['not_increase', 'wide interval from little data is inconclusive, never a pass', -0.4, 0.6, 0.05, 'inconclusive'],
    ['not_increase', 'upper bound exactly at the margin passes', -0.02, 0.05, 0.05, 'pass'],
    ['not_increase', 'lower bound exactly at the margin is not a fail', 0.05, 0.09, 0.05, 'inconclusive'],
    ['not_increase', 'zero margin: an interval crossing zero is inconclusive', -0.01, 0.02, 0, 'inconclusive'],
    ['not_decrease', 'mirror: small certain drop passes', -0.004, -0.001, 0.05, 'pass'],
    ['not_decrease', 'mirror: clear drop fails', -0.2, -0.1, 0.05, 'fail'],
    ['not_decrease', 'mirror: wide interval is inconclusive', -0.3, 0.3, 0.05, 'inconclusive'],
  ];
  it.each(cases)('%s: %s', (direction, _label, ciLow, ciHigh, margin, expected) => {
    expect(guardrailVerdict(direction, { ciLow, ciHigh }, margin).verdict).toBe(expected);
  });

  it('is insufficient when Flagsmith has no interval yet', () => {
    expect(guardrailVerdict('not_increase', undefined, 0.05).verdict).toBe('insufficient');
    expect(guardrailVerdict('not_increase', { ciLow: Number.NaN, ciHigh: 0.1 }, 0.05).verdict).toBe('insufficient');
  });

  it('converts an absolute margin with the control value, and refuses when control is zero', () => {
    // control error rate 2%: an absolute margin of 0.5 points is a relative margin of 25%
    expect(guardrailVerdict('not_increase', { ciLow: -0.1, ciHigh: 0.2 }, { absolute: 0.005 }, 0.02).verdict).toBe('pass');
    expect(guardrailVerdict('not_increase', { ciLow: 0.3, ciHigh: 0.6 }, { absolute: 0.005 }, 0.02).verdict).toBe('fail');
    expect(guardrailVerdict('not_increase', { ciLow: -0.1, ciHigh: 0.2 }, { absolute: 0.005 }, 0).verdict).toBe('inconclusive');
  });

  it('never turns a pass into a fail when the margin grows (monotone in the margin)', () => {
    const order = { fail: 0, inconclusive: 1, insufficient: 1, pass: 2 } as const;
    for (let low = -0.5; low <= 0.5; low += 0.05) {
      for (let width = 0; width <= 0.6; width += 0.1) {
        let previous = -1;
        for (const margin of [0, 0.01, 0.05, 0.1, 0.3, 1]) {
          const rank = order[guardrailVerdict('not_increase', { ciLow: low, ciHigh: low + width }, margin).verdict];
          expect(rank).toBeGreaterThanOrEqual(previous);
          previous = rank;
        }
      }
    }
  });
});

describe('goalVerdict', () => {
  it('never calls a result whose interval crosses zero a win', () => {
    expect(goalVerdict({ ciLow: -0.141, ciHigh: 0.44, chanceToWin: 0.84 })).toBe('inconclusive');
    expect(goalVerdict({ ciLow: 0.158, ciHigh: 0.437, chanceToWin: 1 })).toBe('winning');
    expect(goalVerdict({ ciLow: undefined, ciHigh: undefined, chanceToWin: undefined })).toBe('collecting data');
  });
});

describe('evaluateGate on real Flagsmith results', () => {
  it('fails experiment 4: latency and errors are far beyond a 5% margin', () => {
    const r = evaluateGate(failing(), DECIDE, NOW);
    expect(r.status).toBe('fail');
    expect(r.exitCode).toBe(1);
    expect(r.checks.map((c) => `${c.metric}:${c.verdict}`)).toEqual(['Latency guardrail (mean ms):fail', 'Error guardrail:fail']);
    expect(r.reasons[0]).toContain('Latency guardrail');
  });

  it('cannot decide experiment 3 yet: latency passes, but the error interval is still too wide', () => {
    const r = evaluateGate(fixed(), DECIDE, NOW);
    expect(r.status).toBe('undecidable');
    expect(r.exitCode).toBe(3);
    expect(r.checks.find((c) => c.metric.startsWith('Latency'))?.verdict).toBe('pass');
    expect(r.checks.find((c) => c.metric === 'Error guardrail')?.verdict).toBe('inconclusive');
    expect(r.reasons.join(' ')).toMatch(/half-width/);
  });

  it('passes experiment 3 when the team accepts a wider error margin', () => {
    const r = evaluateGate(fixed(), { ...DECIDE, margins: { 'Error guardrail': 0.3 } }, NOW);
    expect(r.status).toBe('pass');
    expect(r.exitCode).toBe(0);
  });

  it('is not decidable before the minimum runtime, even if a guardrail fails (a peek)', () => {
    const r = evaluateGate(failing(), { ...DECIDE, minRuntimeMs: 7 * 86_400_000 }, NOW);
    expect(r.status).toBe('undecidable');
    expect(r.reasons[0]).toMatch(/run for 21\.5 min of the required 7 days/);
  });

  it('is not decidable with too few identities per arm', () => {
    const r = evaluateGate(failing(), { ...DECIDE, minExposures: 50_000 }, NOW);
    expect(r.status).toBe('undecidable');
    expect(r.reasons.join(' ')).toMatch(/needs 50000 identities/);
  });

  it('treats stale results as not decidable', () => {
    const r = evaluateGate(failing(), { ...DECIDE, maxAgeMs: 60_000 }, new Date('2026-11-30T00:00:00Z'));
    expect(r.status).toBe('undecidable');
    expect(r.reasons[0]).toMatch(/stale/);
  });

  it('reports SRM above everything else', () => {
    const report = { ...failing(), srmPValue: 0.00001 };
    const r = evaluateGate(report, DECIDE, NOW);
    expect(r.status).toBe('srm');
    expect(r.exitCode).toBe(4);
  });

  it('is an error when the experiment has no guardrails', () => {
    const report = failing();
    report.metrics = report.metrics.filter((m) => m.role !== 'guardrail');
    expect(evaluateGate(report, DECIDE, NOW)).toMatchObject({ status: 'error', exitCode: 2 });
  });

  it('is not decidable when Flagsmith never computed results', () => {
    const report = parseReport(4, fixture('experiment-4.json'), { results: null });
    const r = evaluateGate(report, DECIDE, NOW);
    expect(r.status).toBe('undecidable');
    expect(r.reasons[0]).toMatch(/never computed/);
  });
});

describe('sticky FAIL', () => {
  it('keeps a FAIL until the config changes, and records every evaluation', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'flagsight-')), 'gate-state.json');
    const config = DECIDE;
    const fail = evaluateGate(failing(), config, NOW);
    expect(applyStickyState(fail, config, path).status).toBe('fail');

    const laterPass = { ...evaluateGate(fixed(), { ...config, margins: { 'Error guardrail': 0.3 } }, NOW), experimentId: 4 };
    const sticky = applyStickyState(laterPass, config, path);
    expect(sticky.status).toBe('fail');
    expect(sticky.reasons[0]).toMatch(/already failed the gate/);

    const changed = { ...config, defaultMargin: 0.1 };
    expect(applyStickyState(laterPass, changed, path).status).toBe('pass');
    expect(JSON.parse(readFileSync(path, 'utf8')).evaluations).toHaveLength(3);
  });

  it('hashes configs independently of key order', () => {
    expect(configHash({ minExposures: 1, margins: { a: 0.1, b: 0.2 } })).toBe(configHash({ margins: { b: 0.2, a: 0.1 }, minExposures: 1 }));
    expect(configHash({ margins: { a: { absolute: 0.1 } } })).not.toBe(configHash({ margins: { a: { absolute: 0.2 } } }));
  });
});
