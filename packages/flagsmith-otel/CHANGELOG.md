# Changelog

## 0.2.0: Honest gate

The gate can no longer pass by mistake, and guardrails are judged with a tolerance margin.

### Breaking changes

- **New `flagsight gate` command with exit codes 0 pass, 1 fail, 2 error, 3 not decidable yet, 4 sample ratio mismatch.** `flagsight report` is now informational and exits 0 (2 on errors). Scripts that used `report`'s exit code as a gate should switch to `gate`.
- **Guardrail verdicts use a non-inferiority margin** on Flagsmith's 95% credible interval: PASS when the interval stays within the margin, FAIL when it is entirely beyond it, otherwise INCONCLUSIVE. The old `holding` / `passing` / `failing` verdicts and `verdictFor` are removed; use `guardrailVerdict`, `goalVerdict` and `evaluateGate`.
- **`gate` requires a decision point:** `min_exposures` and `min_runtime`, in `flagsight.config.yml` or as flags. Before that point the gate answers "not decidable yet" instead of peeking.
- **`FLAGSMITH_API_URL` is required** by the CLI (no localhost default). `FLAGSMITH_API_KEY` is the preferred key variable; `FLAGSMITH_ADMIN_API_KEY` still works.
- **`guardrails.sampleRate` samples identities, not requests** (stable hash), so a sampled user's mean stays unbiased. The `random` option is removed.
- **`VariantResult.verdict` is removed** from reports; verdicts live in the gate result.

### Fixed (the gate could previously pass by mistake)

- A flag with no experiment fell back to another flag's experiment; it now exits 2 with "no experiment found".
- A rate-limited (429) results read was parsed as empty results; reads now retry with backoff, then exit 2.
- Missing data, inconclusive guardrails and sample ratio mismatch all exited 0; each now has its own exit code.
- Only the first page of experiments was read; pagination is followed.
- `--experiment abc` silently fell back to the flag lookup; it is now a usage error.
- `--refresh` waited a fixed 15 s; it now polls until Flagsmith reports newer results (`--wait`).
- Unexpected API response shapes were accepted silently; they are now errors.
- `trackExposureEvent` used the raw exposure value as a metric label; non-key values are now hashed.

- The sample ratio check never ran for rollout experiments: Flagsmith 2.294 returns no `srm_p_value` for them, because it tests against the environment default split. Flagsight now tests the traffic against the experiment's rollout itself. When the check can't run, the gate prints a warning (`warnings` in `--json`) instead of skipping it silently.

### Added

- `flagsight.config.yml`: experiment, required minimums, default and per-metric margins (relative like `5%`, or absolute like `{ absolute: 0.01 }` for rates), maximum result age, SRM threshold. Unknown keys are rejected.
- Pre-checks before any verdict: sample ratio mismatch, results never computed or stale, minimum runtime, minimum identities per arm.
- Sticky FAIL with `--state <file>`: once an experiment fails, it stays failed until the gate config changes; every evaluation is recorded.
- `--json` output and a GitHub Actions job summary (`$GITHUB_STEP_SUMMARY`).
- Slow-request guardrail: `guardrails.slowThresholdMs` sends `guardrail_slow` (1 or 0) per request, a tail-latency guardrail Flagsmith can judge with a `mean` metric.
- `startResultsExporter` publishes `flagsmith.experiment.results_age_seconds`, and its stop function now removes its gauge callbacks.
- Exports: `evaluateGate`, `guardrailVerdict`, `goalVerdict`, `loadConfig`, `parseConfig`, `parseMargin`, `parseDuration`, `applyStickyState`, `parseReport`, `FlagsmithApiError`, `EXIT_CODES`, `identityBucket`.
- Tests against recorded Flagsmith responses, black-box CLI tests, and CI on Node 20, 22 and 24.
