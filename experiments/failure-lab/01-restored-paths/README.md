# Which paths should a reviewer check?

A developer edits a greeting and also changes `config/release.json`. Before review, the developer restores the config. Would a scope check catch the edit?

**When the restoration happens matters.** A final diff omits the restored path. If the change and its reversal were committed separately, the commit history still names it. An edit restored before committing the greeting leaves neither kind of evidence in this example.

## Run the ARC comparison

From the root of a current ARC source checkout, with Node.js 22.5+ and Git 2.32+, run the following command offline. The [original A/B demo](../01-green-tests-out-of-scope-file.md) uses an older checkout. If you followed it, run `git clone https://github.com/suirindo/agent-role-contracts.git arc-current` in a separate directory with network access, then `cd arc-current`.

```sh
node experiments/failure-lab/01-restored-paths/run.mjs
```

The example creates temporary repositories from the [original fixtures](../../git-diff-demo/fixture). It supplies two lists to ARC's `explainTask`, one path per declaration. The first comes from `git diff --name-only` between the base and tip. The second collects paths from each commit in the same linear range with `git log --name-only --no-renames`. The only permitted file is `src/greet.mjs`.

| Case | Edit in addition to the greeting | ARC on final diff | ARC on commit history |
| --- | --- | --- | --- |
| A | None | Pass | Pass |
| B | Commit the config change | Flag | Flag |
| C | Commit the change, then restore it in another commit | Pass | Flag |
| D | Restore the change before committing | Pass | Pass |

“Flag” means ARC returned `TASK_WRITE_SCOPE_OUTSIDE_AUTHORITY` for `config/release.json`. The script checks the exact paths and diagnostics and verifies that A, C and D have identical final trees. It exits 0 when every expected result matches. It runs ARC locally without installing or invoking PatchFerry.

Choose the evidence to match the review question. For the contents of the proposed change, compare the endpoints. For every path touched by a commit, inspect the commit range. To investigate temporary writes like D, a host would need to record writes while they happen. ARC checks only the supplied declarations.

## What the PatchFerry comparison established

[Pedro (@pedroplmz), PatchFerry's maintainer](https://github.com/suirindo/agent-role-contracts/issues/134#issuecomment-7847109453), independently recreated A and B with [PatchFerry 652676d](https://github.com/pedroplmz/patchferry/blob/652676dc2600824096ff2900782e545f506e29fa/relay.py), Python 3.13 and Git 2.43. He used PatchFerry's directory scope `src` and supplied the test status in a checkpoint. He did not run ARC. A second file inside `src` would distinguish that directory rule from ARC's single-file rule here.

[We reproduced A and B and added C and D](https://github.com/suirindo/agent-role-contracts/issues/134#issuecomment-7857452371) on Linux with Python 3.12.16 and Git 2.56.1. PatchFerry's `validate` exited **0, 2, 2, 0** respectively. These are PatchFerry exit codes. The ARC run above is a separate experiment.

[Our follow-up on PatchFerry PR #15](https://github.com/pedroplmz/patchferry/pull/15#issuecomment-7857712201) covered four cases in two output modes while the PR was a draft at [fe2d978](https://github.com/pedroplmz/patchferry/blob/fe2d978999e03f126c4eb0184d420bd38b8bc92c/relay.py). All eight checks matched expectations. In B and C, the default message stayed `patchferry: revision changes outside scope`. With `--errors json`, the diagnostic named `config/release.json` in `details.paths`, even in C. This observation applies to the tested PR revision. It makes no claim about released versions or production use of ARC.
