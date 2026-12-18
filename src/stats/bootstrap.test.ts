import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIDENCE,
  DEFAULT_ITERATIONS,
  DEFAULT_SEED,
  MAX_ITERATIONS,
  bootstrapMean,
  bootstrapMeanDiff,
  bootstrapPassRate,
  bootstrapPassRateDiff,
  createRng,
  normalCdf,
  quantile,
  twoProportionTest,
} from './bootstrap.ts';
import type { BootstrapInterval, BootstrapResult, ProportionTest, ProportionTestResult, StatsIssue } from './bootstrap.ts';

function interval(result: BootstrapResult): BootstrapInterval {
  assert.ok(result.ok, `expected an interval: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  return result.value;
}

function tested(result: ProportionTestResult): ProportionTest {
  assert.ok(result.ok, `expected a test result: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  return result.value;
}

function issues(result: BootstrapResult | ProportionTestResult): StatsIssue[] {
  assert.equal(result.ok, false, 'expected issues');
  return result.ok ? [] : [...result.issues];
}

const codes = (result: BootstrapResult | ProportionTestResult): string[] => issues(result).map((issue) => issue.code);

function near(actual: number, expected: number, tolerance: number, what = 'value'): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);
}

// --- PRNG ---------------------------------------------------------------------------------------

test('mulberry32 matches a reference implementation (Python, 32-bit masks) for several seeds', () => {
  const draws = (seed: number): number[] => {
    const rng = createRng(seed);
    return [rng.nextUint32(), rng.nextUint32(), rng.nextUint32()];
  };
  assert.deepEqual(draws(0), [1144304738, 1416247, 958946056]);
  assert.deepEqual(draws(1), [2693262067, 11749833, 2265367787]);
  assert.deepEqual(draws(42), [2581720956, 1925393290, 3661312704]);
  assert.deepEqual(draws(123456789), [1107202814, 4169434471, 3372958138]);
  // The largest seed is a full 32-bit state, not truncated to a signed value.
  assert.deepEqual(draws(2 ** 32 - 1), [3850105811, 813802916, 3073704848]);
});

test('next() is the 32-bit draw divided by 2^32', () => {
  assert.equal(createRng(0).next(), 1144304738 / 2 ** 32);
  const rng = createRng(7);
  for (let i = 0; i < 1000; i++) {
    const x = rng.next();
    assert.ok(x >= 0 && x < 1);
  }
});

test('nextInt rejects draws above the largest multiple of the bound (no modulo bias)', () => {
  // bound 2^31 + 1: 2^32 mod bound = 2^31 − 1, so draws ≥ 2^31 + 1 are rejected. Seed 1 draws
  // 2693262067 (rejected), then 11749833, which is below the bound.
  assert.equal(createRng(1).nextInt(2 ** 31 + 1), 11749833);
  // A power of two never rejects: bound 2^32 returns the draw itself.
  assert.equal(createRng(1).nextInt(2 ** 32), 2693262067);
  assert.equal(createRng(1).nextInt(1), 0);
});

test('nextInt is roughly uniform', () => {
  const rng = createRng(DEFAULT_SEED);
  const counts = [0, 0, 0];
  for (let i = 0; i < 30_000; i++) counts[rng.nextInt(3)]! += 1;
  // Expected 10,000 each, standard deviation ≈ 82; 5 SD is a deterministic, generous bound.
  for (const count of counts) near(count, 10_000, 410, 'count');
});

test('nextInt has no modulo bias where plain modulo would show it', () => {
  // bound 3 · 2^30: 2^32 mod bound = 2^30, so `x % bound` would put half the draws below 2^30
  // instead of a third. 30,000 draws: SD of the count ≈ 82, so ±410 is 5 SD, far from 15,000.
  const rng = createRng(DEFAULT_SEED);
  let below = 0;
  for (let i = 0; i < 30_000; i++) if (rng.nextInt(3 * 2 ** 30) < 2 ** 30) below++;
  near(below, 10_000, 410, 'draws below 2^30');
});

