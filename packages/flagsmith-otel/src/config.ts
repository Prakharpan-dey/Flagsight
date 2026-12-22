import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { GateConfig, Margin } from './gate.js';

/**
 * `flagsight.config.yml` (or `.yaml` / `.json`): kept in the repository so margins and minimums are
 * reviewed in pull requests, like any other release criterion.
 *
 *   experiment: { flag: checkout_flow }
 *   required: { min_exposures: 500, min_runtime: 7d }
 *   defaults: { margin: 5%, max_age: 2h }
 *   metrics:
 *     "Latency guardrail": { margin: 3% }
 *     "Error guardrail":   { margin: { absolute: 0.002 } }
 */
export interface FileConfig {
  experiment?: { flag?: string; id?: number };
  gate: GateConfig;
  /** Where the config came from, for messages. */
  source?: string;
}

export class ConfigError extends Error {}

export const CONFIG_FILES = ['flagsight.config.yml', 'flagsight.config.yaml', 'flagsight.config.json'];

/** Finds the config file in `dir` (or uses `path`), parses and validates it. Returns undefined if none exists. */
export function loadConfig(path?: string, dir = process.cwd()): FileConfig | undefined {
  const file = path ? resolve(dir, path) : CONFIG_FILES.map((f) => resolve(dir, f)).find((f) => existsSync(f));
  if (!file) return undefined;
  if (!existsSync(file)) throw new ConfigError(`config file not found: ${file}`);
  const text = readFileSync(file, 'utf8');
  let raw: unknown;
  try {
    raw = file.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    throw new ConfigError(`${file}: ${(e as Error).message}`);
  }
  return { ...parseConfig(raw, file), source: file };
}

/** Validates a parsed config object; throws ConfigError with the offending key. */
export function parseConfig(raw: unknown, where = 'config'): FileConfig {
  if (raw === null || raw === undefined) return { gate: {} };
  const obj = asObject(raw, where);
  allowKeys(obj, ['experiment', 'required', 'defaults', 'metrics', 'srm_threshold'], where);

  const out: FileConfig = { gate: {} };
  if (obj.experiment !== undefined) {
    const e = asObject(obj.experiment, `${where}: experiment`);
    allowKeys(e, ['flag', 'id'], `${where}: experiment`);
    out.experiment = {};
    if (e.flag !== undefined) out.experiment.flag = asString(e.flag, `${where}: experiment.flag`);
    if (e.id !== undefined) out.experiment.id = asPositiveInt(e.id, `${where}: experiment.id`);
  }
  if (obj.required !== undefined) {
    const r = asObject(obj.required, `${where}: required`);
    allowKeys(r, ['min_exposures', 'min_runtime'], `${where}: required`);
    if (r.min_exposures !== undefined) out.gate.minExposures = asPositiveInt(r.min_exposures, `${where}: required.min_exposures`);
    if (r.min_runtime !== undefined) out.gate.minRuntimeMs = parseDuration(r.min_runtime, `${where}: required.min_runtime`);
  }
  if (obj.defaults !== undefined) {
    const d = asObject(obj.defaults, `${where}: defaults`);
    allowKeys(d, ['margin', 'max_age'], `${where}: defaults`);
    if (d.margin !== undefined) out.gate.defaultMargin = parseMargin(d.margin, `${where}: defaults.margin`);
    if (d.max_age !== undefined) out.gate.maxAgeMs = parseDuration(d.max_age, `${where}: defaults.max_age`);
  }
  if (obj.metrics !== undefined) {
    const m = asObject(obj.metrics, `${where}: metrics`);
    out.gate.margins = {};
    for (const [name, value] of Object.entries(m)) {
      const entry = asObject(value, `${where}: metrics."${name}"`);
      allowKeys(entry, ['margin'], `${where}: metrics."${name}"`);
      if (entry.margin !== undefined) out.gate.margins[name] = parseMargin(entry.margin, `${where}: metrics."${name}".margin`);
    }
  }
  if (obj.srm_threshold !== undefined) {
    const t = Number(obj.srm_threshold);
    if (!(t > 0 && t < 1)) throw new ConfigError(`${where}: srm_threshold must be between 0 and 1`);
    out.gate.srmThreshold = t;
  }
  return out;
}

/** "5%" → 0.05, 0.05 → 0.05, { absolute: 0.002 } or { absolute: "0.2%" } → absolute. Margins are never negative. */
export function parseMargin(value: unknown, where = 'margin'): Margin {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    allowKeys(o, ['absolute'], where);
    return { absolute: parseFraction(o.absolute, `${where}.absolute`) };
  }
  return parseFraction(value, where);
}

function parseFraction(value: unknown, where: string): number {
  let n: number;
  if (typeof value === 'string' && value.trim().endsWith('%')) n = Number(value.trim().slice(0, -1)) / 100;
  else n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n >= 10) throw new ConfigError(`${where}: expected a margin like 5% or 0.05, got ${JSON.stringify(value)}`);
  return n;
}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "30m", "2h", "7d", "1w" → milliseconds. A bare number is seconds. */
export function parseDuration(value: unknown, where = 'duration'): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value * 1000;
  const match = typeof value === 'string' ? /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/.exec(value) : null;
  if (!match) throw new ConfigError(`${where}: expected a duration like 30m, 2h or 7d, got ${JSON.stringify(value)}`);
  return Number(match[1]) * UNITS[match[2]];
}

function asObject(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ConfigError(`${where}: expected a mapping`);
  return v as Record<string, unknown>;
}
function asString(v: unknown, where: string): string {
  if (typeof v !== 'string' || !v) throw new ConfigError(`${where}: expected a non-empty string`);
  return v;
}
function asPositiveInt(v: unknown, where: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${where}: expected a positive whole number, got ${JSON.stringify(v)}`);
  return n;
}
function allowKeys(o: Record<string, unknown>, keys: string[], where: string) {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new ConfigError(`${where}: unknown key${extra.length > 1 ? 's' : ''} ${extra.join(', ')} (allowed: ${keys.join(', ')})`);
}
