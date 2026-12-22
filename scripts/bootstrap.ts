/**
 * Flagsight bootstrap: configures a fresh self-hosted Flagsmith (from deploy/docker-compose.yml) for the demo.
 * Safe to run again: every step reuses what already exists.
 *
 *   npm run bootstrap                     # set everything up (reuses a running experiment)
 *   npm run bootstrap -- --new-experiment # complete the running experiment and start a fresh one
 *
 * Writes (all gitignored): .env, deploy/.env, .flagsight/admin.env, .flagsight/state.json, .flagsight/fof.env
 * Never prints secrets.
 */
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const DIR = join(ROOT, '.flagsight');
const FLAGSMITH = 'http://localhost:8000';
const API = `${FLAGSMITH}/api/v1`;
const GRAFANA = 'http://localhost:3000';
const NEW_EXPERIMENT = process.argv.includes('--new-experiment');

const FLAG = 'checkout_flow';
const VARIANT = 'one_click';
const ORG_NAME = 'Flagsight Demo';
const PROJECT_NAME = 'Checkout';
const FOF_ORG_NAME = 'Flagsmith on Flagsmith';

const ok = (msg: string) => console.log(`  ✅ ${msg}`);
const step = (msg: string) => console.log(`\n▶ ${msg}`);

type Json = any;

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.includes('=') && !l.trimStart().startsWith('#'))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
  );
}

function writeEnvFile(path: string, values: Record<string, string>, header = '') {
  const body = Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n');
  writeFileSync(path, `${header}${body}\n`, { mode: 0o600 });
}

async function http(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url.replace(API, '')} → ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

const list = (r: Json): Json[] => (Array.isArray(r) ? r : r?.results ?? []);

