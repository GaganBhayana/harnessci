/**
 * Confidence intervals and significance for comparing the base config with the PR config.
 *
 * - **PRNG:** {@link createRng} is mulberry32 (Tommy Ettinger's 32-bit generator, period 2^32):
 *   the state is one 32-bit integer, the seed an integer in [0, 2^32 − 1] used as that state.
 *   Integers in a range come from rejection sampling, so they have no modulo bias. It is fast and
 *   plenty for resampling, but not cryptographic.
 * - **Bootstrap:** each iteration resamples every sample with replacement (same size), computes
 *   the statistic, and the interval is the percentile interval: the α/2 and 1 − α/2 quantiles of
 *   the sorted statistics, α = 1 − confidence, with linear interpolation between order statistics
 *   (Hyndman and Fan type 7, as R's `quantile` and NumPy's default). The point estimate is the
 *   statistic of the original samples. In a difference the base sample is resampled before the
 *   head sample in each iteration, and differences are always head − base, so a negative
 *   difference in pass rate is a regression.
 * - **Determinism:** the same samples, options and seed give the same interval, bit for bit.
 * - **Two-proportion test:** the pooled z-test, z = (p̂_head − p̂_base) / √(p̄(1 − p̄)(1/n_base +
 *   1/n_head)) with p̄ the pooled pass rate, and the two-sided p-value 2(1 − Φ(|z|)), computed
 *   from the upper tail directly so tiny p-values keep their precision.
 *
 * Runs are treated as independent draws; runs of the same task are not grouped (no stratified
 * bootstrap). With the same number of runs per task in base and head this widens intervals when
 * tasks differ a lot, erring towards "no significant change". With unequal counts (a dropped run,
 * a task only one side ran) the task mix alone shows up as a difference: a task that always passes
 * run 10 times in base and twice in head, and one that always fails run twice in base and 10 times
 * in head, give 10/12 → 2/12 with p ≈ 0.001 although no task changed. Callers should compare
 * equal run counts per task. With few runs both methods are optimistic: a percentile interval of a sample with no
 * spread has no width, and the z-test needs about five expected passes and failures per group
 * ({@link ProportionTest.smallSample}). Never read a verdict from a handful of runs.
 *
 * Expected failures (empty samples, a single run, invalid options, non-finite values, results
 * that overflow) come back as issues, never as NaN.
 */

/** A seeded pseudo-random number generator. */
export interface Rng {
  /** The next integer in [0, 2^32 − 1]. */
  nextUint32(): number;
  /** The next number in [0, 1), a multiple of 2^-32. */
  next(): number;
  /**
   * A uniform integer in [0, bound), without modulo bias.
   * @throws RangeError when `bound` is not an integer in [1, 2^32].
   */
  nextInt(bound: number): number;
}

/** Passing runs out of all runs of one config. */
export interface PassCounts {
  readonly passes: number;
  readonly runs: number;
}

/** Bootstrap settings. Every field is optional. */
export interface BootstrapOptions {
  /** Resamples to draw, an integer in [1, {@link MAX_ITERATIONS}]. Default 10,000. */
  readonly iterations?: number;
  /** Coverage of the interval, strictly between 0 and 1. Default 0.95. */
  readonly confidence?: number;
  /** PRNG seed, an integer in [0, 2^32 − 1]. Default {@link DEFAULT_SEED}. */
  readonly seed?: number;
}

/** A bootstrap percentile interval and the settings that produced it. */
export interface BootstrapInterval {
  /** The statistic of the original samples (a rate, a mean, or head − base). */
  readonly estimate: number;
  readonly lower: number;
  readonly upper: number;
  readonly confidence: number;
  readonly iterations: number;
  readonly seed: number;
}

/** Result of the pooled two-proportion z-test. Rates are passes / runs. */
export interface ProportionTest {
  readonly baseRate: number;
  readonly headRate: number;
  /** headRate − baseRate. */
  readonly difference: number;
  /** All passes / all runs. */
  readonly pooledRate: number;
  /** Pooled standard error of the difference; 0 when every run passed, or every run failed. */
  readonly standardError: number;
  /** difference / standardError; 0 when the standard error is 0. */
  readonly z: number;
  /**
   * Two-sided p-value. When the standard error is 0 both rates are equal (all 0 or all 1), so
   * there is no evidence of a difference and the p-value is 1, as Fisher's exact test gives.
   */
  readonly pValue: number;
  /**
   * True when a group expects fewer than 5 passes or 5 failures at the pooled rate
   * (min(n_base, n_head) · min(p̄, 1 − p̄) < 5); the normal approximation is then unreliable and
   * the p-value too small.
   */
  readonly smallSample: boolean;
}

