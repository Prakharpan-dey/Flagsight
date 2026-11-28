#!/usr/bin/env node
/**
 * flagsight report — print a Flagsmith experiment's results, guardrails included.
 *
 * Env: FLAGSMITH_API_URL, FLAGSMITH_ADMIN_API_KEY, FLAGSMITH_ENVIRONMENT_KEY, FLAGSIGHT_FLAG
 * Flags: --flag <name>  --experiment <id>  --refresh  --json
 */
import { FlagsmithResultsClient, formatReport } from './results.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const [command = 'report'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (command !== 'report') {
    console.error('Usage: flagsight report [--flag <name>] [--experiment <id>] [--refresh] [--json]');
    process.exit(2);
  }
  const need = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`${k} is not set (run npm run bootstrap, or export it)`);
    return v;
  };
  const client = new FlagsmithResultsClient({
    apiUrl: process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/',
    apiKey: need('FLAGSMITH_ADMIN_API_KEY'),
    environmentKey: need('FLAGSMITH_ENVIRONMENT_KEY'),
  });
  const flag = arg('flag') ?? process.env.FLAGSIGHT_FLAG;
  let id = Number(arg('experiment'));
  if (!id) {
    if (!flag) throw new Error('Pass --flag or --experiment (or set FLAGSIGHT_FLAG)');
    const exp = await client.findExperiment(flag);
    if (!exp) throw new Error(`No experiment found for flag "${flag}"`);
    id = exp.id;
  }
  if (process.argv.includes('--refresh')) {
    const accepted = await client.refresh(id);
    console.error(accepted ? 'Refresh requested; waiting 15 s…' : 'Refresh rate limited (once per 5 min); showing last results.');
    if (accepted) await new Promise((r) => setTimeout(r, 15_000));
  }
  const report = await client.report(id);
  console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
  const guardrailFailing = report.metrics.some((m) => m.role === 'guardrail' && m.variants.some((v) => v.verdict === 'failing'));
  process.exitCode = guardrailFailing ? 1 : 0; // usable as a CI gate
}

main().catch((e) => {
  console.error(`flagsight: ${e.message}`);
  process.exit(2);
});
