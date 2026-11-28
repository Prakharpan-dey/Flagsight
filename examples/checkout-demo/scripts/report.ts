/**
 * `npm run report [-- --refresh] [-- --json]`
 * Prints the experiment's results as computed by Flagsmith, guardrails included.
 * Same as the package's `flagsight report` CLI, with the repo's .env loaded.
 */
import { need } from '../src/env';
import { FlagsmithResultsClient, formatReport } from '@flagsight/flagsmith-otel';

async function main() {
  const client = new FlagsmithResultsClient({
    apiUrl: process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1/',
    apiKey: need('FLAGSMITH_ADMIN_API_KEY'),
    environmentKey: need('FLAGSMITH_ENVIRONMENT_KEY'),
  });
  const flag = process.env.FLAGSIGHT_FLAG ?? 'checkout_flow';
  const exp = await client.findExperiment(flag);
  if (!exp) throw new Error(`No experiment for flag "${flag}". Run npm run bootstrap.`);
  if (process.argv.includes('--refresh')) {
    const accepted = await client.refresh(exp.id);
    console.error(accepted ? 'Asked Flagsmith to recompute results; waiting 20 s…' : 'Flagsmith allows one refresh every 5 minutes; showing the latest results.');
    if (accepted) await new Promise((r) => setTimeout(r, 20_000));
  }
  const report = await client.report(exp.id);
  console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
