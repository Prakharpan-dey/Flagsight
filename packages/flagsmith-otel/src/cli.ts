#!/usr/bin/env node
/**
 * flagsight — read a Flagsmith experiment's results and decide whether a variant may go to 100%.
 *
 *   flagsight report [options]   watch: print every metric, guardrails included (exit 0, or 2 on error)
 *   flagsight gate   [options]   decide once: exit 0 pass, 1 fail, 2 error, 3 not decidable yet, 4 SRM
 *
 * Env: FLAGSMITH_API_URL, FLAGSMITH_API_KEY (or FLAGSMITH_ADMIN_API_KEY), FLAGSMITH_ENVIRONMENT_KEY, FLAGSIGHT_FLAG
 */
import { appendFileSync } from 'node:fs';
import { ConfigError, loadConfig, parseDuration, parseMargin } from './config.js';
import { EXIT_CODES, evaluateGate, type GateConfig, type GateResult } from './gate.js';
import { FlagsmithApiError, FlagsmithResultsClient, formatReport, type ExperimentReport } from './results.js';
import { applyStickyState } from './state.js';

const USAGE = `Usage:
  flagsight report [--flag <name> | --experiment <id>] [--refresh] [--json] [--config <file>]
  flagsight gate   [--flag <name> | --experiment <id>] [--refresh] [--json] [--config <file>]
                   [--min-exposures <n>] [--min-runtime <7d>] [--max-age <2h>] [--default-margin <5%>]
                   [--on-inconclusive fail|pass] [--state <file>] [--wait <2m>]

Environment:
  FLAGSMITH_API_KEY           organisation API key that can read experiments (FLAGSMITH_ADMIN_API_KEY also works)
  FLAGSMITH_ENVIRONMENT_KEY   the environment the experiment runs in
  FLAGSMITH_API_URL           Flagsmith API base, e.g. http://localhost:8000/api/v1/ or https://api.flagsmith.com/api/v1/

gate exit codes: 0 pass, 1 a guardrail fails, 2 usage/config/API error, 3 not decidable yet, 4 sample ratio mismatch`;

class UsageError extends Error {}