/** Why a statistic could not be computed. `sample` names the sample, `index` the bad value. */
export interface StatsIssue {
  readonly code: 'empty-sample' | 'too-few-runs' | 'invalid-sample' | 'invalid-option' | 'too-much-work' | 'non-finite-result';
  readonly message: string;
  readonly sample?: 'base' | 'head';
  readonly index?: number;
}

/** Result of the bootstrap functions. */
export type BootstrapResult =
  | { readonly ok: true; readonly value: BootstrapInterval }
  | { readonly ok: false; readonly issues: readonly StatsIssue[] };

/** Result of {@link twoProportionTest}. */
export type ProportionTestResult =
  | { readonly ok: true; readonly value: ProportionTest }
  | { readonly ok: false; readonly issues: readonly StatsIssue[] };

/** Seed used when none is given. */
export const DEFAULT_SEED = 1;
/** Default number of bootstrap resamples. */
export const DEFAULT_ITERATIONS = 10_000;
/** Default interval coverage. */
export const DEFAULT_CONFIDENCE = 0.95;
/** Most bootstrap resamples accepted. */
export const MAX_ITERATIONS = 1_000_000;
/**
 * Most random draws one bootstrap may make: iterations × (total runs or values). A call at the cap
 * takes a few seconds; more is refused as `too-much-work` before resampling.
 */
export const MAX_DRAWS = 100_000_000;

const TWO_32 = 2 ** 32;

/**
 * Creates a mulberry32 generator whose state starts at `seed`. Equal seeds give equal streams.
 * @throws RangeError when `seed` is not an integer in [0, 2^32 − 1].
 */
export function createRng(seed: number): Rng {
  if (!isSeed(seed)) throw new RangeError('seed must be an integer in [0, 2^32 - 1]');
  let state = seed | 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (bound: number): number => {
    if (!Number.isInteger(bound) || bound < 1 || bound > TWO_32) throw new RangeError('bound must be an integer in [1, 2^32]');
    // Accept only the largest multiple of `bound` values, so every remainder is equally likely.
    const limit = TWO_32 - (TWO_32 % bound);
    let x = nextUint32();
    while (x >= limit) x = nextUint32();
    return x % bound;
  };
  return { nextUint32, next: () => nextUint32() / TWO_32, nextInt };
}

/** Bootstrap percentile interval of one config's pass rate. Needs at least 2 runs. */
export function bootstrapPassRate(sample: PassCounts, options: BootstrapOptions = {}): BootstrapResult {
  const issues = countIssues(sample, undefined, 2);
  return bootstrap(issues, sample.runs, options, sample.passes / sample.runs, (rng) => resampleRate(rng, sample));
}

/** Bootstrap percentile interval of head − base pass rate. Needs at least 2 runs of each. */
export function bootstrapPassRateDiff(base: PassCounts, head: PassCounts, options: BootstrapOptions = {}): BootstrapResult {
  const issues = [...countIssues(base, 'base', 2), ...countIssues(head, 'head', 2)];
  const estimate = head.passes / head.runs - base.passes / base.runs;
  return bootstrap(issues, base.runs + head.runs, options, estimate, (rng) => {
    const baseRate = resampleRate(rng, base);
    return resampleRate(rng, head) - baseRate;
  });
}

/** Bootstrap percentile interval of the mean of `values` (tokens, cost, wall time…). Needs at least 2 values. */
export function bootstrapMean(values: readonly number[], options: BootstrapOptions = {}): BootstrapResult {
  const issues = valueIssues(values, undefined);
  return bootstrap(issues, values.length, options, mean(values), (rng) => resampleMean(rng, values));
}

/** Bootstrap percentile interval of mean(head) − mean(base). Needs at least 2 values in each. */
export function bootstrapMeanDiff(base: readonly number[], head: readonly number[], options: BootstrapOptions = {}): BootstrapResult {
  const issues = [...valueIssues(base, 'base'), ...valueIssues(head, 'head')];
  return bootstrap(issues, base.length + head.length, options, mean(head) - mean(base), (rng) => {
    const baseMean = resampleMean(rng, base);
    return resampleMean(rng, head) - baseMean;
  });
}