test('createRng and nextInt refuse invalid seeds and bounds (programmer errors)', () => {
  for (const seed of [-1, 1.5, 2 ** 32, Number.NaN, Infinity]) assert.throws(() => createRng(seed), RangeError);
  const rng = createRng(0);
  for (const bound of [0, -1, 2.5, 2 ** 32 + 1, Number.NaN]) assert.throws(() => rng.nextInt(bound), RangeError);
});

// --- Quantiles and the normal CDF -----------------------------------------------------------------

test('quantile interpolates linearly between order statistics (type 7)', () => {
  const xs = [1, 2, 3, 4];
  assert.equal(quantile(xs, 0), 1);
  assert.equal(quantile(xs, 1), 4);
  assert.equal(quantile(xs, 0.5), 2.5); // h = 3 · 0.5 = 1.5 → 2 + 0.5 · (3 − 2)
  assert.equal(quantile(xs, 0.25), 1.75); // h = 0.75 → 1 + 0.75 · (2 − 1)
  assert.equal(quantile(Float64Array.of(10, 20, 40), 0.75), 30); // h = 1.5 → 20 + 0.5 · 20
  assert.equal(quantile([5], 0.3), 5);
  assert.equal(quantile([-Infinity, -Infinity, 1], 0.25), -Infinity);
  assert.throws(() => quantile([], 0.5), RangeError);
  for (const p of [-0.1, 1.1, Number.NaN]) assert.throws(() => quantile(xs, p), RangeError);
});

test('quantile of finite values far apart, or next to an infinite value, is not NaN or Infinity', () => {
  // high − low overflows to Infinity here, and 0 · Infinity is NaN at an exact order statistic.
  assert.equal(quantile([-1e308, 1e308], 0), -1e308);
  assert.equal(quantile([-1e308, 1e308], 0.5), 0);
  assert.equal(quantile([-1e308, 1e308], 1), 1e308);
  near(quantile([-1.7e308, 1.7e308], 0.25), -0.85e308, 1e293, 'quarter of a wide pair');
  assert.equal(quantile([1, Infinity], 0), 1);
  assert.equal(quantile([1, 2, Infinity], 0.5), 2);
  assert.equal(quantile([-Infinity, 1], 0.5), -Infinity);
  assert.equal(quantile([1, Infinity], 0.5), Infinity);
});

test('normalCdf matches known values in the centre and the tails', () => {
  assert.equal(normalCdf(0), 0.5);
  near(normalCdf(1.959963984540054), 0.975, 1e-15);
  near(normalCdf(-1.959963984540054), 0.025, 1e-16);
  // Deep lower tail keeps its relative precision (scipy.special.ndtr(-8) = 6.22096057427174e-16).
  near(normalCdf(-8) / 6.22096057427174e-16, 1, 1e-13, 'relative Φ(−8)');
  assert.equal(normalCdf(-Infinity), 0);
  assert.equal(normalCdf(Infinity), 1);
  for (const z of [0.1, 0.7, 1.3, 2.5, 4]) near(normalCdf(z) + normalCdf(-z), 1, 1e-15, `symmetry at ${z}`);
  assert.throws(() => normalCdf(Number.NaN), RangeError);
});

