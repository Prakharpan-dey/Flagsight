/**
 * Sample ratio mismatch (SRM): did users split between the arms the way the rollout is configured?
 *
 * Flagsmith's own `srm_p_value` compares traffic with the flag's environment default allocation, not with
 * the experiment's rollout. Applying a rollout resets that default to 100% control, so in Flagsmith 2.294
 * the value is null for rollout experiments. The configured split and the counts are both in the API
 * responses, so Flagsight runs the same chi-squared test against the rollout itself.
 */

/** Below this many identities in total the test says nothing useful. Same floor as Flagsmith. */
export const SRM_MIN_TOTAL_IDENTITIES = 100;

export interface SplitCheck {
  /** Probability of a split at least this uneven by chance. Null when the check could not run. */
  pValue: number | null;
  /** `rollout`: tested here against the experiment's rollout. `flagsmith`: Flagsmith's own value. */
  source?: 'rollout' | 'flagsmith';
  /** Why the check could not run. */
  skipped?: string;
  arms?: { arm: string; n: number; expectedShare: number }[];
}

type Json = any;

/** The configured share of each arm, with control taking the remainder; or the reason it is unknown. */
export function expectedShares(exp: Json): Record<string, number> | string {
  const rollout = exp?.experiment_rollout;
  if (!rollout) return 'Flagsmith returned no rollout for this experiment, so the configured split is unknown';
  const allocations: Json = rollout.multivariate_feature_state_values;
  const options: Json = exp?.feature?.multivariate_options;
  if (!Array.isArray(allocations) || allocations.length === 0 || !Array.isArray(options)) {
    return 'the rollout has no variant allocations';
  }
  const shares: Record<string, number> = {};
  let allocated = 0;
  for (const a of allocations) {
    const key = options.find((o: Json) => o?.id === a?.multivariate_feature_option)?.key;
    const percent = a?.percentage_allocation;
    if (typeof key !== 'string' || key === '') return 'a variant in the rollout has no key, so its traffic cannot be identified';
    if (typeof percent !== 'number' || !(percent >= 0)) return `the rollout has no valid allocation for ${key}`;
    shares[key] = percent / 100;
    allocated += percent;
  }
  if (allocated > 100 + 1e-6) return `the rollout allocates ${allocated}% in total`;
  // Snap float dust (33.3 + 33.3 + 33.4) to zero, so a fully allocated rollout has no control arm.
  const control = (100 - allocated) / 100;
  shares.control = control < 1e-8 ? 0 : control;
  return shares;
}

/** Tests the observed identities per arm against the configured split. An arm without data counts as 0. */
export function checkSplit(counts: Record<string, number>, exp: Json, flagsmithPValue: number | null): SplitCheck {
  const shares = expectedShares(exp);
  if (typeof shares === 'string') {
    // Without a rollout, Flagsmith's value (against the environment default) is the best one available.
    return flagsmithPValue === null ? { pValue: null, skipped: shares } : { pValue: flagsmithPValue, source: 'flagsmith' };
  }
  const names = [...new Set(['control', ...Object.keys(shares), ...Object.keys(counts)])];
  const arms = names
    .map((arm) => ({ arm, n: counts[arm] ?? 0, expectedShare: shares[arm] ?? 0 }))
    .filter((a) => a.n > 0 || a.expectedShare > 0);
  const total = arms.reduce((sum, a) => sum + a.n, 0);
  if (total < SRM_MIN_TOTAL_IDENTITIES) {
    return { pValue: null, skipped: `it needs ${SRM_MIN_TOTAL_IDENTITIES} identities in total, and there are ${total}`, arms };
  }
  if (arms.length < 2) return { pValue: null, skipped: 'only one arm receives traffic', arms };
  return { pValue: srmPValue(arms), source: 'rollout', arms };
}

/** Chi-squared goodness-of-fit p-value. Users in an arm that should get none make it 0. */
export function srmPValue(arms: { n: number; expectedShare: number }[]): number {
  const total = arms.reduce((sum, a) => sum + a.n, 0);
  let statistic = 0;
  for (const { n, expectedShare } of arms) {
    if (expectedShare <= 0) {
      if (n > 0) return 0;
      continue;
    }
    statistic += (n - total * expectedShare) ** 2 / (total * expectedShare);
  }
  return chiSquaredSurvival(statistic, arms.filter((a) => a.expectedShare > 0).length - 1);
}

/** P(X ≥ x) for a chi-squared variable with a whole number of degrees of freedom. */
export function chiSquaredSurvival(x: number, degreesOfFreedom: number): number {
  if (x <= 0 || degreesOfFreedom < 1) return 1;
  const half = x / 2;
  const odd = degreesOfFreedom % 2 === 1;
  // Q(k + 2) = Q(k) + e^(-x/2) (x/2)^(k/2) / Γ(k/2 + 1), starting from the closed forms for k = 1 and k = 2.
  let q = odd ? erfc(Math.sqrt(half)) : Math.exp(-half);
  let term = odd ? Math.exp(-half) * Math.sqrt(half) / (Math.sqrt(Math.PI) / 2) : Math.exp(-half) * half;
  for (let k = odd ? 1 : 2; k < degreesOfFreedom; k += 2) {
    q += term;
    term *= half / (k / 2 + 1);
  }
  return Math.min(1, q);
}

/** Complementary error function for x ≥ 0 (Numerical Recipes, relative error below 1.2e-7). */
function erfc(x: number): number {
  const t = 1 / (1 + x / 2);
  const c = [-1.26551223, 1.00002368, 0.37409196, 0.09678418, -0.18628806, 0.27886807, -1.13520398, 1.48851587, -0.82215223, 0.17087277];
  return t * Math.exp(-x * x + c.reduceRight((acc, coefficient) => acc * t + coefficient, 0));
}