/** Pooled two-proportion z-test of head against base, with a two-sided p-value. Needs at least 1 run of each. */
export function twoProportionTest(base: PassCounts, head: PassCounts): ProportionTestResult {
  const issues = [...countIssues(base, 'base', 1), ...countIssues(head, 'head', 1)];
  if (issues.length > 0) return { ok: false, issues };
  const baseRate = base.passes / base.runs;
  const headRate = head.passes / head.runs;
  const difference = headRate - baseRate;
  const pooledRate = (base.passes + head.passes) / (base.runs + head.runs);
  const standardError = Math.sqrt(pooledRate * (1 - pooledRate) * (1 / base.runs + 1 / head.runs));
  const z = standardError === 0 ? 0 : difference / standardError;
  const smallSample = Math.min(base.runs, head.runs) * Math.min(pooledRate, 1 - pooledRate) < 5;
  return { ok: true, value: { baseRate, headRate, difference, pooledRate, standardError, z, pValue: 2 * upperTail(Math.abs(z)), smallSample } };
}

/**
 * Standard normal cumulative distribution function Φ(z), accurate to about 3e-15 relative error
 * wherever Φ(z) is a normal double, so also far into the lower tail (Φ(−37.5) ≈ 4.6e-308). Below
 * about z = −37.5 the result is subnormal and keeps fewer digits (Φ(−38) ≈ 2.9e-316 to about 9);
 * from about z = −38.5 it is 0.
 * @throws RangeError when `z` is NaN.
 */
export function normalCdf(z: number): number {
  if (Number.isNaN(z)) throw new RangeError('z must be a number');
  return z <= 0 ? upperTail(-z) : 1 - upperTail(z);
}

/**
 * The `p` quantile of an ascending, non-empty array, interpolating linearly between order
 * statistics (type 7): with h = (n − 1)p, x[⌊h⌋] + (h − ⌊h⌋)(x[⌊h⌋ + 1] − x[⌊h⌋]).
 * @throws RangeError when `sorted` is empty or `p` is not in [0, 1].
 */
export function quantile(sorted: ArrayLike<number>, p: number): number {
  if (sorted.length === 0) throw new RangeError('quantile of an empty array');
  if (!(p >= 0 && p <= 1)) throw new RangeError('p must be in [0, 1]');
  const h = (sorted.length - 1) * p;
  const below = Math.floor(h);
  const low = sorted[below] as number;
  if (below === sorted.length - 1) return low;
  const high = sorted[below + 1] as number;
  const fraction = h - below;
  // An exact order statistic, or equal neighbours, give exactly that value, also when infinite.
  if (fraction === 0 || low === high) return low;
  const step = high - low;
  // Neighbours more than ~1.8e308 apart (or one infinite) overflow the step; weight them instead.
  return Number.isFinite(step) ? low + fraction * step : (1 - fraction) * low + fraction * high;
}

/** Validates the options, runs the resampling and turns the sorted statistics into an interval. */
function bootstrap(
  issues: StatsIssue[],
  sampleSize: number,
  options: BootstrapOptions,
  estimate: number,
  statistic: (rng: Rng) => number,
): BootstrapResult {
  const { iterations = DEFAULT_ITERATIONS, confidence = DEFAULT_CONFIDENCE, seed = DEFAULT_SEED } = options;
  issues.push(...optionIssues(iterations, confidence, seed));
  if (issues.length > 0) return { ok: false, issues };
  if (iterations * sampleSize > MAX_DRAWS) {
    return { ok: false, issues: [{ code: 'too-much-work', message: `iterations × sample size is over ${MAX_DRAWS}` }] };
  }
  const rng = createRng(seed);
  const stats = new Float64Array(iterations);
  for (let i = 0; i < iterations; i++) stats[i] = statistic(rng);
  stats.sort(); // numeric for typed arrays; NaN sorts last
  const first = stats[0] as number;
  const last = stats[iterations - 1] as number;
  if (!Number.isFinite(estimate) || !Number.isFinite(first) || !Number.isFinite(last)) {
    return { ok: false, issues: [{ code: 'non-finite-result', message: 'the statistic overflowed; scale the values down' }] };
  }
  const alpha = 1 - confidence;
  return {
    ok: true,
    value: { estimate, lower: quantile(stats, alpha / 2), upper: quantile(stats, 1 - alpha / 2), confidence, iterations, seed },
  };
}

function optionIssues(iterations: number, confidence: number, seed: number): StatsIssue[] {
  const issues: StatsIssue[] = [];
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) {
    issues.push({ code: 'invalid-option', message: `iterations must be an integer in [1, ${MAX_ITERATIONS}]` });
  }
  if (!(confidence > 0 && confidence < 1)) issues.push({ code: 'invalid-option', message: 'confidence must be strictly between 0 and 1' });
  if (!isSeed(seed)) issues.push({ code: 'invalid-option', message: 'seed must be an integer in [0, 2^32 - 1]' });
  return issues;
}