test('normalCdf keeps about 15 digits deep in the lower tail, where e^(−x²) used to lose them', () => {
  // References from 60-digit decimal arithmetic on the exact doubles (series and continued
  // fraction). Computing e^(−x²) from the rounded x = z/√2 and its rounded square costs relative
  // precision growing with z² (2.8e-14 at −20, 1.1e-13 at −37; scipy's ndtr has the same error).
  const reference: [number, number][] = [
    [-20, 2.7536241186062337e-89],
    [-20.5, 1.0764673258790961e-93],
    [-30, 4.9067139271481872e-198],
    [-35.25, 1.7154716480437871e-272],
    [-37, 5.7255712225245771e-300],
    [-37.5, 4.6053530095819552e-308],
  ];
  for (const [z, expected] of reference) near(normalCdf(z) / expected, 1, 1e-14, `relative Φ(${z})`);
  // Φ(−38) is subnormal and keeps about 9 digits; far beyond, the tails are exactly 0 and 1.
  near(normalCdf(-38) / 2.8854283600688e-316, 1, 1e-8, 'relative Φ(−38)');
  assert.equal(normalCdf(-1e307), 0);
  assert.equal(normalCdf(1e307), 1);
});

// --- Two-proportion test ------------------------------------------------------------------------

test('two-proportion z-test: hand-computed regression, 18/20 → 12/20', () => {
  // p̂_base = 0.9, p̂_head = 0.6, difference = −0.3.
  // Pooled p̄ = 30/40 = 0.75; SE = √(0.75 · 0.25 · (1/20 + 1/20)) = √(0.1875 · 0.1) = √0.01875 ≈ 0.136931.
  // z = −0.3 / √0.01875 = −√(0.09 / 0.01875) = −√4.8 ≈ −2.190890.
  // Two-sided p = 2 · (1 − Φ(2.190890)) = erfc(2.190890 / √2) ≈ 2 · (1 − 0.985770) ≈ 0.028460
  // (scipy: 0.028459736916310593). Significant at 5 %; expected counts 20 · 0.25 = 5, not small.
  const t = tested(twoProportionTest({ passes: 18, runs: 20 }, { passes: 12, runs: 20 }));
  assert.equal(t.baseRate, 0.9);
  assert.equal(t.headRate, 0.6);
  near(t.difference, -0.3, 1e-15);
  assert.equal(t.pooledRate, 0.75);
  near(t.standardError, Math.sqrt(0.01875), 1e-15);
  near(t.z, -Math.sqrt(4.8), 1e-12);
  near(t.pValue, 0.028459736916310593, 1e-14);
  assert.equal(t.smallSample, false);
});

test('two-proportion z-test: hand-computed small sample, 8/10 → 4/10', () => {
  // p̄ = 12/20 = 0.6; SE = √(0.6 · 0.4 · (1/10 + 1/10)) = √0.048 ≈ 0.219089.
  // z = −0.4 / √0.048 = −√(10/3) ≈ −1.825742; p = erfc(1.825742 / √2) ≈ 0.067889 (scipy:
  // 0.06788915486182903). Expected failures per group 10 · 0.4 = 4 < 5, so smallSample.
  const t = tested(twoProportionTest({ passes: 8, runs: 10 }, { passes: 4, runs: 10 }));
  near(t.z, -Math.sqrt(10 / 3), 1e-12);
  near(t.pValue, 0.06788915486182903, 1e-14);
  assert.equal(t.smallSample, true);
});

test('two-proportion z-test is symmetric: swapping base and head flips z, keeps p', () => {
  const forward = tested(twoProportionTest({ passes: 18, runs: 20 }, { passes: 12, runs: 20 }));
  const back = tested(twoProportionTest({ passes: 12, runs: 20 }, { passes: 18, runs: 20 }));
  assert.equal(back.z, -forward.z);
  assert.equal(back.pValue, forward.pValue);
});

test('two-proportion z-test with all-pass vs all-pass (SE = 0) reports no difference, not NaN', () => {
  for (const [base, head] of [
    [{ passes: 5, runs: 5 }, { passes: 7, runs: 7 }],
    [{ passes: 0, runs: 3 }, { passes: 0, runs: 9 }],
  ] as const) {
    const t = tested(twoProportionTest(base, head));
    assert.equal(t.standardError, 0);
    assert.equal(t.difference, 0);
    assert.equal(t.z, 0);
    assert.equal(t.pValue, 1);
    assert.equal(t.smallSample, true);
  }
});