async function waitFor(url: string, label: string, seconds = 180) {
  for (let i = 0; i < seconds; i += 3) {
    try {
      if ((await fetch(url)).ok) return ok(`${label} is up`);
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`${label} did not become ready at ${url}. Is the stack running? (npm run stack:up)`);
}

async function main() {
  mkdirSync(DIR, { recursive: true });

  step('Waiting for the stack');
  await waitFor(`${FLAGSMITH}/health/liveness/`, 'Flagsmith');
  await waitFor(`${GRAFANA}/api/health`, 'Grafana');
  const version = await http('GET', `${FLAGSMITH}/version/`);
  if (!version.experimentation_enabled) throw new Error('Flagsmith reports experimentation_enabled=false');
  ok(`Flagsmith ${version.image_tag ?? version.package_versions?.['.']} with experimentation enabled`);

  step('Admin account');
  const adminPath = join(DIR, 'admin.env');
  const admin = readEnvFile(adminPath);
  let token: string;
  if (!version.self_hosted_data?.has_users) {
    const email = admin.FLAGSMITH_ADMIN_EMAIL || 'admin@example.com';
    const password = admin.FLAGSMITH_ADMIN_PASSWORD || randomBytes(18).toString('base64url');
    token = (
      await http('POST', `${API}/auth/users/`, {
        email, password, re_password: password, first_name: 'Admin', last_name: 'User', superuser: true,
      })
    ).key;
    writeEnvFile(adminPath, { FLAGSMITH_ADMIN_EMAIL: email, FLAGSMITH_ADMIN_PASSWORD: password },
      '# Flagsmith dashboard login for the local demo (http://localhost:8000)\n');
    ok(`created ${email}; password saved in .flagsight/admin.env`);
  } else {
    if (!admin.FLAGSMITH_ADMIN_PASSWORD) throw new Error('Flagsmith already has users but .flagsight/admin.env is missing');
    token = (await http('POST', `${API}/auth/login/`, {
      email: admin.FLAGSMITH_ADMIN_EMAIL, password: admin.FLAGSMITH_ADMIN_PASSWORD,
    })).key;
    ok(`logged in as ${admin.FLAGSMITH_ADMIN_EMAIL}`);
  }
  const auth = { Authorization: `Token ${token}` };
  const get = (p: string) => http('GET', API + p, undefined, auth);
  const post = (p: string, b?: unknown) => http('POST', API + p, b, auth);

  step('Organisation, project and environments');
  const orgs = list(await get('/organisations/'));
  // A fresh install creates no organisation; the first one we create is the demo org.
  const org = orgs.find((o) => o.name === ORG_NAME) ?? (await post('/organisations/', { name: ORG_NAME }));
  const project = (await get(`/projects/?organisation=${org.id}`)).find((p: Json) => p.name === PROJECT_NAME)
    ?? (await post('/projects/', { name: PROJECT_NAME, organisation: org.id }));
  const envs = list(await get(`/environments/?project=${project.id}`));
  const envFor = async (name: string) =>
    envs.find((e) => e.name === name) ?? (await post('/environments/', { name, project: project.id }));
  const dev = await envFor('Development');
  const prod = await envFor('Production');
  ok(`org "${org.name}" (${org.id}), project "${project.name}" (${project.id}), environments Development + Production`);

  step('Experimentation warehouse (Flagsmith database)');
  for (const env of [dev, prod]) {
    const existing = list(await get(`/environments/${env.api_key}/warehouse-connections/`))[0];
    const wh = existing ?? (await post(`/environments/${env.api_key}/warehouse-connections/`, {
      warehouse_type: 'postgres', config: { source: 'flagsmith_database' },
    }));
    if (wh.status !== 'connected') throw new Error(`${env.name} warehouse status is ${wh.status}`);
  }
  ok('both environments connected');

  step('Organisation API key (for results reporting)');
  const dotenvPath = join(ROOT, '.env');
  const dotenv = readEnvFile(dotenvPath);
  if (!dotenv.FLAGSMITH_ADMIN_API_KEY) {
    const k = await post(`/organisations/${org.id}/master-api-keys/`, { name: 'Flagsight', is_admin: true });
    dotenv.FLAGSMITH_ADMIN_API_KEY = k.key;
    writeEnvFile(dotenvPath, dotenv); // save now, so a later failure doesn't create a second key next run
    ok('created (saved to .env)');
  } else ok('already in .env');

  step(`Multivariate flag "${FLAG}"`);
  let feature = list(await get(`/projects/${project.id}/features/?search=${FLAG}`)).find((f) => f.name === FLAG);
  feature ??= await post(`/projects/${project.id}/features/`, {
    name: FLAG,
    description: 'Checkout experience: control = classic 2-step checkout, one_click = 1-click checkout',
    initial_value: 'control',
    default_enabled: true,
  });
  const options = list(await get(`/projects/${project.id}/features/${feature.id}/mv-options/`));
  // The variant key must be set through mv-options, or the SDK records no exposures for it.
  const variant = options.find((o) => o.key === VARIANT)
    ?? (await post(`/projects/${project.id}/features/${feature.id}/mv-options/`, {
      feature: feature.id, type: 'unicode', string_value: VARIANT, default_percentage_allocation: 0, key: VARIANT,
    }));
  ok(`feature ${feature.id}, variant "${variant.key}" (${variant.id})`);

  step('Experiment metrics');
  const metricDefs = [
    { name: 'Purchase', aggregation: 'occurrence', direction: 'up', event: 'purchase', expected: 'increase' },
    { name: 'Latency guardrail (mean ms)', aggregation: 'mean', direction: 'down', event: 'guardrail_latency_ms', expected: 'not_increase' },
    { name: 'Error guardrail', aggregation: 'occurrence', direction: 'down', event: 'guardrail_error', expected: 'not_increase' },
    // Share of each user's requests slower than the demo's threshold (250 ms): a tail-latency guardrail.
    { name: 'Slow-request rate', aggregation: 'mean', direction: 'down', event: 'guardrail_slow', expected: 'not_increase' },
  ];
  const existingMetrics = list(await get(`/environments/${dev.api_key}/experiment-metrics/`));
  const metrics = [];
  for (const m of metricDefs) {
    const found = existingMetrics.find((x) => x.name === m.name)
      ?? (await post(`/environments/${dev.api_key}/experiment-metrics/`, {
        name: m.name, aggregation: m.aggregation, direction: m.direction, definition: { version: 1, event: m.event },
      }));
    metrics.push({ ...m, id: found.id });
  }
  ok(metrics.map((m) => `${m.name} → "${m.event}" (${m.expected})`).join('; '));

  step('Experiment');
  const experiments = list(await get(`/environments/${dev.api_key}/experiments/`))
    .filter((e) => (e.feature?.id ?? e.feature) === feature.id);
  let experiment = experiments.find((e) => e.status === 'running');
  if (experiment && NEW_EXPERIMENT) {
    await post(`/environments/${dev.api_key}/experiments/${experiment.id}/complete/`);
    ok(`completed previous experiment "${experiment.name}"`);
    experiment = undefined;
  }
  if (!experiment) {
    experiment = await post(`/environments/${dev.api_key}/experiments/`, {
      feature: feature.id,
      name: `One-click checkout v${experiments.length + 1}`,
      hypothesis:
        'One-click checkout increases purchases by at least 20% without increasing request latency or errors.',
      // The first metric is the primary one; the others are guardrails (expected not to increase).
      metrics: metrics.map((m) => ({ metric: m.id, expected_direction: m.expected })),
      experiment_rollout: {
        enabled: true,
        rollout_percentage: 100,
        feature_state_value: { type: 'string', value: 'control' },
        multivariate_feature_state_values: [{ multivariate_feature_option: variant.id, percentage_allocation: 50 }],
      },
    });
    const started = await post(`/environments/${dev.api_key}/experiments/${experiment.id}/start/`);
    ok(`started "${experiment.name}" (id ${experiment.id}, status ${started.status})`);
  } else ok(`reusing running experiment "${experiment.name}" (id ${experiment.id})`);

  step('Flagsmith on Flagsmith (switches on the Feature Health UI)');
  // Self-hosted open source allows one project per organisation, so this lives in its own organisation.
  const fofOrg = list(await get('/organisations/')).find((o) => o.name === FOF_ORG_NAME)
    ?? (await post('/organisations/', { name: FOF_ORG_NAME }));
  const fofProject = (await get(`/projects/?organisation=${fofOrg.id}`))[0]
    ?? (await post('/projects/', { name: 'Dashboard flags', organisation: fofOrg.id }));
  const fofEnv = list(await get(`/environments/?project=${fofProject.id}`))[0]
    ?? (await post('/environments/', { name: 'Production', project: fofProject.id }));
  const fofFlag = list(await get(`/projects/${fofProject.id}/features/?search=feature_health`)).find((f) => f.name === 'feature_health');
  if (!fofFlag) await post(`/projects/${fofProject.id}/features/`, { name: 'feature_health', default_enabled: true });
  const fofPath = join(DIR, 'fof.env');
  const fofChanged = readEnvFile(fofPath).FLAGSMITH_ON_FLAGSMITH_API_KEY !== fofEnv.api_key;
  writeEnvFile(fofPath, {
    FLAGSMITH_ON_FLAGSMITH_API_KEY: fofEnv.api_key,
    FLAGSMITH_ON_FLAGSMITH_API_URL: `${API}/`,
  }, '# Loaded by the flagsmith container (deploy/flagsmith/override.yml)\n');
  ok('feature_health flag enabled for the dashboard');

  step('Feature Health provider (Grafana)');
  const providers = await get(`/projects/${project.id}/feature-health/providers/`);
  const provider = list(providers).find((p) => p.name === 'Grafana')
    ?? (await post(`/projects/${project.id}/feature-health/providers/`, { name: 'Grafana' }));
  // Flagsmith builds the URL from our request's host (localhost); Grafana reaches Flagsmith as "flagsmith" on the Docker network.
  const webhook = new URL(provider.webhook_url);
  webhook.protocol = 'http:';
  webhook.host = 'flagsmith:8000';
  // deploy/.env is read by Docker Compose for ${...} substitution in deploy/docker-compose.yml.
  const grafanaEnvPath = join(ROOT, 'deploy', '.env');
  const composeEnv = readEnvFile(grafanaEnvPath);
  const grafanaChanged = composeEnv.FLAGSIGHT_FEATURE_HEALTH_URL !== webhook.toString();
  writeEnvFile(grafanaEnvPath, { ...composeEnv, FLAGSIGHT_FEATURE_HEALTH_URL: webhook.toString() },
    '# Read by docker compose (deploy/docker-compose.yml). Written by npm run bootstrap. Do not commit.\n');
  ok('webhook URL written for the Grafana contact point');

  step('Grafana annotations integration (flag changes → Grafana)');
  const integrations = list(await get(`/projects/${project.id}/integrations/grafana/`));
  if (!integrations.length) {
    const basic = { Authorization: `Basic ${Buffer.from(`admin:${dotenv.GRAFANA_ADMIN_PASSWORD || 'flagsight'}`).toString('base64')}` };
    const search = await http('GET', `${GRAFANA}/api/serviceaccounts/search?query=flagsmith`, undefined, basic);
    const sa = search.serviceAccounts?.find((s: Json) => s.name === 'flagsmith')
      ?? (await http('POST', `${GRAFANA}/api/serviceaccounts`, { name: 'flagsmith', role: 'Editor' }, basic));
    const saToken = await http('POST', `${GRAFANA}/api/serviceaccounts/${sa.id}/tokens`,
      { name: `flagsmith-${Date.now()}` }, basic);
    await post(`/projects/${project.id}/integrations/grafana/`, { base_url: 'http://grafana.flagsight.test:3000', api_key: saToken.key });
    ok('Flagsmith will post flag changes to Grafana as annotations (tag "flagsmith")');
  } else ok('already configured');

  step('Writing .env for the demo app');
  writeEnvFile(dotenvPath, {
    FLAGSMITH_ENVIRONMENT_KEY: dev.api_key,
    FLAGSMITH_API_URL: `${API}/`,
    FLAGSMITH_EVENTS_URL: `${FLAGSMITH}/api/`,
    FLAGSMITH_ADMIN_API_KEY: dotenv.FLAGSMITH_ADMIN_API_KEY,
    FLAGSMITH_PROJECT_ID: String(project.id),
    FLAGSIGHT_FLAG: FLAG,
    OTEL_EXPORTER_OTLP_ENDPOINT: dotenv.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318',
    GRAFANA_ADMIN_PASSWORD: dotenv.GRAFANA_ADMIN_PASSWORD || 'flagsight',
  }, '# Written by npm run bootstrap. Secrets: never commit this file.\n');
  writeFileSync(join(DIR, 'state.json'), JSON.stringify({
    organisationId: org.id, projectId: project.id, environmentKey: dev.api_key, featureId: feature.id,
    variantId: variant.id, metricIds: metrics.map((m) => m.id), experimentId: experiment.id,
  }, null, 2));
  ok('.env and .flagsight/state.json written');

  if (fofChanged || grafanaChanged) {
    step('Recreating flagsmith and grafana containers to load the new settings');
    execSync('docker compose -f deploy/docker-compose.yml up -d flagsmith grafana', { cwd: ROOT, stdio: 'inherit' });
    await waitFor(`${FLAGSMITH}/health/liveness/`, 'Flagsmith');
    await waitFor(`${GRAFANA}/api/health`, 'Grafana');
  }

  console.log(`
Done. Next:
  npm run demo              # start the checkout demo app on http://localhost:3001
  npm run loadgen           # send 1,000 simulated users through it

Flagsmith dashboard  ${FLAGSMITH}/project/${project.id}/environment/${dev.api_key}/experiments/${experiment.id}
                     (login in .flagsight/admin.env)
Grafana              ${GRAFANA}/d/flagsight   (admin / GRAFANA_ADMIN_PASSWORD from .env)
Prometheus           http://localhost:${process.env.PROMETHEUS_PORT ?? '9090'}
`);
}

main().catch((err) => {
  console.error(`\n❌ ${err.message}`);
  process.exit(1);
});
