import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateGate, formatReport, parseReport } from '../src/index.js';
import { checkSplit, chiSquaredSurvival, expectedShares } from '../src/srm.js';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));

/** An experiment detail response with the given allocations (percent) per variant key. */
const experiment = (allocations: Record<string, number>, rollout = 100) => ({
  feature: { multivariate_options: Object.keys(allocations).map((key, i) => ({ id: i + 1, key })) },
  experiment_rollout: {
    enabled: true,
    rollout_percentage: rollout,
    multivariate_feature_state_values: Object.values(allocations).map((percentage_allocation, i) => ({ multivariate_feature_option: i + 1, percentage_allocation })),
  },
});

describe('chiSquaredSurvival', () => {
  // The standard critical values from chi-squared tables.
  it.each([
    [3.841459, 1, 0.05], [10.827566, 1, 0.001], [5.991465, 2, 0.05], [13.815511, 2, 0.001],
    [7.814728, 3, 0.05], [9.487729, 4, 0.05], [20.515006, 5, 0.001],
  ])('x=%d with %d degrees of freedom is p=%d', (x, df, p) => {
    expect(Math.abs(chiSquaredSurvival(x, df) / p - 1)).toBeLessThan(1e-4);
  });
  it('is 1 for a perfect split', () => expect(chiSquaredSurvival(0, 1)).toBe(1));
});

describe('expectedShares', () => {
  it('gives control the remainder', () => {
    expect(expectedShares(experiment({ a: 20, b: 30 }))).toEqual({ a: 0.2, b: 0.3, control: 0.5 });
  });
  it('has no control arm when the variants take everything, despite float rounding', () => {
    expect(expectedShares(experiment({ a: 33.3, b: 33.3, c: 33.4 }))).toMatchObject({ control: 0 });
  });
  it('explains why the split is unknown instead of guessing', () => {
    expect(expectedShares({ experiment_rollout: null })).toMatch(/no rollout/);
    expect(expectedShares(experiment({}))).toMatch(/no variant allocations/);
    expect(expectedShares(experiment({ a: 70, b: 60 }))).toMatch(/130%/);
    const unkeyed = experiment({ a: 50 });
    (unkeyed.feature.multivariate_options[0] as { key: string | null }).key = null;
    expect(expectedShares(unkeyed)).toMatch(/no key/);
  });
});

describe('checkSplit', () => {
  it('accepts a split close to the configured one, and rejects one far from it', () => {
    expect(checkSplit({ control: 765, one_click: 735 }, experiment({ one_click: 50 }), null).pValue).toBeCloseTo(0.4386, 3);
    expect(checkSplit({ control: 900, one_click: 600 }, experiment({ one_click: 50 }), null).pValue).toBeLessThan(1e-10);
  });
  it('tests against the configured shares, not an even split', () => {
    expect(checkSplit({ control: 900, one_click: 100 }, experiment({ one_click: 10 }), null).pValue).toBeCloseTo(1, 6);
    expect(checkSplit({ control: 500, one_click: 500 }, experiment({ one_click: 10 }), null).pValue).toBeLessThan(1e-10);
  });
  it('uses the share within the enrolled users when the rollout is partial', () => {
    expect(checkSplit({ control: 500, one_click: 500 }, experiment({ one_click: 50 }, 20), null).pValue).toBe(1);
  });
  it('counts an arm that is missing from the results as 0', () => {
    expect(checkSplit({ control: 1000 }, experiment({ one_click: 50 }), null).pValue).toBeLessThan(1e-10);
  });
  it('rejects users in an arm that should get none', () => {
    expect(checkSplit({ control: 500, one_click: 500, old: 20 }, experiment({ one_click: 50 }), null).pValue).toBe(0);
  });
  it('does not judge a handful of users', () => {
    expect(checkSplit({ control: 60, one_click: 10 }, experiment({ one_click: 50 }), null)).toMatchObject({ pValue: null, skipped: expect.stringMatching(/100 identities/) });
  });
  it('trusts the rollout over Flagsmith\'s value, which is tested against the environment default', () => {
    expect(checkSplit({ control: 500, one_click: 500 }, experiment({ one_click: 50 }), 1e-9)).toMatchObject({ pValue: 1, source: 'rollout' });
  });
  it('falls back to Flagsmith\'s value when the rollout is missing', () => {
    expect(checkSplit({ control: 500, one_click: 500 }, { experiment_rollout: null }, 0.3)).toMatchObject({ pValue: 0.3, source: 'flagsmith' });
  });
});

describe('the gate on real Flagsmith responses', () => {
  const NOW = new Date('2026-11-29T14:30:00Z');
  const DECIDE = { minExposures: 500, minRuntimeMs: 0 };

  it('checks experiment 4\'s split although Flagsmith returned null', () => {
    const results = fixture('results-4.json');
    expect(results.results.payload.srm_p_value).toBeNull();
    const report = parseReport(4, fixture('experiment-4.json'), results);
    expect(report.srmPValue).toBeGreaterThan(0.9);
    expect(evaluateGate(report, DECIDE, NOW)).toMatchObject({ status: 'fail', warnings: [] });
  });

  it('stops with SRM when the recorded traffic is skewed', () => {
    const results = fixture('results-4.json');
    for (const m of results.results.payload.metrics) m.variants.control.n = 9000;
    const gate = evaluateGate(parseReport(4, fixture('experiment-4.json'), results), DECIDE, NOW);
    expect(gate).toMatchObject({ status: 'srm', exitCode: 4 });
    expect(gate.reasons[1]).toMatch(/control 9000 \(44\.6%, expected 50%\)/);
  });

  it('says so when the split cannot be checked (experiment 3 has no rollout any more)', () => {
    const report = parseReport(3, fixture('experiment-3.json'), fixture('results-3.json'));
    const gate = evaluateGate(report, { ...DECIDE, margins: { 'Error guardrail': 0.3 } }, NOW);
    expect(gate.status).toBe('pass');
    expect(gate.warnings[0]).toMatch(/split was not checked.*no rollout/);
    expect(formatReport(report, gate)).toMatch(/! the traffic split was not checked/);
  });
});