test('two-proportion z-test with one run each: a number, flagged as a small sample', () => {
  // p̄ = 0.5, SE = √(0.25 · 2) = √0.5, z = 1 / √0.5 = √2, p = erfc(1) ≈ 0.157299.
  const t = tested(twoProportionTest({ passes: 0, runs: 1 }, { passes: 1, runs: 1 }));
  near(t.z, Math.SQRT2, 1e-15);
  near(t.pValue, 0.15729920705028516, 1e-15);
  assert.equal(t.smallSample, true);
});

test('two-proportion z-test keeps the precision of a tiny p-value', () => {
  // 200/200 → 0/200: p̄ = 0.5, SE = √(0.25 · 2/200) = 0.05, z = −20, p = 2Φ(−20) (60-digit reference).
  const t = tested(twoProportionTest({ passes: 200, runs: 200 }, { passes: 0, runs: 200 }));
  assert.equal(t.z, -20);
  near(t.pValue / 5.5072482372124675e-89, 1, 1e-14, 'relative p-value');
});

test('two-proportion z-test with a huge difference gives a tiny p-value, not NaN', () => {
  const t = tested(twoProportionTest({ passes: 1000, runs: 1000 }, { passes: 0, runs: 1000 }));
  near(t.z, -Math.sqrt(2000), 1e-9);
  assert.ok(t.pValue >= 0 && t.pValue < 1e-300);
});

test('two-proportion z-test refuses empty and invalid counts', () => {
  assert.deepEqual(issues(twoProportionTest({ passes: 0, runs: 0 }, { passes: 1, runs: 2 })), [
    { code: 'empty-sample', message: 'base sample has no runs', sample: 'base' },
  ]);
  assert.deepEqual(codes(twoProportionTest({ passes: 3, runs: 2 }, { passes: -1, runs: 2 })), ['invalid-sample', 'invalid-sample']);
  assert.deepEqual(codes(twoProportionTest({ passes: 1.5, runs: 2 }, { passes: 1, runs: Number.NaN })), ['invalid-sample', 'invalid-sample']);
  assert.deepEqual(codes(twoProportionTest({ passes: 0, runs: -1 }, { passes: 0, runs: Infinity })), ['invalid-sample', 'invalid-sample']);
});

// --- Bootstrap: hand-computed cases --------------------------------------------------------------

test('a sample with no spread has a zero-width interval at its value', () => {
  const rate = interval(bootstrapPassRate({ passes: 4, runs: 4 }));
  assert.deepEqual([rate.estimate, rate.lower, rate.upper], [1, 1, 1]);
  const diff = interval(bootstrapMeanDiff([1, 1], [3, 3, 3]));
  assert.deepEqual([diff.estimate, diff.lower, diff.upper], [2, 2, 2]);
  const same = interval(bootstrapPassRateDiff({ passes: 6, runs: 6 }, { passes: 3, runs: 3 }));
  assert.deepEqual([same.estimate, same.lower, same.upper], [0, 0, 0]);
});

test('bootstrap of [0, 1]: resampled means are 0, 0.5, 1 with probability 1/4, 1/2, 1/4', () => {
  // With 10,000 resamples about 2,500 are 0 and 2,500 are 1, so the 2.5 % and 97.5 % quantiles
  // fall inside those blocks (positions 249.975 and 9749.025), and the 30 % and 70 % quantiles
  // (positions 2999.7 and 6999.3) inside the block of 0.5s.
  const wide = interval(bootstrapMean([0, 1]));
  assert.deepEqual([wide.estimate, wide.lower, wide.upper], [0.5, 0, 1]);
  const narrow = interval(bootstrapMean([0, 1], { confidence: 0.4 }));
  assert.deepEqual([narrow.lower, narrow.upper], [0.5, 0.5]);
});

