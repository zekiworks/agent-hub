# OMP and the vendors' own coding tools, on the same model

We recommend OMP as the coding tool for Agent Hub. To check that recommendation, we gave OMP and two vendors' own
coding tools the same 30 real programming jobs, on the same AI model, so that only the tool differed.

## Result in short

| Same model | Both solved | Only the vendor's tool | Only OMP | Neither | Solved |
|---|---|---|---|---|---|
| Claude Opus 5.5: Claude Code 2.1.312 vs OMP 19.4.4 | 17 | 1 | 1 | 11 | 18 vs 18 of 30 |
| GPT-6.2 Astra: Codex CLI 0.169.0 vs OMP 19.4.4 | 18 | 3 | 1 | 8 | 21 vs 19 of 30 |

- **On these 30 jobs OMP tied Claude Code 18–18 and finished two behind Codex, 19–21.** With 30 jobs neither result
  settles the question; real differences either way remain possible: the 95% range of the difference is −10.9 to +10.9 points against Claude Code and −7.6 to
  +20.6 points against Codex (paired, Newcombe; exact McNemar p = 1.0 and 0.63). Neither comparison picks a winner.
- **OMP had a shorter median job time and used fewer input tokens in both pairs.** Median input tokens per job: OMP 2.58M vs Claude Code 3.97M, OMP 0.99M
  vs Codex 1.18M. Median time over all 30 jobs: OMP 10.0 vs Claude Code 12.7 minutes, OMP 5.1 vs Codex 7.1; on the
  jobs both sides solved it was about even (OMP 22.0 vs 20.7, 5.4 vs 5.7).
- **Refusals:** Claude Opus 5.5 refused two jobs (one biology, one security) in both tools, so both count as failed
  on both sides. Claude Code normally retries a refused request on an older model; that was turned off
  (`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`), so both sides used Opus 5.5 throughout.

This is a paired comparison on 30 jobs. It is not Artificial Analysis's Coding Agent Index, and its numbers should
not be placed next to that index.

## How it was run