interface Args {
  command: string;
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(['flag', 'experiment', 'config', 'min-exposures', 'min-runtime', 'max-age', 'default-margin', 'on-inconclusive', 'state', 'wait']);
const BOOL_FLAGS = new Set(['refresh', 'json', 'help']);

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (BOOL_FLAGS.has(name)) flags.set(name, true);
    else if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`);
      flags.set(name, value);
    } else throw new UsageError(`unknown option --${name}`);
  }
  if (positional.length > 1) throw new UsageError(`unexpected argument "${positional[1]}"`);
  return { command: positional[0] ?? 'report', flags };
}

function str(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.flags.has('help')) { console.log(USAGE); return 0; }
  if (args.command !== 'report' && args.command !== 'gate') throw new UsageError(`unknown command "${args.command}"`);
  const isGate = args.command === 'gate';

  const file = loadConfig(str(args, 'config'));
  const gate: GateConfig = { ...(file?.gate ?? {}) };
  const minExp = str(args, 'min-exposures');
  if (minExp !== undefined) {
    const n = Number(minExp);
    if (!Number.isInteger(n) || n <= 0) throw new UsageError('--min-exposures must be a positive whole number');
    gate.minExposures = n;
  }
  if (str(args, 'min-runtime')) gate.minRuntimeMs = parseDuration(str(args, 'min-runtime'), '--min-runtime');
  if (str(args, 'max-age')) gate.maxAgeMs = parseDuration(str(args, 'max-age'), '--max-age');
  if (str(args, 'default-margin')) gate.defaultMargin = parseMargin(str(args, 'default-margin'), '--default-margin');
  const onInconclusive = str(args, 'on-inconclusive') ?? 'fail';
  if (onInconclusive !== 'fail' && onInconclusive !== 'pass') throw new UsageError('--on-inconclusive must be "fail" or "pass"');

  if (isGate && (gate.minExposures === undefined || gate.minRuntimeMs === undefined)) {
    throw new UsageError('gate needs a decision point: set required.min_exposures and required.min_runtime in flagsight.config.yml, or pass --min-exposures and --min-runtime');
  }

  const apiKey = process.env.FLAGSMITH_API_KEY ?? process.env.FLAGSMITH_ADMIN_API_KEY;
  const environmentKey = process.env.FLAGSMITH_ENVIRONMENT_KEY;
  const apiUrl = process.env.FLAGSMITH_API_URL;
  if (!apiKey) throw new UsageError('FLAGSMITH_API_KEY is not set');
  if (!environmentKey) throw new UsageError('FLAGSMITH_ENVIRONMENT_KEY is not set');
  if (!apiUrl) throw new UsageError('FLAGSMITH_API_URL is not set (for example http://localhost:8000/api/v1/ or https://api.flagsmith.com/api/v1/)');
  const client = new FlagsmithResultsClient({ apiUrl, apiKey, environmentKey });

  const id = await resolveExperiment(client, args, file?.experiment);

  let report: ExperimentReport;
  if (args.flags.has('refresh')) {
    const wait = str(args, 'wait') ? parseDuration(str(args, 'wait'), '--wait') : 120_000;
    const r = await client.refreshAndWait(id, wait);
    if (r.rateLimited) console.error('flagsight: Flagsmith allows one refresh every 5 minutes; using the latest results.');
    else if (!r.refreshed) console.error('flagsight: refresh requested, but newer results did not arrive in time; using the latest results.');
    report = r.report;
  } else {
    report = await client.report(id);
  }

  let result = evaluateGate(report, gate);
  if (isGate) result = applyStickyState(result, gate, str(args, 'state'));

  if (args.flags.has('json')) console.log(JSON.stringify(isGate ? { gate: result, report } : { report, gate: result }, null, 2));
  else console.log(formatReport(report, result));

  if (isGate) writeStepSummary(result);
  if (!isGate) return 0;
  if (result.status === 'undecidable' && onInconclusive === 'pass') return EXIT_CODES.pass;
  return result.exitCode;
}

async function resolveExperiment(client: FlagsmithResultsClient, args: Args, fromFile?: { flag?: string; id?: number }): Promise<number> {
  const raw = str(args, 'experiment');
  if (raw !== undefined) {
    if (!/^\d+$/.test(raw)) throw new UsageError(`--experiment must be a numeric id, got "${raw}"`);
    return Number(raw);
  }
  if (fromFile?.id) return fromFile.id;
  const flag = str(args, 'flag') ?? fromFile?.flag ?? process.env.FLAGSIGHT_FLAG;
  if (!flag) throw new UsageError('pass --flag or --experiment (or set experiment.flag in flagsight.config.yml, or FLAGSIGHT_FLAG)');
  const exp = await client.findExperiment(flag);
  if (!exp) throw new FlagsmithApiError(`no experiment found for flag "${flag}" in this environment`);
  return exp.id;
}

/** In GitHub Actions, add a summary table to the job page. */
function writeStepSummary(result: GateResult) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const rows = result.checks.map((c) => `| ${c.metric} | ${c.variant} | ${c.verdict} | ${c.detail} |`).join('\n');
  appendFileSync(file, `### Flagsight gate: ${result.status.toUpperCase()}\n\nExperiment **${result.experimentName}** (id ${result.experimentId})\n\n${[...result.reasons, ...result.warnings.map((w) => `**Warning:** ${w}`)].map((r) => `- ${r}`).join('\n')}\n\n| Guardrail | Variant | Verdict | Detail |\n|---|---|---|---|\n${rows}\n`);
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e: Error) => {
    // Usage, config and API errors all exit 2, so a broken gate can never look like a pass.
    const known = e instanceof UsageError || e instanceof ConfigError || e instanceof FlagsmithApiError;
    console.error(`flagsight: ${known ? e.message : `unexpected error: ${e.stack ?? e.message}`}${e instanceof UsageError ? `\n\n${USAGE}` : ''}`);
    process.exitCode = EXIT_CODES.error;
  },
);