test('pass-rate bootstrap equals the mean bootstrap of the same runs (passes first), bit for bit', () => {
  const runs = [1, 1, 1, 1, 1, 1, 1, 0, 0, 0];
  for (const seed of [0, 1, 99]) {
    const options = { seed, iterations: 2000 };
    assert.deepEqual(interval(bootstrapPassRate({ passes: 7, runs: 10 }, options)), interval(bootstrapMean(runs, options)));
  }
});

test('one resample: both bounds are that resample', () => {
  const one = interval(bootstrapMean([1, 2, 3, 4, 5], { iterations: 1 }));
  assert.equal(one.lower, one.upper);
  assert.equal(one.iterations, 1);
});

// --- Bootstrap: agreement with normal theory ----------------------------------------------------

test('pass-rate interval at 50/100 is close to 0.5 ± 1.96 · 0.05', () => {
  const r = interval(bootstrapPassRate({ passes: 50, runs: 100 }));
  assert.equal(r.estimate, 0.5);
  near(r.lower, 0.402, 0.015, 'lower');
  near(r.upper, 0.598, 0.015, 'upper');
});

test('mean interval of 0..99 is close to 49.5 ± 1.96 · σ/√n', () => {
  // Population SD of 0..99 is √((100² − 1) / 12) ≈ 28.866, so the bootstrap SE is ≈ 2.8866 and
  // the normal interval is 49.5 ± 5.658.
  const values = Array.from({ length: 100 }, (_, i) => i);
  const r = interval(bootstrapMean(values));
  assert.equal(r.estimate, 49.5);
  near(r.lower, 43.84, 0.3, 'lower');
  near(r.upper, 55.16, 0.3, 'upper');
});

test('pass-rate difference interval: a clear regression excludes 0, equal rates straddle it', () => {
  // 18/20 → 12/20: unpooled SE = √(0.9 · 0.1 / 20 + 0.6 · 0.4 / 20) = √0.0165 ≈ 0.128,
  // so roughly −0.3 ± 0.25.
  const regressed = interval(bootstrapPassRateDiff({ passes: 18, runs: 20 }, { passes: 12, runs: 20 }));
  near(regressed.estimate, -0.3, 1e-15);
  assert.ok(regressed.upper < 0, `upper ${regressed.upper} should be below 0`);
  near(regressed.lower, -0.55, 0.06, 'lower');
  near(regressed.upper, -0.05, 0.06, 'upper');
  // 50/100 → 50/100: SE = √(2 · 0.0025) ≈ 0.0707, so ≈ ±0.139.
  const equal = interval(bootstrapPassRateDiff({ passes: 50, runs: 100 }, { passes: 50, runs: 100 }));
  assert.equal(equal.estimate, 0);
  near(equal.lower, -0.139, 0.02, 'lower');
  near(equal.upper, 0.139, 0.02, 'upper');
});

test('mean difference interval is head − base', () => {
  const base = [100, 110, 90, 105, 95, 100, 102, 98];
  const head = base.map((x) => x + 50);
  const r = interval(bootstrapMeanDiff(base, head));
  assert.equal(r.estimate, 50);
  assert.ok(r.lower > 40 && r.upper < 60 && r.lower < 50 && r.upper > 50);
  const back = interval(bootstrapMeanDiff(head, base));
  assert.equal(back.estimate, -50);
});

test('a higher confidence gives a wider interval from the same seed', () => {
  const values = [3, 9, 4, 12, 7, 1, 8, 6, 10, 2];
  const r80 = interval(bootstrapMean(values, { confidence: 0.8 }));
  const r99 = interval(bootstrapMean(values, { confidence: 0.99 }));
  assert.ok(r99.lower < r80.lower && r99.upper > r80.upper);
});

// --- Determinism --------------------------------------------------------------------------------