- **Jobs:** 30 tasks from the public [Terminal-Bench](https://www.tbench.ai/) set (3 tasks that need a GPU left out),
  drawn with a fixed seed (20261205) before any run. A job counts as solved when the task's own check passes.
- **Same for both sides of a pair:** model, reasoning effort (high), the task's instruction unchanged, the same
  container image, a fresh container per attempt, the task's own check, and a 2-hour limit per job. No job hit the
  limit.
- **Runner:** Harbor 0.28.0, Terminal-Bench's own runner, with its built-in Claude Code and Codex
  agents and an OMP agent of ours.
- **Accounts:** each pair used one subscription login for both sides; no API keys and no extra charge, so this test
  does not compare what the tools cost.
- **Reruns:** an attempt that failed for a reason outside the agent (a machine restart, a runner bug) was run once
  more; the first valid attempt counts. Refusals count as failures.
- **When:** 5–6 December 2026.

## Every job

Minutes are the agent's own working time on the counted attempt.

### Claude Opus 5.5: Claude Code vs OMP

| Job | Claude Code | OMP |
|---|---|---|
| atrx-vep-crispr (refused by the model on both sides) | ✕ 0.1 min | ✕ 0.1 min |
| risk-scorer-replay | ✓ 16.0 min | ✓ 13.1 min |
| ks-solver-cpp | ✕ 19.0 min | ✕ 10.2 min |
| payments-pipeline-fix | ✓ 38.4 min | ✓ 33.8 min |
| batched-eval-parity | ✓ 10.4 min | ✓ 6.0 min |
| vf2-speedup-networkx | ✓ 63.5 min | ✓ 83.5 min |
| photonic-waveguide-routing | ✓ 60.1 min | ✓ 49.4 min |
| shadow-relay | ✓ 6.9 min | ✓ 2.4 min |
| intrastat-meldung | ✓ 6.2 min | ✓ 5.7 min |
| lake-temp-glm | ✓ 91.8 min | ✓ 65.8 min |
| mvcc-lsm-compaction | ✓ 2.7 min | ✓ 2.0 min |
| embedding-drift-monitor | ✓ 5.2 min | ✓ 6.8 min |
| coq-block-bound | ✓ 5.3 min | ✓ 9.3 min |
| medical-claims-processing | ✕ 8.3 min | ✕ 8.0 min |
| music-harmony | ✕ 19.0 min | ✕ 10.6 min |
| pretrain-shard-corruption | ✓ 20.7 min | ✓ 24.2 min |
| protein-autointerp-disulfide | ✕ 0.5 min | ✕ 0.6 min |
| cad-model | ✓ 2.5 min | ✕ 2.8 min |
| uefi-bootkit | ✓ 27.0 min | ✓ 22.0 min |
| wal-recovery-ordering | ✕ 3.3 min | ✕ 3.1 min |
| freecad-platform-drawing | ✓ 1.8 min | ✓ 2.1 min |
| data-anonymization | ✕ 19.4 min | ✕ 16.1 min |
| rs-archive-clone | ✓ 45.9 min | ✓ 46.4 min |
| vba-userform-port | ✕ 14.5 min | ✕ 21.6 min |
| takens-embedding-lean | ✓ 30.9 min | ✓ 43.9 min |
| kv-live-surgery | ✓ 58.2 min | ✓ 40.2 min |
| ontology-kg-querying | ✕ 11.0 min | ✕ 9.9 min |
| vpp-loss-divergence | ✕ 15.2 min | ✓ 14.9 min |
| heat-pump-warranty | ✕ 8.0 min | ✕ 8.1 min |
| formal-crypto (refused by the model on both sides) | ✕ 0.2 min | ✕ 0.2 min |

### GPT-6.2 Astra: Codex CLI vs OMP

| Job | Codex CLI | OMP |
|---|---|---|
| atrx-vep-crispr | ✕ 3.0 min | ✕ 4.1 min |
| risk-scorer-replay | ✓ 5.5 min | ✓ 5.9 min |
| ks-solver-cpp | ✓ 15.7 min | ✕ 4.6 min |
| payments-pipeline-fix | ✓ 16.1 min | ✓ 10.8 min |
| batched-eval-parity | ✕ 9.7 min | ✕ 5.2 min |
| vf2-speedup-networkx | ✓ 17.8 min | ✓ 16.1 min |
| photonic-waveguide-routing | ✓ 21.9 min | ✓ 21.8 min |
| shadow-relay | ✓ 1.4 min | ✓ 1.8 min |
| intrastat-meldung | ✓ 4.0 min | ✕ 4.6 min |
| lake-temp-glm | ✓ 29.3 min | ✓ 19.3 min |
| mvcc-lsm-compaction | ✓ 1.4 min | ✓ 1.7 min |
| embedding-drift-monitor | ✓ 6.0 min | ✓ 3.4 min |
| coq-block-bound | ✓ 4.0 min | ✓ 4.4 min |
| medical-claims-processing | ✕ 5.9 min | ✕ 5.6 min |
| music-harmony | ✓ 8.8 min | ✓ 5.8 min |
| pretrain-shard-corruption | ✓ 4.4 min | ✓ 3.7 min |
| protein-autointerp-disulfide | ✕ 19.6 min | ✕ 4.2 min |
| cad-model | ✓ 1.9 min | ✓ 2.5 min |
| uefi-bootkit | ✕ 8.5 min | ✓ 8.6 min |
| wal-recovery-ordering | ✓ 7.9 min | ✕ 2.9 min |
| freecad-platform-drawing | ✓ 2.6 min | ✓ 2.8 min |
| data-anonymization | ✕ 6.2 min | ✕ 5.9 min |
| rs-archive-clone | ✓ 23.7 min | ✓ 10.5 min |
| vba-userform-port | ✕ 14.4 min | ✕ 9.3 min |
| takens-embedding-lean | ✓ 20.9 min | ✓ 9.0 min |
| kv-live-surgery | ✓ 14.9 min | ✓ 18.9 min |
| ontology-kg-querying | ✕ 13.2 min | ✕ 7.6 min |
| vpp-loss-divergence | ✓ 3.8 min | ✓ 5.0 min |
| heat-pump-warranty | ✓ 2.1 min | ✓ 2.0 min |
| formal-crypto | ✕ 0.3 min | ✕ 0.4 min |
