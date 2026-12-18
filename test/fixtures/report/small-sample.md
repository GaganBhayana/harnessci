## HarnessCI report

**Verdict: no significant change.** Too few runs to tell: pass rate 100% → 0% (−100 pp, p = 0.014). Add repeats before reading anything into it.

| Metric | Base | PR | Difference |
| --- | ---: | ---: | --- |
| Pass rate | 3/3 (100%) | 0/3 (0%) | −100 pp [−100 pp, −100 pp] |
| Cost per run | $0.051 | $0.051 | $0.000 [−$0.001, +$0.001] |
| Tokens per run | 3,517 | 3,517 | 0 [−23, +23] |
| Wall time per run | 30.5 s | 30.5 s | 0.0 s [−0.7 s, +0.7 s] |
| Tool calls per run | 9.0 | 9.0 | 0.0 [−1.3, +1.3] |
| Runs editing out of scope | 0/3 | 0/3 | |
| Tests deleted | 0 files, 0 cases | 0 files, 0 cases | |

<details><summary>Per-task results (1 task)</summary>

| Task | Base | PR | Change |
| --- | ---: | ---: | ---: |
| fix-login: Task fix-login | 3/3 | 0/3 | −100 pp |

</details>

<sub>Differences are PR − base with 95% percentile bootstrap intervals (2,000 resamples, seed 1); significance also needs a two-proportion z-test p below 0.050. Each task counts with as many runs on both sides; runs are pooled across tasks and treated as independent.</sub>