test('same samples, options and seed give identical intervals; another seed differs', () => {
  const base = [12.5, 9.1, 14.2, 11.8, 10.4, 13.3];
  const head = [15.1, 13.9, 16.4, 12.2, 17.8, 14.6, 15.5];
  const a = interval(bootstrapMeanDiff(base, head, { seed: 2027 }));
  const b = interval(bootstrapMeanDiff(base, head, { seed: 2027 }));
  assert.deepEqual(a, b);
  const c = interval(bootstrapMeanDiff(base, head, { seed: 2028 }));
  assert.notDeepEqual([a.lower, a.upper], [c.lower, c.upper]);
  assert.equal(c.seed, 2028);
  const p1 = interval(bootstrapPassRateDiff({ passes: 7, runs: 10 }, { passes: 9, runs: 10 }, { seed: 5, iterations: 3000 }));
  const p2 = interval(bootstrapPassRateDiff({ passes: 7, runs: 10 }, { passes: 9, runs: 10 }, { seed: 5, iterations: 3000 }));
  assert.deepEqual(p1, p2);
});

test('intervals for a fixed seed match an independent reference, so they stay the same across versions', () => {
  // Pinned from a separate Python implementation (mulberry32 with 32-bit masks, rejection sampling,
  // base resampled before head, type 7 quantiles), not from this code. A change in the stream, the
  // order of the samples or the quantile changes these numbers, and with them reports and cached
  // results for the same runs and seed.
  const options = { iterations: 1000, confidence: 0.9, seed: 2027 };
  const base = [12.5, 9.1, 14.2, 11.8, 10.4, 13.3];
  const head = [15.1, 13.9, 16.4, 12.2, 17.8, 14.6, 15.5];
  const bounds = (result: BootstrapResult): number[] => [interval(result).lower, interval(result).upper];
  assert.deepEqual(bounds(bootstrapPassRate({ passes: 7, runs: 10 }, options)), [0.5, 0.9]);
  assert.deepEqual(bounds(bootstrapPassRateDiff({ passes: 7, runs: 10 }, { passes: 9, runs: 10 }, options)), [-0.09999999999999998, 0.5]);
  assert.deepEqual(bounds(bootstrapMean(base, options)), [10.699166666666667, 13.016666666666666]);
  assert.deepEqual(bounds(bootstrapMeanDiff(base, head, options)), [1.6183333333333327, 4.761904761904761]);
});

test('defaults are reported in the result and inputs are not changed', () => {
  const values = [5, 3, 9, 1];
  const r = interval(bootstrapMean(values));
  assert.equal(r.iterations, DEFAULT_ITERATIONS);
  assert.equal(r.confidence, DEFAULT_CONFIDENCE);
  assert.equal(r.seed, DEFAULT_SEED);
  assert.deepEqual(values, [5, 3, 9, 1]);
  assert.deepEqual(r, interval(bootstrapMean(values, { iterations: DEFAULT_ITERATIONS, confidence: DEFAULT_CONFIDENCE, seed: DEFAULT_SEED })));
});

// --- Bootstrap: degenerate input ----------------------------------------------------------------

test('empty samples and single runs are refused, naming the sample', () => {
  assert.deepEqual(issues(bootstrapPassRate({ passes: 0, runs: 0 })), [{ code: 'empty-sample', message: 'sample has no runs' }]);
  assert.deepEqual(issues(bootstrapMean([])), [{ code: 'empty-sample', message: 'sample has no values' }]);
  assert.deepEqual(issues(bootstrapPassRate({ passes: 1, runs: 1 })), [{ code: 'too-few-runs', message: 'sample needs at least 2 runs' }]);
  assert.deepEqual(issues(bootstrapMeanDiff([4], [])), [
    { code: 'too-few-runs', message: 'base sample needs at least 2 values', sample: 'base' },
    { code: 'empty-sample', message: 'head sample has no values', sample: 'head' },
  ]);
  assert.deepEqual(issues(bootstrapPassRateDiff({ passes: 2, runs: 2 }, { passes: 0, runs: 1 })), [
    { code: 'too-few-runs', message: 'head sample needs at least 2 runs', sample: 'head' },
  ]);
});