function countIssues(counts: PassCounts, sample: 'base' | 'head' | undefined, minRuns: number): StatsIssue[] {
  const where = sample === undefined ? {} : { sample };
  const name = sample === undefined ? 'sample' : `${sample} sample`;
  const { passes, runs } = counts;
  if (!Number.isSafeInteger(runs) || runs < 0 || runs > TWO_32) {
    return [{ code: 'invalid-sample', message: `${name}: runs must be an integer in [0, 2^32]`, ...where }];
  }
  if (!Number.isSafeInteger(passes) || passes < 0 || passes > runs) {
    return [{ code: 'invalid-sample', message: `${name}: passes must be an integer in [0, runs]`, ...where }];
  }
  if (runs === 0) return [{ code: 'empty-sample', message: `${name} has no runs`, ...where }];
  if (runs < minRuns) return [{ code: 'too-few-runs', message: `${name} needs at least ${minRuns} runs`, ...where }];
  return [];
}

function valueIssues(values: readonly number[], sample: 'base' | 'head' | undefined): StatsIssue[] {
  const where = sample === undefined ? {} : { sample };
  const name = sample === undefined ? 'sample' : `${sample} sample`;
  if (values.length === 0) return [{ code: 'empty-sample', message: `${name} has no values`, ...where }];
  if (values.length < 2) return [{ code: 'too-few-runs', message: `${name} needs at least 2 values`, ...where }];
  const index = values.findIndex((value) => typeof value !== 'number' || !Number.isFinite(value));
  if (index >= 0) return [{ code: 'invalid-sample', message: `${name}: value ${index} is not a finite number`, ...where, index }];
  return [];
}

function isSeed(seed: number): boolean {
  return Number.isInteger(seed) && seed >= 0 && seed < TWO_32;
}

/** Pass rate of `runs` draws with replacement from a sample with `passes` passing runs. */
function resampleRate(rng: Rng, { passes, runs }: PassCounts): number {
  let count = 0;
  for (let i = 0; i < runs; i++) if (rng.nextInt(runs) < passes) count++;
  return count / runs;
}

function resampleMean(rng: Rng, values: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[rng.nextInt(values.length)] as number;
  return sum / values.length;
}

function mean(values: readonly number[]): number {
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/**
 * Upper tail 1 − Φ(t) = erfc(x) / 2 of the standard normal for t ≥ 0, with x = t / √2. Below
 * x = 1 it is (1 − erf(x)) / 2 with the series erf(x) = 2/√π · e^(−x²) · Σ 2^n x^(2n+1) /
 * (1·3·…·(2n+1)), whose terms are all positive. From x = 1 on it is e^(−t²/2) / (2√π · F(x)),
 * where F(x) = x + (1/2)/(x + 1/(x + (3/2)/(x + …))) is the continued fraction of
 * e^(−x²) / (√π · erfc(x)), evaluated with the modified Lentz method in under 300 steps (most
 * just above 1). e^(−t²/2) comes from t, not from x², so rounding x and x² does not cost
 * relative precision growing with t² (1e-13 at t = 37 when computed as e^(−x²)).
 */
function upperTail(t: number): number {
  if (t > 40) return 0; // 1 − Φ(40) ≈ 3.7e-350 is below the smallest double
  const x = t * Math.SQRT1_2;
  if (x < 1) return (1 - erfSeries(x)) / 2;
  const tiny = 1e-300;
  let f = x;
  let c = x;
  let d = 0;
  for (let k = 1; k < 1000; k++) {
    const a = k / 2;
    d = x + a * d;
    d = 1 / (d === 0 ? tiny : d);
    c = x + a / c;
    if (c === 0) c = tiny;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return expHalfSquare(t) / (2 * Math.sqrt(Math.PI) * f);
}

/**
 * e^(−t²/2) for t ≥ 0, with t split as high + low, high a multiple of 1/64, so high² is exact and
 * e^(−t²/2) = e^(−high²/2) · e^(−low · (t + high) / 2) loses no precision to rounding t².
 */
function expHalfSquare(t: number): number {
  const high = Math.round(t * 64) / 64;
  const low = t - high;
  return Math.exp((-high * high) / 2) * Math.exp((-low * (t + high)) / 2);
}

function erfSeries(x: number): number {
  const x2 = x * x;
  let term = x;
  let sum = x;
  for (let n = 1; n < 200 && term > sum * 1e-17; n++) {
    term *= (2 * x2) / (2 * n + 1);
    sum += term;
  }
  return (2 / Math.sqrt(Math.PI)) * Math.exp(-x2) * sum;
}
