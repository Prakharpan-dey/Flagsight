/**
 * `npm run report [-- --refresh] [-- --json]`
 * Prints the experiment's results as computed by Flagsmith, guardrails included, with the gate's verdict
 * against flagsight.config.yml. Same as the package's `flagsight report` CLI, with the repo's .env loaded.
 */
import { need } from '../src/env';
import { FlagsmithResultsClient, evaluateGate, formatReport, loadConfig } from '@flagsight/flagsmith-otel';
import { join } from 'node:path';

async function main() {
  const client = new FlagsmithResultsClient({
    apiUrl: process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/',
    apiKey: need('FLAGSMITH_ADMIN_API_KEY'),
    environmentKey: need('FLAGSMITH_ENVIRONMENT_KEY'),
  });
  const flag = process.env.FLAGSIGHT_FLAG ?? 'checkout_flow';
  const exp = await client.findExperiment(flag);
  if (!exp) throw new Error(`No experiment for flag "${flag}". Run npm run bootstrap.`);
  let report;
  if (process.argv.includes('--refresh')) {
    const r = await client.refreshAndWait(exp.id);
    if (r.rateLimited) console.error('Flagsmith allows one refresh every 5 minutes; showing the latest results.');
    report = r.report;
  } else {
    report = await client.report(exp.id);
  }
  const config = loadConfig(undefined, join(__dirname, '..'));
  const gate = evaluateGate(report, config?.gate);
  console.log(process.argv.includes('--json') ? JSON.stringify({ report, gate }, null, 2) : formatReport(report, gate));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
