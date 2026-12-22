import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError } from './config.js';
import { EXIT_CODES, configHash, type GateConfig, type GateResult } from './gate.js';

interface StateFile {
  evaluations: { experimentId: number; at: string; status: GateResult['status']; config: string }[];
}

/**
 * Records every gate evaluation in a state file and keeps a FAIL sticky: once an experiment fails the
 * gate, it stays failed until the gate config (margins, minimums) changes. Re-running a red job until it
 * turns green would otherwise defeat the gate. Without a path, nothing is recorded.
 */
export function applyStickyState(result: GateResult, gate: GateConfig, path?: string, now = new Date()): GateResult {
  if (!path) return result;
  const hash = configHash(gate);
  let state: StateFile = { evaluations: [] };
  if (existsSync(path)) {
    try {
      state = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(state.evaluations)) throw new Error('missing "evaluations" list');
    } catch (e) {
      throw new ConfigError(`state file ${path} is not valid: ${(e as Error).message}`);
    }
  }
  const earlierFail = state.evaluations.find((e) => e.experimentId === result.experimentId && e.config === hash && e.status === 'fail');
  const keepFail = earlierFail && (result.status === 'pass' || result.status === 'undecidable');
  const final: GateResult = keepFail
    ? {
        ...result,
        status: 'fail',
        exitCode: EXIT_CODES.fail,
        reasons: [`this experiment already failed the gate at ${earlierFail.at} with the same config; a FAIL stays a FAIL until the gate config changes in a reviewed pull request`, ...result.reasons],
      }
    : result;
  state.evaluations.push({ experimentId: result.experimentId, at: now.toISOString(), status: final.status, config: hash });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
  return final;
}
