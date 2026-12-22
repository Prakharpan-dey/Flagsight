import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfig, parseDuration, parseMargin } from '../src/index.js';

describe('config file', () => {
  it('loads flagsight.config.yml from a directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flagsight-cfg-'));
    writeFileSync(join(dir, 'flagsight.config.yml'), [
      'experiment: { flag: checkout_flow }',
      'required: { min_exposures: 500, min_runtime: 7d }',
      'defaults: { margin: 5%, max_age: 2h }',
      'metrics:',
      '  "Latency guardrail": { margin: 3% }',
      '  "Error guardrail": { margin: { absolute: 0.2% } }',
    ].join('\n'));
    const cfg = loadConfig(undefined, dir)!;
    expect(cfg.experiment).toEqual({ flag: 'checkout_flow' });
    expect(cfg.gate).toEqual({
      minExposures: 500,
      minRuntimeMs: 7 * 86_400_000,
      defaultMargin: 0.05,
      maxAgeMs: 2 * 3_600_000,
      margins: { 'Latency guardrail': 0.03, 'Error guardrail': { absolute: 0.002 } },
    });
  });

  it('returns undefined when there is no config file', () => {
    expect(loadConfig(undefined, mkdtempSync(join(tmpdir(), 'flagsight-none-')))).toBeUndefined();
  });

  it('rejects unknown keys with the path, so typos never silently loosen the gate', () => {
    expect(() => parseConfig({ required: { min_exposure: 500 } })).toThrow(/required: unknown key min_exposure/);
    expect(() => parseConfig({ metrics: { Latency: { margn: 0.1 } } })).toThrow(/unknown key margn/);
  });

  it('validates values', () => {
    expect(() => parseConfig({ required: { min_exposures: -1 } })).toThrow(ConfigError);
    expect(() => parseConfig({ defaults: { margin: '-5%' } })).toThrow(/margin/);
    expect(() => parseConfig({ srm_threshold: 2 })).toThrow(/srm_threshold/);
  });
});

describe('parsers', () => {
  it('parses margins', () => {
    expect(parseMargin('5%')).toBe(0.05);
    expect(parseMargin(0.03)).toBe(0.03);
    expect(parseMargin({ absolute: '0.2%' })).toEqual({ absolute: 0.002 });
    expect(() => parseMargin('five')).toThrow(ConfigError);
  });
  it('parses durations', () => {
    expect(parseDuration('30m')).toBe(1_800_000);
    expect(parseDuration('7d')).toBe(604_800_000);
    expect(parseDuration('1w')).toBe(604_800_000);
    expect(parseDuration(90)).toBe(90_000);
    expect(() => parseDuration('soon')).toThrow(/duration/);
  });
});