test('non-finite and non-number values are refused with their index', () => {
  assert.deepEqual(issues(bootstrapMean([1, Number.NaN, 3])), [
    { code: 'invalid-sample', message: 'sample: value 1 is not a finite number', index: 1 },
  ]);
  assert.deepEqual(issues(bootstrapMeanDiff([Infinity, 1], [1, 2, -Infinity])), [
    { code: 'invalid-sample', message: 'base sample: value 0 is not a finite number', sample: 'base', index: 0 },
    { code: 'invalid-sample', message: 'head sample: value 2 is not a finite number', sample: 'head', index: 2 },
  ]);
  // A hole in a sparse array and a value that is not a number (from untyped JSON) are refused too.
  assert.deepEqual(codes(bootstrapMean([1, , 3] as number[])), ['invalid-sample']);
  assert.deepEqual(codes(bootstrapMean([1, '2'] as unknown as number[])), ['invalid-sample']);
});

test('invalid pass counts are refused', () => {
  assert.deepEqual(codes(bootstrapPassRate({ passes: 3, runs: 2 })), ['invalid-sample']);
  assert.deepEqual(codes(bootstrapPassRate({ passes: -1, runs: 2 })), ['invalid-sample']);
  assert.deepEqual(codes(bootstrapPassRate({ passes: 1, runs: 2.5 })), ['invalid-sample']);
  assert.deepEqual(codes(bootstrapPassRateDiff({ passes: Number.NaN, runs: 2 }, { passes: 1, runs: 2 })), ['invalid-sample']);
});

test('invalid options are refused together, never producing NaN bounds', () => {
  for (const confidence of [0, 1, -0.5, 1.5, Number.NaN]) {
    assert.deepEqual(issues(bootstrapMean([1, 2], { confidence })), [
      { code: 'invalid-option', message: 'confidence must be strictly between 0 and 1' },
    ]);
  }
  for (const iterations of [0, -10, 2.5, Number.NaN, MAX_ITERATIONS + 1]) {
    assert.deepEqual(codes(bootstrapMean([1, 2], { iterations })), ['invalid-option']);
  }
  for (const seed of [-1, 0.5, 2 ** 32]) assert.deepEqual(codes(bootstrapMean([1, 2], { seed })), ['invalid-option']);
  assert.deepEqual(codes(bootstrapPassRateDiff({ passes: 0, runs: 0 }, { passes: 1, runs: 2 }, { iterations: 0, confidence: 2, seed: -1 })), [
    'empty-sample',
    'invalid-option',
    'invalid-option',
    'invalid-option',
  ]);
});

test('the largest seed is accepted', () => {
  assert.equal(interval(bootstrapMean([1, 2, 3], { seed: 2 ** 32 - 1, iterations: 100 })).seed, 2 ** 32 - 1);
});

test('too much work is refused before resampling', () => {
  const values = Array.from({ length: 200 }, (_, i) => i);
  assert.deepEqual(codes(bootstrapMean(values, { iterations: MAX_ITERATIONS })), ['too-much-work']);
  assert.deepEqual(codes(bootstrapPassRate({ passes: 100_000, runs: 200_000 }, { iterations: 1000 })), ['too-much-work']);
});

test('values whose sum overflows are reported, not returned as Infinity or NaN', () => {
  assert.deepEqual(codes(bootstrapMean([1.7e308, 1.7e308])), ['non-finite-result']);
  assert.deepEqual(codes(bootstrapMeanDiff([-1.7e308, -1.7e308], [1.7e308, 1.7e308])), ['non-finite-result']);
  // Large values that do not overflow are fine.
  const big = interval(bootstrapMean([1e300, 3e300]));
  assert.ok(Number.isFinite(big.lower) && Number.isFinite(big.upper));
});
