# Evaluation status: counters and gates in one place

This is the **single table** for the counters and decision gates that were previously restated at the end of many #47 and #37
comments. Change a row by pull request; an issue comment links here instead of repeating the numbers. Every row carries the
date it was last confirmed and the source it was read from. A value is quoted from its source, never recomputed here.
`tests/status-table.test.mjs` rejects a row without a date or a source link.

Vocabulary: `0` means counted and none found. `UNPROVEN` means claimed or intended but not shown with evidence. `UNMEASURED`
means nobody measured it; it is not zero. `SELF_REPORTED` means the reporter ran it and nobody else reproduced it.

## Counters

| Counter | Value | As of | Source |
| --- | --- | --- | --- |
| External real-workflow reports | 2 report-level: Burs-IA WORKNET (#45) and newworldba's one-file runbook task (#37). Both `SELF_REPORTED`; newworldba's declarations were maintainer-reproduced. Later external input is not counted here: #37 has a synthetic-workflow checklist and a counterpart problem report with no ARC run; #121 is synthetic-task feedback. | 2026-11-12 | [#45](https://github.com/suirindo/agent-role-contracts/issues/45), [#37](https://github.com/suirindo/agent-role-contracts/issues/37#issuecomment-6733208173), [#121](https://github.com/suirindo/agent-role-contracts/issues/121) |
| Independently verified external adoption | 0 (no later #47 or #37 comment records one) | 2026-11-12 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-6436165185) |
| External second real task, executed | `UNPROVEN` (reuse intent stated once, no second task shown; the maintainer asked on 2026-11-09 and no reply is recorded) | 2026-11-12 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-6436165185), [#37](https://github.com/suirindo/agent-role-contracts/issues/37#issuecomment-6733208173) |
| Natural incremental contradictions caught by ARC beyond existing controls | 0 in the recorded internal comparison (no later comparison recorded) | 2026-11-12 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-6436165185) |
| Human time saved | `UNMEASURED` | 2026-11-12 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47) |
| Problem interviews (private respondents) | 2 (one conditional interest, one skeptical; no later synthesis recorded) | 2026-11-12 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-6408133592) |
| Counterpart comparisons in progress | MartinLoop: invited, not run. HumanMirror: ARC side merged (#101), counterpart side 4 × `NOT_RUN` / setup blocked, no further run requested. ShipRules: fixture published, counterpart run pending (#75). ACS Guardian T4/T8: ARC 1.0.1 column published as a maintainer run (PR #116); the counterpart's reference suite was replayed by the maintainer, and the follow-on #117 pilot is `JOINT_NOT_FROZEN`. AAE profile for A2A: the counterpart's official cross-run checker was run once by the maintainer against a locally authored offline receiver report (24 pass); remote interoperability and independent QC not performed (#105). | 2026-11-12 | [#37](https://github.com/suirindo/agent-role-contracts/issues/37#issuecomment-6702979556), [#75](https://github.com/suirindo/agent-role-contracts/issues/75), [#115](https://github.com/suirindo/agent-role-contracts/issues/115), [#117](https://github.com/suirindo/agent-role-contracts/issues/117#issuecomment-6702954299), [#105](https://github.com/suirindo/agent-role-contracts/issues/105#issuecomment-6674923035) |
| Runtime enforcement by ARC | Stable 1.0.x: not claimed; native acceptance `UNKNOWN` (as of 2026-10-29). One exception, decided on 2026-12-21: "opt-in execution control and distributed recovery for the same single-operation use case", "not a general exactly-once guarantee". It is the `./runtime/recovery` subpath of `1.1.0-rc.1` (npm `next`), which corrects the one published in `1.1.0-rc.0` on 2026-12-22. Its limits are stated in [RECOVERY-RUNTIME.md](RECOVERY-RUNTIME.md). | 2026-12-28 | [#85](https://github.com/suirindo/agent-role-contracts/issues/85), [#69](https://github.com/suirindo/agent-role-contracts/issues/69), [#47 comment 2026-12-21](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-7907678225), [#151](https://github.com/suirindo/agent-role-contracts/issues/151) |

## Gates and decisions

| Gate | State | As of | Source |
| --- | --- | --- | --- |
| Stage A: stop feature churn, freeze v1.0.0 | Met (PRs #62, #63, #64 merged) | 2026-10-23 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47) |
| Readiness targets: 5 interviews, 2 independent hands-on evaluations, 1 real-workflow candidate | Activity targets, not traction. Recorded: 2 interviews, 0 independently reproduced external hands-on evaluations, 1 internal candidate. Unchanged at the readback before the decision date. | 2026-11-12 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47) |
| Product decision: continue selectively / narrow scope / pause adapter expansion | **Narrow scope.** Stable v1.0.x stays maintenance-only (decision of 2026-11-13); T4 (#117) and one human-measured external second task continue. Re-evaluate 2026-12-11, or earlier on a T4 freeze or an external second-task report. Limited exception, per the 2026-12-21 comment: `1.1.0-rc.0` (published 2026-12-22) with the recovery declaration and the opt-in `./runtime/recovery` execution control and distributed recovery, and nothing further. `1.1.0-rc.1` only corrects that preview | 2026-12-28 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-6840445357), [#47 comment 2026-12-21](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-7907678225), [#151](https://github.com/suirindo/agent-role-contracts/issues/151) |
| Feature and adapter expansion | Paused. Limited exception as of 2026-12-21: the recovery declaration and the opt-in `./runtime/recovery` execution control and distributed recovery in `1.1.0-rc.0` (published 2026-12-22), and nothing else. `1.1.0-rc.1` only corrects that preview. Other feature expansion stays on hold. No change to stable 1.0.x, `latest` or T4. | 2026-12-28 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-7902295134), [#47 comment 2026-12-21](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-7907678225), [#151](https://github.com/suirindo/agent-role-contracts/issues/151) |
| Distributed npm 1.0.0 README lags source | Resolved by `1.0.1`: it is npm `latest` and its packed README was read back; #53 closed as completed. The `1.0.0` tarball is immutable and keeps its README. A README change merged after a release ships with the next release. | 2026-11-12 | [#53](https://github.com/suirindo/agent-role-contracts/issues/53#issuecomment-6681144355) |
| Joint ERP pilot for T4 tool-definition drift (C0–C3) | Not run. Test Contract V0.3.4 (`1c2d5906`) is a final freeze candidate: `NOT_FROZEN`, `LAB_NOT_AUTHORIZED`, `ERP_NOT_RUN`. Rights & Permissions V0.1 is `NON_OPERATIVE`. ARC-side Annex D inputs are kept byte-exact in `experiments/external-evaluation/t4-f1-inputs/` | 2026-11-13 | [#117](https://github.com/suirindo/agent-role-contracts/issues/117) |
| Track C behavioural-fidelity research | No date; gated on an accepted real Controller task | 2026-10-28 | [#47](https://github.com/suirindo/agent-role-contracts/issues/47) |

## Scope decisions behind the 2026-12-21 rows

Three rows above cite the 2026-12-21 scope decisions: the runtime-enforcement counter, the product decision and the feature-expansion gate. This section quotes the two decisions as posted on issue #47, unmodified, so the rows can be read without following a link. It adds no decision of its own.

Order of events. The 2026-11-13 decision (narrow scope, feature expansion paused) stays approved and unchanged. The first 2026-12-21 comment (05:11:36Z) made one exception, limited to evaluating the `validateTaskRecovery` offline declaration check in `1.1.0-rc.0`. The second (09:29:55Z) extends that same exception, for the same single-operation use case only, to opt-in execution control and distributed recovery. The older, narrower wording is therefore superseded only to that extent. Stable 1.0.x stays maintenance-only, npm `latest` and the T4 inputs and pins are unchanged, and neither comment grants publication authority. The preview was published on 2026-12-22, after both comments.

Author: suirindo
Posted: 2026-12-21T05:11:36Z
URL: https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-7902295134

```text
### 2026-12-21 · Limited scope decision for recovery declarations

We are making one exception to the [November scope decision](https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-6840445357). We will evaluate `validateTaskRecovery` as an offline declaration check in **1.1.0-rc.0**, targeting the npm **next** channel. The check compares the approved operation, reported effects, compensation and renewed approval. It does not authorize execution, perform a rollback or guarantee delivery.

The 1.0.x maintenance policy and `latest` remain unchanged. This decision does not change the T4 inputs, pins, scope or permissions. All other feature expansion stays paused.

This is a scope decision only. No release is being announced. The external adoption and human measurement criteria remain open.

**日本語**　今回の例外は復旧宣言の照合APIに限定します。対象は1.1.0-rc.0（next）で、1.0.x、latest、T4の固定条件は維持します。公開完了や実務採用を示すものではありません。
```

Author: suirindo
Posted: 2026-12-21T09:29:55Z
URL: https://github.com/suirindo/agent-role-contracts/issues/47#issuecomment-7907678225

```text
### Scope update for the 1.1.0 preview

The approved exception for #149 now includes opt-in execution control and distributed recovery for the same single-operation use case. We will keep the offline validator separate, test competing claims, interrupted delivery and independent reconciliation, and withhold resends when evidence is insufficient. This is not a general exactly-once guarantee. The previous candidate is on hold pending integrated verification.

The 1.0.x line, npm `latest`, T4 inputs and pins remain unchanged. All other expansion remains paused. No publication is authorized by this note.
```

## How to update

Change the value, set **As of** to the date you confirmed it, and link the comment or run you read it from. Do not raise a
counter from a synthetic demo, an internal run, a merge, a listing or an intention. Those go in the source issue, not here.
