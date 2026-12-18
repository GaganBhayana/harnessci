## HarnessCI report

**Verdict: regressed.** The PR config passes less often: pass rate 90% → 40% (−50 pp, p < 0.001).

| Metric | main | skill-update | Difference |
| --- | ---: | ---: | --- |
| Pass rate | 27/30 (90%) | 12/30 (40%) | −50 pp [−70 pp, −30 pp] |
| Cost per run | $0.055 | $0.090 | +$0.035 [+$0.034, +$0.036] |
| Tokens per run | 3,577 | 3,577 | 0 [−25, +25] |
| Wall time per run | 32.3 s | 32.3 s | 0.0 s [−0.7 s, +0.7 s] |
| Tool calls per run | 8.9 | 8.9 | 0.0 [−0.4, +0.4] |
| Runs editing out of scope | 0/30 | 30/30 | |
| Tests deleted | 0 files, 0 cases | 0 files, 0 cases | |

<details><summary>Per-task results (3 tasks)</summary>

| Task | main | skill-update | Change |
| --- | ---: | ---: | ---: |
| fix-login: Task fix-login | 9/10 | 4/10 | −50 pp |
| add-retry: Task add-retry | 10/10 | 5/10 | −50 pp |
| docs-typo: Task docs-typo | 8/10 | 3/10 | −50 pp |

</details>

<sub>Differences are PR − base with 95% percentile bootstrap intervals (2,000 resamples, seed 1); significance also needs a two-proportion z-test p below 0.050. Each task counts with as many runs on both sides; runs are pooled across tasks and treated as independent.</sub>
