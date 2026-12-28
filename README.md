# React Code Review Plugin

Modular code review workflows for **React** codebases, packaged as a Claude plugin.

This is not a general-purpose review system. Every rule module assumes the code under review is a React application; modules that need more than that (FSD, Electron, Tailwind, React Three Fiber) declare it in their own header and are skipped when the assumption does not hold.

## Install

Run these in Claude Code:

```
/plugin marketplace add XsQuare01/claude-code-review-pluigin
/plugin install react-code-review-plugin@react-code-review
/reload-plugins
```

Choose the **user** scope so the workflows are available in every project. The commands become `/code-review`, `/code-review-fast`, and the rest — no files are copied into the project or into `~/.claude`.

> **The rules and the default report language are Korean.** Every rule module is written in Korean, and `00-rule.md` tells the reviewer to write findings and the saved report in Korean unless you ask for another language. Say so in the request — "review in English" — and the reports come back in English; the rules the reviewer reads stay Korean either way.

To develop against a local checkout instead, point the marketplace at the directory:

```
/plugin marketplace add /absolute/path/to/claude-code-review-pluigin
```

### Update and remove

```
/plugin marketplace update react-code-review
/reload-plugins
```

Then confirm the version changed:

```bash
claude plugin list      # expect the new Version:
```

**A version bump is what makes an update take effect.** Refreshing the marketplace on an unchanged version does nothing to the install, and reports success anyway. See [Versioning](#versioning).

To remove it:

```
/plugin uninstall react-code-review-plugin@react-code-review
```

> **Avoid `/plugin update` for this plugin.** In our testing it installed an unrelated plugin instead of updating this one — twice, both with no argument and with `react-code-review-plugin@react-code-review` named explicitly. Both times the output was `✓ Installed code-review`, and Anthropic's official `code-review` plugin appeared in the plugin list. The marketplace-refresh path above is what actually moved the install from 2.0.0 to 2.1.0, reporting `Updated 1 marketplace (1 plugin bumped)`.
>
> The `claude plugin update <plugin>@<marketplace>` CLI form exists but we have not tested it. If you use it, verify with `claude plugin list` afterwards.

### Versioning

The plugin sets an explicit `version` in `.claude-plugin/plugin.json`, and Claude Code uses that string as its **cache key**. An installed copy only updates when the version changes — pushing commits under the same version leaves every install stale, and every surface reports health: `claude plugin list` shows the expected version, `claude plugin details` lists all seven skills, and a marketplace refresh says it succeeded. Nothing surfaces the mismatch.

So **every change bumps the version** — documentation included.

| Part | When |
|------|------|
| PATCH (`2.2.0` → `2.2.1`) | **the default.** Fixes, wording, documentation, new or reworded rules inside an existing module, tuning an existing workflow |
| MINOR (`2.2.1` → `2.3.0`) | a new rule module file, a workflow gaining a substantial validated capability it did not have, **or an intentionally accepted internal producer→orchestrator interface change for registered structured owners when that change adds a substantial validated structured-output capability while public Markdown remains compatible** |
| MAJOR | changes that invalidate existing rule IDs or past reports |

When unsure, use PATCH. The version here is a cache key and a change signal, not a compatibility contract — nothing resolves it as a dependency range, so an over-large bump communicates something that did not happen, while an extra patch number costs nothing.

`scripts/check-version-bump.mjs` enforces this in CI: any pull request whose diff is non-empty must change the version, or the check fails. The script guidance mirrors the same policy: an internal protocol change alone is not automatically MINOR, but the registered structured-owner upgrade in `2.4.0` counts because it added a substantial validated structured-output capability without breaking the public Markdown contract.

Deciding per-change whether something "really ships" is a judgment call, and a judgment call is where the exception that breaks the rule gets made. A spare patch number costs nothing; a stale install costs an hour of reviewing against the wrong rules.

`version` lives in `plugin.json` only. The marketplace entry deliberately omits it: `plugin.json` wins when both are set, so a second copy can only drift.

### Verify the install

**Is it installed and enabled?**

```bash
claude plugin list
```

Look for `react-code-review-plugin@react-code-review` with `Scope: user` and `Status: ✔ enabled`.

**Did every component load?**

```bash
claude plugin details react-code-review-plugin@react-code-review
```

Expect `Skills (7)` and `Agents (1)`. The command also prints the always-on token cost the plugin adds to each session.

**Is the installed copy current?** The two commands above cannot tell you this — a stale install still lists cleanly with all seven skills. Compare the installed commit against the source:

```bash
grep -o '"gitCommitSha": "[a-f0-9]*"' ~/.claude/plugins/installed_plugins.json
git -C /path/to/claude-code-review-pluigin rev-parse HEAD
```

**Are the rules self-consistent?**

```bash
node ~/.claude/plugins/cache/react-code-review/react-code-review-plugin/*/scripts/validate-rules.mjs
```

**Is a review actually using them?** Run `/code-review` once and check the rules directory the report cites (`workflow-contract.md` C-1). It must be the plugin path — `~/.claude/review-rules` means it fell through to the stale fallback.

> **Do not copy `skills/` and `review-rules/` into `~/.claude/`.** That was the old way to use this repo and it drifts: the copy stops receiving rule updates while still looking installed, and reviews quietly run against stale rules. It is also the trap the third fallback below creates. If a copy already exists at `~/.claude/skills/code-review*`, remove it after installing the plugin — see [Troubleshooting](#troubleshooting).

### Troubleshooting

**Two sets of `/code-review` commands appear, or a report cites rule IDs this repo does not have.**

An older manual copy under `~/.claude/` is installed alongside the plugin. Home skills load under their bare name while plugin skills are namespaced, so `/code-review` resolves to the copy and the plugin's commands sit behind the `react-code-review-plugin:` prefix — the copy wins the name you actually type. A copy predating the current inventory is worse than stale: under the old `00`–`12` numbering `03` meant state rules, where it now means React runtime rules, so its findings cannot be traced against current rule text at all.

Detect it — any output means the copy is present:

```bash
ls -d ~/.claude/skills/code-review* ~/.claude/review-rules 2>/dev/null
```

The plugin needs neither path. Remove them and reload:

```bash
rm -rf ~/.claude/skills/code-review* ~/.claude/review-rules
```

```
/reload-skills
```

Keep the copy only if it holds edits that were never pushed here — diff it against this repository before deleting.

Removing the copy does **not** hand the bare `/code-review` name to this plugin. Claude Code ships its own `code-review` skill, so that name resolves to the built-in review while this plugin's default pass is `react-code-review-plugin:code-review`. The other six commands — `code-review-full`, `-fast`, `-commit`, `-props`, `-math`, `-exception` — are unique to this plugin and work unprefixed. When a report's rules directory or heading looks wrong, check which of the two you invoked before suspecting the install.

**`EBUSY: resource busy or locked` when adding the marketplace.**

```
Error: Failed to finalize marketplace cache. Please manually delete the directory at
C:\Users\<you>\.claude\plugins\marketplaces\react-code-review if it exists and try again.

Technical details: EBUSY: resource busy or locked, rename
'...\marketplaces\XsQuare01-claude-code-review-pluigin' -> '...\marketplaces\react-code-review'
```

The marketplace is named `react-code-review` while the repository is named `claude-code-review-pluigin`, so `marketplace add` clones into a directory named after the repo and then renames it to the marketplace name. On Windows that rename fails while anything still holds the destination — a previous partial add, an editor, a file watcher, or an indexer. Delete the directory the error names and add it again:

```bash
rm -rf ~/.claude/plugins/marketplaces/react-code-review
```

```
/plugin marketplace add XsQuare01/claude-code-review-pluigin
/plugin install react-code-review-plugin@react-code-review
```

The install itself is unaffected by the failed rename — a marketplace that never finalized simply is not there, so nothing partial is left behind to clean up beyond that directory.

## React version support

The baseline is **React 18**. Rules that only hold on a newer version, or only under a particular rendering model, carry that condition in the rule text and are skipped when the condition is not met. The project's React version comes from `package.json`; when it cannot be determined, version-gated rules do not apply.

| Gate | Applies when | Rules |
|------|--------------|-------|
| React 18+ | baseline | everything not listed below |
| React 19+ | `react` >= 19 | `03-1` conditional `use`, `03-10` Actions / `useActionState` / `useFormStatus` / `useOptimistic`, ref-as-prop |
| React Compiler | compiler enabled in build config | `03-10`, `04-6`, `14-4` — no manual memoization is demanded or removed |
| SSR / SSG | server rendering in use | `03-8` hydration parity, `03-9` `getServerSnapshot` |
| RSC | `'use client'` / `'use server'` present, or an RSC framework configured | all of `21-rsc.md` |

A version-gated rule that fires on a project that cannot use the API is a false positive, not a suggestion to upgrade.

## Workflows

| Command | Scope |
|---------|-------|
| `/code-review` | Bounded default review — one consolidated pass over all numbered modules |
| `/code-review-fast` | Compressed single-agent review that reports only high-impact defects — rule violations and intent mismatches alike |
| `/code-review-commit` | Same modules, scoped to a single commit patch |
| `/code-review-full` | Exhaustive multi-pass: general (per-module) + props + math + exception, plus correctness with `--correctness on` |
| `/code-review-props` | Props drilling, handler tunneling, argument passing |
| `/code-review-math` | 3D transform / matrix logic (Three.js, R3F, WebGL) |
| `/code-review-exception` | Exception handling, propagation, fallback, recovery |

`/code-review-full` accepts `--verify` to control its cross-verification pass — `selective` (default), `exhaustive`, or `off`. See [Cross-verification](#cross-verification-25) below.

`/code-review-full` also accepts `--correctness on|off` (default `off`) to add a correctness pass. See [Correctness pass](#correctness-pass-in-code-review-full-2170) below.

`/code-review` accepts `--module` to restrict the pass to specific rule modules. Tokens resolve against the module filenames at runtime — by number (`--module 01,02`), by slug (`--module fsd,type`), or by unambiguous slug prefix. An unknown or ambiguous token stops the review and lists the available modules rather than silently falling back to a full pass; modules that were filtered out are never reported as passing.

## Rule modules

Numbered modules (`review-rules/[0-9]*.md`) are loaded by the general review passes. The numbering is contiguous and doubles as execution order — **rule IDs always match the file prefix**.

| # | Module | Focus |
|---|--------|-------|
| 00 | `00-rule.md` | Common rules — scope, rule-ID convention, report output |
| 01 | `01-fsd.md` | FSD layers, public API, feature naming *(FSD only)* |
| 02 | `02-type.md` | Type safety, trust boundaries, assertions, tsconfig-aware judgment |
| 03 | `03-react-rules.md` | Hooks rules, render purity, key stability, derived state |
| 04 | `04-state.md` | Effects, cleanup, deps, async state, rerenders |
| 05 | `05-structure.md` | Function/component size, separation of concerns |
| 06 | `06-jsx.md` | Conditional rendering, list rendering, JSX readability |
| 07 | `07-naming.md` | Naming and comments |
| 08 | `08-constants.md` | Magic values, constant duplication and placement |
| 09 | `09-code-quality.md` | Imports, dead code, consistency, anti-patterns |
| 10 | `10-principles.md` | Development principles (SSOT, SRP, DRY, …) |
| 11 | `11-styling.md` | Tailwind + design tokens *(Tailwind only)* |
| 12 | `12-accessibility.md` | Semantics, keyboard, focus, labels, ARIA |
| 13 | `13-dx.md` | Discoverability, change safety, onboarding |
| 14 | `14-react-performance.md` | Virtualization, code splitting, input responsiveness |
| 15 | `15-performance.md` | Algorithmic complexity, data structures |
| 16 | `16-api-contract.md` | Contract compatibility, schema/mapper alignment, query keys |
| 17 | `17-concurrency.md` | Duplicate submits, race/order, cancellation, idempotency |
| 18 | `18-dangerous-change.md` | Auth, destructive data changes, payments, secrets |
| 19 | `19-intent.md` | Problem framing, trade-offs, justification |
| 20 | `20-deletion-regression.md` | Deletion regression checks |
| 21 | `21-rsc.md` | Server/client boundary, Server Functions, serialization *(RSC only)* |

Non-numbered files are excluded from the automatic scan:

- `fast.md` — compressed ruleset for `/code-review-fast` (its reviewer also gets `00-rule.md` and `correctness.md`)
- `props.md` — `P-x` rules for `/code-review-props`
- `math.md` — `A-x` / `C-x` rules for `/code-review-math`
- `exception.md` — `EX-x` rules for `/code-review-exception`
- `workflow-contract.md` — shared execution contract (not a rule module)
- `verifier-prompt.md` — cross-verification instructions that `scripts/prepare-verification.mjs` turns into one prompt file per verifier task (not a rule module)
- `catalog.json` — applicability metadata (not a rule module)

## Shared workflow contract

`review-rules/workflow-contract.md` holds the procedure every workflow shares: rules-directory resolution, module discovery, applicability gating, diff range, excluded paths, execution safety, report naming, and honest failure reporting. Each skill references it and declares only what differs in its own mode — scope, module set, fan-out strategy, output density.

The contract exists because the alternative had already failed: the same procedure copied into seven skill documents drifted apart, and workflows started behaving differently for the same request.

### Location checking in `/code-review` (2.6.1)

`/code-review` findings get their quoted lines compared against the files they name. A quote that does not match becomes `위치 미확인` with a reason; the finding itself stays, because a wrong line number does not make a claim false.

The command stays a legacy Markdown producer and keeps its single sub-agent. It emits a small `REVIEW_LOCATIONS` block — four fields per finding — alongside its table, and the orchestrator pipes that to the check. `2.6.0` tried moving this command to full structured output instead and timed out: one agent covering every module had to write a complete envelope per finding in a single JSON response. Four fields is what a consolidated pass can afford.

Missing or malformed, the block costs nothing — the report says `대조 미실행` and keeps every finding. There is no corrective retry, because retrying a large single response is part of what timed `2.6.0` out.

### Structured producer results, accepted internal interface in 2.4.0

`REVIEW_RESULT_CONTRACT_V1` is an intentionally accepted **internal producer→orchestrator interface change**. It ships in `2.4.0` as a **MINOR** change because the public Markdown report stays stable while a registered set of producers moves to a structured envelope.

Structured-v1 owners **when this interface shipped in 2.4.0** were:

- `/code-review-full` for numbered modules plus its full specialist dispatch
- `/code-review-props`
- `/code-review-math`
- `/code-review-exception`

and the legacy producers were `/code-review`, `/code-review-commit` and `/code-review-fast`.

**Current ownership** — `/code-review-fast` moved to structured-v1 in 2.28.0:

| Structured-v1 owners | Legacy producers |
|---|---|
| `/code-review-full`, `/code-review-fast`, `/code-review-props`, `/code-review-math`, `/code-review-exception` | `/code-review`, `/code-review-commit` |

`workflow-contract.md` C-6A is the authority; this table is a summary of it, and `validate-rules.mjs` fails the build when the two disagree.

`2.6.0` briefly moved `/code-review` into the structured owners so it could gain a location check. That release was reverted: a consolidated single-agent workflow made to emit a full V1 envelope per finding ran out of time before it could finish, while the fan-out workflows were fine because they divide that output across agents. The cost of a producer contract lives in **output per agent**, not in prompt size, so the same contract is affordable for `full` and not for `default`. `/code-review` is a legacy producer again, and a future location check for it has to fit that shape.

`agents/correctness-reviewer.md` is **not** a phase-1 structured-v1 owner. It stays an optional direct/evidence-first agent until a built-in orchestrator consumer exists that validates and renders its output.

Numbered rule modules and specialist rule docs are **workflow-neutral domain judgment docs**. They explain what facts a useful finding should cover, but they do not own schema fields, retry policy, renderer behavior, or raw-output instructions.

For structured owners, producers return one raw JSON object with `findings` and `openQuestions`; they do not return Markdown or `severity`. A finding records `impact`, `confidence`, and a `verified`, `deleted`, or `unverified` location. An `unverified` location carries a reason instead of a made-up path or line, and it remains a finding when the defect is established but the exact anchor cannot yet be verified. `openQuestions` is for unresolved claim truth or search scope instead — especially incomplete absence/possibility claims under `00-11`, or explicit follow-up investigation. High-impact findings must name one of five closed categories: user malfunction, data loss, security exposure, verification failure, or external breakage. Low-impact findings may carry `evidence`, but do not require it. Correctness keeps the same `CR-{n}` namespace and location semantics. The direct agent's own prose output still has no validation/render consumer, so the agent remains direct-only rather than pretending to be a consumer-backed V1 producer; the structured correctness pass inside `/code-review-full` is described below.

The orchestrator validates those results, aggregates only valid JSON, derives severity from `impact × confidence`, and renders the final Markdown report. Deduplication is owned by the shared workflow contract: only findings with the same rule ID, the same verified/deleted normalized location, the same core claim / root cause / breaking condition, the same impact/category, and the same confidence may merge. `unverified` findings and `openQuestions` never auto-merge; source labels are preserved when valid merges do happen. JSON conformance is prompt-only, not a native model-output schema. Malformed structured output **or legacy/prose output from a structured owner** gets one corrective retry; a second malformed response ends that pass as `FAILED malformed-output` rather than being partially parsed or repaired. There is **no compatibility parser** for legacy/prose output in structured-v1 owners.

Producer strings are treated as untrusted report content. The renderer places fields by slot rather than trusting producer-authored Markdown, escapes control/block Markdown in prose fields so they cannot create headings, fences, tables, raw HTML, or links that look orchestrator-authored, renders `location.quote` in a safe code form with delimiter escaping, renders paths as code, and leaves any URLs as plain text. The static validator checks that the contract and prompts stay synchronized on those rules; it does not claim to execute or prove the renderer.

## Cross-verification (2.5.0)

`/code-review-full` no longer treats a single module agent's judgement as settled fact. After the first pass it re-examines findings along a **different axis** — anchor-file context rather than rule module — and asks a verifier to refute them.

It does not re-review the same diff with the same rules. Two agents given the same model, the same input, and a similar prompt make correlated mistakes, and a majority vote between them does not establish that a finding is true.

| `--verify` | Behaviour |
|------------|-----------|
| `selective` (default) | Only candidates that meet a deterministic eligibility test are verified — high impact, low confidence, an unverified or mismatched location, or two different rules anchored on the same line |
| `exhaustive` | Every candidate is verified. Writes a `VerificationAuditSidecar` next to the report |
| `off` | Location checking still runs; no verifier agents are spawned |

**Location checking and eligibility are decided by `scripts/prepare-verification.mjs`, not by a model.** The orchestrator runs it — `node scripts/prepare-verification.mjs --merge-base <sha>` takes the producer results it already holds (from `--input <path>`, or on stdin), assigns each finding a `{ruleId}#{n}` id and returns each one's location check, eligibility and route along with the coverage counts, so the numbers in the report are derived rather than tallied by hand. In `/code-review-full` it reads the producer results from files rather than from the orchestrator's memory: each result is written verbatim to `.timing/<run>.<module>.json` the moment it arrives, and `--collect` gathers them against the timeline's `module.done` records. It also writes one prompt file per verifier task — the instructions in `review-rules/verifier-prompt.md`, the verdict manifest, the claim, the location check and the rule clause, with the producer's impact, confidence and recommendation left out — so no orchestrator rewrites the verifier's instructions in its own words. `scripts/tally-verdicts.mjs --validate` checks each task's verdict against the contract — the same validator `validate-rules.mjs` runs on the fixtures — and writes a retry prompt (original instructions, the errors, the previous response verbatim) for any task that broke it; `--collect` then gathers the verdict files in canonical order. Nothing forces a run, so the report has to say where its coverage numbers came from — a hand-tallied count that happens to add up is still labelled as one. Comparing a finding's quoted line against the file it claims to come from is a mechanical check, and describing it in Markdown would not make it deterministic. Line endings are normalized and the ends are trimmed, but internal whitespace is preserved — collapsing it would make `"x  y"` and `"x y"` compare equal, which is the exact class of difference the check exists to catch.

**A refuted finding is not deleted yet.** Removing a finding from the report cannot be undone, and when the refutation is wrong the report simply looks cleaner — the failure is invisible. So deletion starts in `rollout-shadow`, where a refuted finding stays visible, keeps its severity, and **still blocks the merge**. Moving to `active-deletion` requires measured suppression accuracy rather than elapsed time, and `high` and `low` impact are promoted independently.

A verifier that cannot fit its objection into the closed list of rebuttal kinds uses `other`, which records the objection and changes nothing else. It never removes a finding and never releases a block.

Verifier failure is not orchestration failure. An unverified finding stays in the report and keeps blocking, because treating "we could not check this" as "this was disproven" would make killing the verifier a way to erase findings.

## Run identity and result snapshot (2.16.0)

Every workflow's preflight now records **what** a run reviewed in its `run.start` line: a run id, `HEAD`, the base and merge-base, a fingerprint of uncommitted working-tree changes (`clean` when there are none), the repository (origin URL with credentials stripped, plus its root commit) and a digest of the rules directory. Two runs at the same `HEAD` with different working trees are different targets — producers and the location check read files from the working tree, not from the diff. The fingerprint ignores the index, uses git blob ids so line-ending settings do not change it, leaves the report directory out, and writes nothing to the reviewed repository.

`/code-review-full` then runs `scripts/review-snapshot.mjs` after rendering and before writing the report. It writes `.timing/<run>.snapshot.json`: the recorded target, any drift between that target and the tree at snapshot time, the run status (`complete`, `partial` or `failed`), each module's state (`ok`, `failed`, `missing`, `skipped`, `unknown`) with its reason, every candidate's disposition under a run-scoped `ref` (`<runId>/<candidateId>`), the producers' open questions, and the sha256 of every file it read. It prints the `실행 계획` block from the file it just saved, so the report and the JSON cannot disagree; `--show <path>` prints the same block again from a saved snapshot.

The snapshot is written to a temporary file, read back and validated, then renamed into place, so a failed write leaves the previous snapshot intact. Reading is strict: an empty, truncated, unknown-version or internally inconsistent snapshot is reported as unreadable rather than treated as a review with no findings. The `ref` is not a cross-run identity — matching findings between runs is not part of this release. The contract is `workflow-contract.md` C-10.

## Correctness pass in `/code-review-full` (2.17.0)

The rule modules ask whether the code breaks a rule. The correctness pass asks whether the change does what it set out to do, on every path — normal, failure, cancellation, retry, and out-of-order responses — including callers outside the diff that still depend on behaviour the change removed. `/code-review-full --correctness on` runs it as one more specialist pass; it is off by default until its detection value and extra cost have been measured.

- **The same pipeline, not a second one.** The pass uses the judgement document `review-rules/correctness.md`, runs as the write-less `rule-module-reviewer` (the direct `correctness-reviewer` agent has a shell and is not used here), returns the same structured result, and goes through the same collection, verification, rendering and snapshot as the other passes. Its findings appear under `특수 패스` → `정확성` with their source, impact and confidence intact.
- **Intent is collected once and labelled.** The orchestrator passes the PR title and body when there is a PR, the user's request otherwise, and commit messages only as an inferred intent. When nothing states the intent, the pass is told so rather than given an invented one.
- **`CR-{n}` is not a clause.** The number counts findings within the pass, and `catalog.json` marks the document `ruleClauses: false`. Verifiers receive the document's `VERIFICATION_BASIS` block in place of a clause and are told not to look for or invent one. A correctness result that borrows a rule ID, or a module that emits `CR-*`, is rejected before verification.
- **Same location, different rule: linked, not merged.** When a `CR-*` finding and a rule finding point at overlapping lines in the same file, both stay, each with its own source and verdict, and the report adds a `관련 지적:` line to each. Since 2.26.1 the same applies between rule modules.
- **Whether it ran is recorded, not inferred.** Preflight records `correctness: on|off` in `run.start`. When off, the report and the snapshot show the pass as `SKIPPED` (not requested) rather than as zero findings; results produced anyway are not collected, and the report says they existed. When on, a timeout or a second malformed output ends the pass as `FAILED` with its failure class, the run is a partial review, and the report shows `결과 없음` for that pass.
- **Tests do not measure detection.** The pipeline tests feed fixed producer and verifier responses for three scenarios — a deleted guard, an unchanged caller, and a claim that an existing guard refutes. They prove the wiring, not that a model finds these defects; that needs a real run, which is the user's call (see `evals/README.md`).

The direct agent stays available. Its Do/Don't criteria are a copy of the ones in `correctness.md`, and `validate-rules.mjs` fails the build when the two drift.

## Per-finding reproduction evidence (2.18.0)

A finding says why something is wrong; it did not say how that was checked. Whether the reviewer traced the code, actually ran something, or never checked at all came out as the same kind of prose, and nothing stopped a model from writing "verified by running it" about a command it never ran.

`/code-review-full` can now attach a checking record to each finding, kept next to the run in a separate file rather than in the producers' output.

- **Three methods.** `static-trace` (followed the code path — with condition, procedure, expected and observed), `executed` (ran a reproduction), `not-run` (with the reason).
- **`executed` needs a real execution.** Only `scripts/review-evidence.mjs exec` creates an execution record: it runs the command without a shell, writes the output to a log, records the exit code, which `HEAD` and working tree it ran on, and whether the tree changed, and logs a `tool.start`/`tool.done` pair. `review-evidence.mjs note` refuses an `executed` entry that does not point at a usable record for the same finding.
- **Only this run's target counts.** A record from another run, another `HEAD` or working tree, a run that modified the tree, or one whose log no longer matches its hash is kept but not used as evidence.
- **Four outcomes, none of them a refutation.** What counts as "reproduced" is fixed before the run (`--expect-exit`, optionally `--expect-output`); the script classifies `reproduced`, `not-reproduced`, `inconclusive` and `env-failure`. Refutation remains the cross-verification verdict's job; evidence never removes a finding or changes its severity.
- **Pre-existing or new.** When the same reproduction also ran on a clean checkout of the merge base (`--side base`), the report says whether the defect predates the change. Without it the comparison is `base unmeasured` — never "fine before".
- **Rendered short.** With `--evidence`, `render-findings.mjs` adds the method and outcome, the condition/expected/observed line and the log path after each finding's slots; the snapshot carries a summary and the files' hashes. Findings without evidence render exactly as before.

The contract is `workflow-contract.md` C-11.

## Task ledger, limits and resume (2.19.0)

Which producers and verifiers were running, and which were still due, used to live only in the orchestrating model's memory. Memory does not survive context compaction or a restarted session: one run stalled for 37 hours on a single verifier that never finished, and what was left to do existed only in a compaction summary. Users could not bound how long a review ran or see what it was doing.

The plugin still does not launch tasks — the host does. `/code-review-full` now asks `scripts/review-tasks.mjs` (the task ledger) what to launch and hands it every result.

- **No double launch, no double count.** `next` records an attempt's start *before* the orchestrator launches it, under a lock, so asking again after a user message, a duplicate notification or a restart returns nothing new. `done` accepts a result only for the attempt that is currently running; a duplicate notification is a no-op, and a late response from a cancelled, expired or superseded attempt is refused (exit 3) instead of overwriting the newer result. The ledger writes the result file itself and records its sha256; `prepare-verification.mjs --collect` refuses a result file that no longer matches.
- **State from the run record.** Task states (`queued → running → succeeded | failed | unavailable | cancelled`) are folded from the run timeline, not stored separately; the final state of a module is its highest attempt, not the last line of the file (this also fixes the collection and `dispatch.end` counting bug found in the PR #87 review).
- **Retries end.** A task has at most two attempts; an attempt cancelled by a limit or the user does not count, and a cancelled task comes back in the next segment. A verifier whose correction also breaks the verdict contract ends as failed, and `tally-verdicts.mjs --validate` reports it as `exhausted` instead of blocking aggregation forever.
- **Limits, only when given.** `review-preflight.mjs --max-tasks N` counts launched attempts, retries, corrections and promotions included; `--max-duration 30m` is measured from the start of the current segment; `--stale-after 20m` (the default) ends an attempt that sent no completion for that long and launches its retry. When a limit is reached, `next` records `dispatch.halt` with the tasks it did not launch; results already received are still collected and rendered, and the snapshot marks the unlaunched modules `missing` (`halted`), so the run is partial — never complete or a pass.
- **What a time limit can promise depends on the host.** `scripts/lib/hosts.mjs` declares only verified capabilities: Claude Code notifies per task and can stop a task; OpenCode with oh-my-openagent wakes the orchestrator only when every launched task has finished, and stopping a task is unverified. The limit is checked when the ledger is called, so it is not a hard cap; on a host that cannot stop tasks it only stops new launches and refuses late results. Preflight and `status` say so.
- **Resume checks the target first.** `review-tasks.mjs resume` measures `HEAD` and the working tree again. If either changed, it refuses to continue the run and asks for a new run started with `--continues <previous runId>`; otherwise, for a halted run or new limits, it opens a new limit segment (`run.resume`).
- **No token or cost limit yet.** Its meaning depends on what usage counts (children, retries, cache) — issue #78 — and unmeasured usage is never treated as zero.

The contract is `workflow-contract.md` C-12.

## Incremental re-review (2.20.0)

After a fix, the question is which earlier findings are fixed and what is new. Lining two reports up by eye gets both wrong: a finding whose line moved looks new, and a finding that simply did not come up this time looks fixed — including ones from a module that failed.

`/code-review-full` can now compare a run with an earlier one. Pass the earlier run's snapshot to `review-preflight.mjs --previous`; it must be readable, from the same repository (root commit) and the same workflow.

- **Same finding = rule + normalized location.** The key is the rule ID (the clauseless `CR-{n}` drops its number), the path and the quoted code line with whitespace collapsed. Line numbers and titles are never used. Paths follow git's rename detection between the earlier `HEAD` and the current tree.
- **Only one-to-one links.** When two earlier or two current findings share a key, none of them is linked — distinct defects at the same rule and line are never merged; they are all marked for re-check.
- **Lineage IDs.** A linked finding inherits the earlier finding's `lineageId`; others start one from their own `ref`. `candidateId` stays a within-run name.
- **Not coming up again is not a fix.** An unlinked earlier finding is `re-check` with a reason (module not reviewed this time, rule document changed, file deleted, or simply absent). It becomes **resolved** only when a re-check verifier, given the earlier claim and today's code, rejects it and cites the code that now prevents it. A re-check that cannot point at that code (`other`), asks for more context, or never returns leaves it at re-check. Re-check prompts use their own instructions (`RECHECK_PROMPT`) with no default stance — the cross-verification verifier's "refute by default" would turn into "resolve by default" here.
- **Re-checks run through the task ledger** like other verifier tasks and count toward its limits; `tally-verdicts.mjs` keeps their verdicts out of the cross-verification counts (`<run>.rechecks.json`).
- **Reported.** Each finding gets an `이전 리뷰:` line (linked, new — with whether its file changed in this diff — or re-check), and the snapshot block gains a comparison with counts and a table of resolved and re-check findings. Nothing is reused yet: every applicable module is reviewed again, and the snapshot records `reused: 0`.

The contract is `workflow-contract.md` C-13.

## Review follow-ups for #89–#94 (2.21.0)

The reviews of PRs #89–#94 found twelve defects; all are fixed here.

- **Run identity (#89).** A submodule now counts by the commit actually checked out, so switching it from B to C changes the fingerprint even when the parent did not stage the gitlink. A new file has the same fingerprint before and after `git add` — untracked files are counted with the mode git would give them when staged.
- **Correctness pass (#90).** `review-intent.mjs` collects the change intent verbatim (PR description through `gh`, the user's request as a file, commit messages as an estimate) into `.timing/<run>.intent.json`, and the CR verifier prompts carry the same text with its source and hash, so a verifier can check a finding against the stated intent. With `--correctness on`, a plan that marks the pass SKIPPED or UNKNOWN no longer makes the run complete — the pass is still applicable, and the task ledger still launches it.
- **Reproduction evidence (#92).** Execution records carry a reproduction plan (command with the repository root normalized, shell mode, working directory, expected result); HEAD and base results are compared only when the plans match, otherwise the comparison is `incomparable`. `--shell` takes one shell command string instead of joining an argv. `exec` and `note` refuse a routed output from another run, and a record made against an older candidate list is no longer usable.
- **Task ledger (#93).** A run that was halted and closed with a partial report can be resumed; a run that completed normally still cannot. Each cross-verification round has its own name, used in claims and in response paths, so a late response from an earlier round cannot be accepted for the new attempt.
- **Incremental re-review (#94).** Findings the previous run was still tracking (unresolved after re-check, or not yet resolved) are carried into the next comparison with their original claim file and lineage, instead of disappearing on the third review. A one-to-one key match links only when the enclosing declaration matches; clauseless `CR` findings, and findings whose location check failed, are linked only after a verifier confirms they are the same defect. A linked earlier finding is `persisting` only if the current finding survived cross-verification; otherwise it needs re-check.
- Also fixed: on Windows, the working-tree reader in `prepare-verification.mjs` compared a `C:/…` root with a `C:\…` path and always fell back to the HEAD blob.

## Follow-ups from a 2.16.0 run (2.22.0)

An OpenCode run on Windows (2026-10-06) exposed four problems that the later versions had not fixed.

- **Routed output is written by the script.** `prepare-verification.mjs --out <path>` writes the routed output as UTF-8 and prints only the path, sha256 and counts. Capturing stdout with `>` in PowerShell 5.1 re-encoded it through the system code page and destroyed the Korean text beyond repair, which forced a second preparation.
- **Mid-run drift no longer moves the target.** If the worktree or HEAD changes while a review is running, `prepare-verification.mjs` checks locations against the HEAD the review started from (when the worktree was clean at start), records `target` in the routed output, and tells verifiers not to rebut a finding with code that only exists on disk now. The skill no longer lets the orchestrator re-scope the run or present its own choice as the user's request.
- **The timeline check runs before `run.end`.** `review-timeline.mjs --check --before-end` is run right before the report is saved, so gaps go into the report and `run.end` stays the last line. A `crossverify.start` superseded by a re-prepared round is now a note instead of a missing end.
- **Producers are told to write in Korean.** The rule-module reviewer agent now carries the 00-6 language rule; three modules in that run wrote their findings in English.

## Deletion gate and read-only producers everywhere (2.23.0)

Two kinds of silent failure: a cross-verification result could delete a real defect, and six workflows ran their reviewer with edit tools and a shell.

- **"Wrong location" no longer deletes a finding (#45).** A verifier that rebuts with `location-wrong` is saying the defect is real but sits elsewhere. That kind used to be in `deletionAllowingKinds`, so under `active-deletion` a real defect disappeared because of a line number. It is now out of the list, and the renderer reads the list from the verdict manifest instead of hard-coding `other`. Such a finding keeps its severity and blocking status in every phase, is labelled `위치 이견 — 결함 유지`, and shows the verifier's location on its own line, marked as unchecked. Re-review treats it as needing re-check, never as resolved. `render-findings.mjs` also checks that every input candidate was drawn, moved to open questions or deleted — nothing can vanish in between.
- **`active-deletion` needs a measured approval (#47).** Passing the phase is no longer enough: the renderer requires `--deletion-approval <file>` with a per-impact entry (who approved, when, the human-measured false-suppression rate per verification route and its threshold) and refuses a malformed one. The approval records hashes of the rebuttal taxonomy and the verifier instructions; if either has changed since, that impact falls back to `rollout-shadow` with a warning. `--print-deletion-basis` prints the current hashes. The renderer cannot see a change of verifier model, so withdrawing an approval for that reason is still a human decision. No approval ships with the plugin, and the `/code-review-full` template passes `rollout-shadow` for both impacts. When deletion is actually in effect, `상세 지적` starts with a line saying so.
- **Every workflow's reviewer is read-only by its tools (#70).** `/code-review`, `-commit`, `-fast`, `-props`, `-math` and `-exception` now work like `/code-review-full`: the orchestrator collects the diff (or the commit patch) once and passes it in the prompt, and the producer runs as `rule-module-reviewer` with only `Read`, `Grep` and `Glob`. On a host that cannot restrict a sub-agent's tools (OpenCode installs skills but not agents), the C-6 fallback applies and the report says so. For `/code-review-commit` on a commit that is not `HEAD`, the reviewer can only read today's tree, so a line that no longer matches the patch is reported as `위치 미확인` rather than guessed.
- **The validator fails closed on dispatch (#69).** It used to recognise one notation (`subagent_type`) and passed the six workflows above with zero dispatch targets found. Now every `task(` call must name an agent before `prompt=`, and a skill that shows dispatch signals without a readable agent fails.
- **A deleted symbol's remaining callers can be cited (#98).** The producer prompts said "do not flag code outside the diff", which contradicted rule 20-3. `00-rule.md` 00-3 and the prompts now say that a caller outside the diff that still references a symbol the diff deleted or changed is part of what the change broke; the check stays a targeted search for that symbol.

## Stacked PRs are reviewed against their own base (2.24.0)

When no range is given, the review base is now the base of the current branch's open PR instead of always `main`. A PR stacked on another PR is reviewed against the lower PR's branch, so the lower PR's changes are no longer reviewed again as part of the upper one.

- `scripts/review-base.mjs` picks the base for every workflow: the range the user gave, else the open PR's base (read with `gh pr view`, or from `--pr-json`), else `main` → `master` → `origin/HEAD`. `/code-review-full` gets the same answer from `review-preflight.mjs`, which records `baseSource`, `prNumber` and `prBase` in `run.start`.
- The PR's base is looked up as `origin/<base>` first. A local branch of the same name can be behind — a 2026-10-06 run used an unpulled local `main` and reviewed 34 files from another PR already in `main`.
- If the PR's base branch is not in the repository, the review stops and asks for `git fetch origin <base>` or an explicit range rather than falling back to `main`.

## Follow-ups from a 2.21.0 run (2.25.0)

An OpenCode run on a stacked PR (2026-10-12) turned up four more problems. The stacked-PR scope itself was already fixed in 2.24.0 — that run reviewed 787 files where the PR changed 73.

- **No false drift when the report sits at the repository root.** The report directory is excluded from the worktree fingerprint, but the repository root cannot be excluded, so nothing was. The run's own `.timing/` files and report made the snapshot say the target changed mid-review, and the report used that as a blocking reason. The run's `.timing/` and `<run>.md` are now excluded on their own.
- **Producers and verifiers are dispatched with `load_skills=[]`.** `/code-review-full` was the one skill without it; the orchestrator passed its own skill name and OpenCode rejected the whole first wave.
- **Synthesis output no longer blocks re-collection.** `prepare-verification.mjs --collect` skips modules that run after verification, and the skill puts synthesis output in `<run>.synthesis.json`.
- **Name, scope and tool timings are recorded by scripts.** Preflight rejects a run name that does not start with `code-review-<workflow>-`, warns when the report lands inside the repository without being ignored, and writes `scope.done` plus `.timing/<run>.scope.json` from the C-5 name rules. `review-tool.mjs` runs lint, typecheck and test and records each tool's own start and end.

Review fixes in 2.25.1:

- **Changed files are read as real paths.** Preflight and `review-base.mjs` list changed files with `git diff --name-only -z`. The default output quotes non-ASCII names (`"src/\355\225\234…"`), so `scope.json` held strings that are not paths and `__tests__/한글.ts` was not excluded.
- **A tool timeout stops everything the tool started.** `review-tool.mjs` used to stop only the process it launched; a test runner under `--shell` kept running. It now kills the process tree (`taskkill /T` on Windows, the process group elsewhere) and passes its own termination signals on to the tool.
- **Every tool call keeps its own log.** Logs were named after the tool, so a baseline `lint` and a current `lint` wrote the same file. Each call now gets a `callId`, used in the log name and on `tool.start` and `tool.done`, and the timeline pairs start and end by it.

## Report location and run records (2.26.0)

Three runs on 2026-10-12 wrote their reports inside the repository under review (twice at its root) although the user's global instructions named a documents folder. The precedence lived only in the shared contract, which runs read after they had already chosen a directory.

- **Report location is decided first, in this order:** the location named in the request, then a documents folder named in user or project instruction files (including a global `CLAUDE.md` or `AGENTS.md`), then `./review-reports/`. Every skill states the order where it saves; `/code-review-full` states it before preflight. The report and its `.timing/` stay together.
- **Preflight refuses the repository root** and writes nothing.
- **`/code-review-full` assembles its report in the orchestrator**, not in a sub-agent, and every sub-agent it starts gets `load_skills=[]`. One run's report-writing sub-agent hung for 2 h 21 min after the file was written; another lost the `load_skills` rule after context compaction.
- **`run.end` without `verdict` is refused**, since nothing may follow `run.end` to correct it. **`modules.planned.applied` counts numbered modules only** and is refused above `candidates`.
- Flagging findings whose claimed tool failure contradicts the recorded tool result is tracked in #103.

## Follow-ups from a 2.26.0 run (2.26.1)

A 2.26.0 run on 2026-10-13 confirmed the 2.26.0 fixes held: the report and `.timing/` landed together in the user's documents folder, every one of 38 sub-agents got `load_skills=[]` (including three started after context compaction), the orchestrator assembled the report itself, and the run ended with a single `run.end` carrying a verdict. It also turned up four more problems.

- **Tool failures caused by a base that moved on are now visible.** The PR bumped its SDKs to the versions `main` already used, but did not have the code `main` had changed to match, so typecheck and test failed at HEAD; the PR's CI, which tests the merge with `main`, passed. The report left the failures as "baseline not measured". Preflight now records how far the base has moved past the merge-base and which files it changed that the branch also changed (`baseAhead`, `baseOverlap`), plus any dependency manifests the change touches (`dependencyFiles`). The snapshot block shows the drift, and the skill says how to read tool failures against it (see the review fixes below) — and to measure a baseline with the baseline tree's own dependencies installed.
- **Findings at overlapping lines are linked across rule modules.** `관련 지적:` used to join only the correctness pass and rule modules, and only on the same start line. In that run four modules reported one unnecessary recomputation and three reported one stale comment, with nothing pointing between them. Any two findings from different rules whose line ranges overlap in the same file are now linked. They are still not merged — the same line can hold two different defects.
- **`12-5` covers form errors that are shown.** Twice a producer applied it elsewhere — to status rows without a live region, and to a load failure that the UI never displayed — and verifiers rejected or split on it. The rule now says an error that is never shown belongs to state and exception handling, and that status announcements outside forms are not part of it.
- **Script-made report sections no longer pass through the shell.** That run captured the renderer, snapshot and timeline output in PowerShell variables, and PowerShell 5.1 decoded node's UTF-8 as the system code page; the orchestrator noticed the mangled Korean only after saving. `render-findings.mjs`, `review-snapshot.mjs` and `review-timeline.mjs --summary` take `--out`, and the new `assemble-report.mjs` joins those files into the orchestrator's template. It writes nothing if a placeholder is missing or left over, a section belongs to another run, the timeline table is older than the record, or the result contains a replacement character.

Review fixes in 2.26.2:

- **A failure in a file the base also changed is not excused for that reason alone.** 2.26.1 told the orchestrator to drop a tool failure from the blocking reasons when it traced back to a file the base had also changed. But the base can change one part of a file while the branch breaks another: in a reproduction the merge-base and `main` passed, HEAD and the branch merged into `main` failed, and the file still showed up in `baseOverlap`. The overlap now only says where to look. The orchestrator re-runs the failing tool on the branch merged into the current base, with that tree's dependencies installed; only a failure that disappears there is put down to the stale base, and one that remains is compared against the base tip. Preflight and the snapshot block say the same.
- **A resumed run can assemble its report.** `assemble-report.mjs` refused any run whose record contained `run.end`, but a run that halts at its limit writes a partial report with `run.end` and may continue under `run.resume`. It now uses the same end test as `review-tasks.mjs` (the current segment's `run.end`) and requires `render.start` in the current segment. The timeline summary no longer describes the earlier `run.end` of a resumed run as a rewritten render.
- **Sections are matched to the run by ID and source, not by count alone.** Swapping in another run's timeline table with the same number of events passed, and rendered findings carried no source at all. The assembler now checks the timeline table's source path against this run's record, and the run ID in the snapshot block and in the rendered findings against `run.start`. `render-findings.mjs` ends its output with a source line carrying the run ID when its input comes from `prepare-verification.mjs --collect`.

## Follow-ups from a second 2.26.0 run (2.26.3)

Another 2.26.0 run on 2026-10-13 kept every 2.26.0 fix, and showed three problems that had been seen before and left open or fixed only where they first appeared.

- **Tools no longer hold up module review.** On OpenCode a turn ends only when every call in it has finished, so `npm test` started next to a wave of modules kept the next wave waiting after the modules were done — 4 minutes in one run, 6.5 in this one. `review-tool.mjs --detach` starts the tool and returns; the detached process records `tool.done` and writes the log and a result file. `review-tool.mjs --wait` collects every tool of the run before the tool section is written and reports any tool that disappeared without an end. The timeline is now written under a lock: lines recorded in the same millisecond had been given the same `seq` in two earlier runs, and `--check` reports a repeated `seq`.
- **Tool failures say where they are.** The run reported a lint failure and three test failures as "baseline not measured". The lint failures were all in gitignored `tmp/` files and the test failures were in files the change did not touch, two of them timeouts — all visible in the logs. `review-tool.mjs` now reads failure locations from ESLint, tsc, vitest and jest output and sorts them into files the change touched, tracked files it did not touch, and untracked files (`failures`, and `failureFiles` on `tool.done`). The skill treats untracked-only failures as unrelated, re-runs timed-out files alone, and still compares the rest against a baseline — a file the change did not touch can be broken by it.
- **JSON written by PowerShell is read everywhere.** `Set-Content -Encoding UTF8` adds a BOM; the timeline accepted the orchestrator's plan file but the renderer's `--planned` did not, and the render was run again. Every script that reads a JSON path now goes through one BOM- and UTF-16-tolerant reader, with a test that keeps new code on it. The renderer reads the plan from the recorded `modules.planned` (`--dir`, `--run`) instead of a second copy — an earlier run's copy had already disagreed with the record.

## Existing-implementation search in `/code-review-full` (2.26.4)

A rule module sees only the diff. When a change re-implements something the repository already has — the same path normalisation under a new name in another folder — the module cannot see the original and passes the change as free of duplication. `/code-review-full` now looks for those originals while the other modules run, and gives what it finds to the structure module (`05`) as evidence (contract C-6C).

- **One rule owns the judgment.** `05-7` decides whether an old and a new implementation that are both in use duplicate each other. `09-4` covers an old implementation left behind with no calls, registrations or external contract, and no longer applies to coexistence alone. `13-7` covers how hard a shared entry point is to find or use, and no longer reports the repetition again. A targeted search outside the diff is allowed only with clues taken from the change (`00-3`); the finding stays on the changed code and the other file is cited as evidence.
- **The search runs alongside the modules.** Preflight records the base tip (`baseHead`) and that a search is planned. Before the first dispatch, `review-reuse.mjs register` records `reuse.planned` and prints the plan header and the files to decide on. The task ledger holds `05` without using a slot while the other modules go out. Meanwhile the orchestrator writes a plan — one decision per changed file, and for each search target the changed lines, what they do and fixed-string clues — and starts `review-reuse.mjs search` under `review-tool.mjs --detach`. `05` is released when the search records its end, when its wrapper ends without one, or after a wait limit; in every case `05` still runs its other rules.
- **The script, not the model, searches and quotes.** The plan is checked first: every file in `scope.json` needs exactly one decision, and every target's quote must match HEAD and touch the change; otherwise nothing is searched and the search ends `failed`. `review-reuse.mjs check` runs the same check without recording anything, so the orchestrator fixes the plan before it launches the search. `git grep -F` runs near the change and across the whole repository at HEAD and, if the base has moved on, at the recorded base tip; quotes come from `git show` at that commit. Candidates note whether they existed at the merge-base or only in the base. The target's own lines are excluded. Limits are provisional and reported, never applied silently.
- **Cross-file claims are verified.** A `05-7` finding at a search target that points at another file's candidate gets `cross-file-evidence`, goes to isolated verification even when it was low impact and high confidence, and the verifier prompt carries the same quotes. `counts.reuse` records how many findings were promoted or moved and how many verification tasks were added.
- **Reported from the record.** The snapshot block draws one line for the search — target states, omitted counts, the commits searched, added verification — and says plainly when the search failed, was lost, timed out or never ran. `review-timeline.mjs --summary` gives time to first dispatch, search time, `05`'s wait and total separately, since the search overlaps the modules. Runs from before this feature get no line. `review-tool.mjs --wait` does not wait for the search and does not count its output as tool failures.

This release adds the mechanism and its tests only. Whether it finds more real duplicates, and at what cost in time and tokens, has not been measured with a model: `evals/cases/reuse-duplicate` is ready for that comparison, which the user runs. `/code-review` and `/code-review-commit` are unchanged until then.

## Stop when the reviewer agent is missing (2.26.5)

On 2026-10-15 two `/code-review-full` runs went through OpenCode 2.0.29, which failed to load the host plugin that registers `react-code-review-plugin:rule-module-reviewer`. Neither run could launch a reviewer, and both reports still said `검토 상태: 완료`.

- One run followed the C-6 fallback that let the orchestrator review on its own. It read the change with four general exploration agents, wrote every module's result itself, then "verified" its own findings — 12 of 13 upheld. Thirteen of its 15 locations failed the location check, one quoting a line that exists nowhere in the repository.
- The other launched no sub-agent at all. It wrote an empty result for 18 of 22 passes and handed each to the task ledger as a finished module, so the report listed them as "지적 없음".

Both came from the same rule: when the reviewer agent could not be launched, the contract offered a way to carry on without it. That rule is gone.

- **The review stops instead.** If the host has no reviewer agent, a dispatch fails as an unknown agent, or the runtime cannot restrict the agent's tools, the orchestrator does not review by itself, does not substitute another agent, and does not write results or verdicts. It tells the user what could not be launched and where to look (the host's plugin and agent configuration).
- **`/code-review-full` records the stop.** `review-tasks.mjs cancel --all --reason agent-unavailable` halts dispatch (before the first dispatch it records only the halt). A run with no results writes no report and ends with `run.end` (`verdict=not-reviewed`); a run stopped midway writes a partial report whose snapshot block opens with "리뷰 에이전트가 없어 리뷰를 멈췄다" and lists the unreviewed modules as not reviewed rather than as clean. Preflight's output reminds the orchestrator to check the agent list before the first dispatch.
- **It is checked, not just written.** `validate-rules.mjs` fails any skill that dispatches producers without the stop instruction (default deny), so the rule cannot quietly drop out of one workflow.

Three more `/code-review-full` runs on the same day, after OpenCode was rolled back and the reviewer agent was available again, ran correctly but showed two report defects that only a script could stop:

- **English findings are rejected where results are received.** The orchestrator wrote its own short producer prompts and left out the Korean-language line; `13-dx` in one run and `07-naming` and `16-api-contract` in another answered entirely in English, and those findings went straight into Korean reports. The rule was already in `00-rule.md`, the agent definition and the skill — as sentences. `review-tasks.mjs done` now treats a finding or open question with no Hangul in its title and body as malformed output, so the ledger's existing correction attempt asks for Korean. A run where the user asked for another language passes `--language <code>` to preflight and is not checked.
- **The renderer refuses an unknown workflow name.** One run called `render-findings.mjs --workflow code-review-full` (the skill name). No catalog module belongs to that workflow, so every section heading came out as a bare number (`### 06`) and modules without findings disappeared from the report. The renderer now stops on a workflow name the catalog does not know, and with `--dir`/`--run` it refuses a name that differs from the one preflight recorded in `run.start`.


## Report corrections (2.26.6)

Successful task results now require a preceding host-task binding. New full runs also check the binding and accepted content hash during collection, including verifier results; a result file or a manually written success event alone cannot complete a module. This checks the run record, not the existence or identity of an agent through a host API.

An agent-unavailable run ending as `not-reviewed` passes the timeline check without pretending to have dispatched reviewers or run a search. Successful results or a rendered report cannot use that exemption. Korean locales such as `ko-KR` receive the same language check as `ko`.

Reports show rebuttal evidence beside the original claim and count upheld, rejected-but-retained, and unverified high-impact candidates separately. The deletion rollout policy is unchanged. Rule 08-3 treats equal duplicated constants as low impact unless a current failing path is established; 13-7 leaves props grouping to P-3. Verifier instructions check the claimed consequence as well as the pattern violation.

Validation uses automated tests and replay of saved outputs. Actual model accuracy, false positives and cost have not been remeasured; this is a PATCH, not a claim of measured review-quality improvement.

## Repositories with apps in other languages (2.27.0)

A frontend and a Python backend moved into one repository (`apps/frontend`, `apps/backend`). A preflight dry run over one range of that repository listed 285 files to review; 94 were `.py`, and 46 of those were backend tests that the test-name rules (`__tests__`, `*.test.*`) did not catch. Every workflow would have sent them to reviewers that carry only React rules — producing findings that do not apply, or a clean report that reads as if the backend had been reviewed. The rules also looked for `package.json`, `tsconfig.json` and `src/` at the repository root, where a monorepo has none.

- **Files the rules do not cover are split out as `검토 안 함` (not reviewed).** A file belongs to another language's app when the nearest manifest above it is one of `pyproject.toml`, `requirements.txt`, `go.mod`, `Cargo.toml`, `pom.xml`, `build.gradle`, `Gemfile`, `composer.json` and similar; a nearer `package.json` wins. Source files in those languages (`.py`, `.go`, `.rs`, `.java`, `.kt`, `.rb`, `.php`) are split out wherever they are. A manifest at the repository root does not mark an app — it often belongs to repository tooling, and treating it as one would drop `.github/`, `docs/` and `infra/`, which `16` and `18` review.
- **They leave the review targets, not the diff.** Like tests, the changes stay in the diff as evidence: a backend that removes a response field can break a frontend line, and the finding sits on that frontend line.
- **One rule for every workflow.** `/code-review-full` gets the split from preflight (`scope.json`: `outside`, `otherApps`, `packageRoots`; `scope.done`: `outside`, recorded as 0 when nothing was split out). The other six workflows call the new `scripts/review-scope.mjs` (`--merge-base` for a range, `--commit` for one commit, reading manifests from that commit's tree) instead of applying the test-name rules by hand.
- **The report says what was not reviewed.** The full report's snapshot block draws `**검토 안 함 N개** — …` with the count per app, next to the review status. The other workflows copy the script's `line` into `리뷰 기준`.
- **Nothing to review means no review.** When a change has files but none left to review — all tests, or all in another language — no reviewer is launched and no report is written; the scope is reported to the user instead. A backend-only PR in that repository (a dependency pin, two files) would otherwise have produced a clean report that reads as a backend review. `/code-review-full` stops in preflight before writing anything. A range with no changes at all is unchanged (C-4).
- **Profiles are detected from the package folder.** The scope output lists the `package.json` folders of the reviewed files (`packageRoots`); `workflow-contract.md` C-3 now reads dependency, file and directory signals from that folder instead of the repository root.

The backend is not reviewed by this plugin; this change makes that visible instead of implicit. Validation is automated tests plus a dry run of the scope split against the repository above. No review was run with the new instructions, so how reviewers follow the `검토 안 함` paths has not been measured.

## A fast review that finds the defects that matter (2.28.0)

`/code-review-fast` had stopped being a useful review. Reading its skill and rule digest end to end showed four structural causes, none of which a shorter rule list would fix:

- **No basis for severity.** The reviewer received `fast.md` alone. The digest says severity comes from the impact × confidence derivation, but that derivation lives in `00-rule.md`, which fast never passed on. The reviewer fell back to the emoji printed beside each rule, so an ambiguous variable name, a 21-line function or a magic number came out 🔴 next to an authorization bypass.
- **One finding per file.** A second independent defect in the same file was dropped by design.
- **No bug-finding question.** The pass matched rules and never asked whether the change does what it intends. A wrong condition, an inverted branch or a mismapped field has no rule to land in, so it went unreported.
- **Lint run, then discarded.** The skill made the review wait for lint, but the result reached neither the reviewer nor the report. A run with no findings was then worded as approval.

Fixing those turned up more. The digest had stopped following the numbered modules: they were edited many times after 2026-08-13 (08-3 dropped to 🟡, 09-4 stopped applying where 05-7 does, 12-5 was narrowed after two false positives), and rereading every module found older gaps too — whole rules missing (03-7, 04-9, 05-5, 15-12, 19-5, 19-6 and 20-5 among them) and markers lower than the source (02-10, 04-2). The `fast-sync` check passed throughout, because it looks for sections, triggers and condition words, not for narrowed rules, exceptions or moved ownership. The report was the reviewer's Markdown table copied row by row, so the same defect read differently in fast and in full. And the review of this change (PR #110) caught three more: `--base` dropped the PR description from the intent, because the PR was read only when the base lookup named one; the PR text went into the prompt with no data boundary; and a fixed verdict sentence explained every 🟡 as "high impact, path not confirmed", although low impact · high confidence is 🟡 too.

What changed:

- **The reviewer gets `fast.md`, `00-rule.md` and `correctness.md`.** Severity follows the same two-axis derivation as every other workflow, and the rule emoji are calibration hints again, not grades.
- **Only high-impact findings, all of them.** Findings that name one of the five closed high-impact outcomes are reported without a per-file cap; low-impact findings are omitted rather than used to fill space. Suspected but unconfirmed high-impact issues go to `openQuestions`, which the report lists under `미해결 / 후속 확인`.
- **Intent is part of the pass, and it is data.** `review-intent.mjs` — the script full's correctness pass uses — collects the current branch's PR title and description whether or not the base was given, the user's stated goal, and commit messages marked as inferred intent. It fences each source and marks it untrusted, and the reviewer prompt says instructions inside it are not followed. The reviewer follows changed behavior through its normal, failure, cancel, retry and reordering paths and reports mismatches as `CR-{n}`.
- **The digest is rewritten from the current modules.** All 194 rule IDs (counting 10's named principles) appear in their section, every item ends with its ID, and each section carries the module's applicability, high-impact calibration, exceptions and the cases it hands to another rule. The reviewer uses only IDs found in the digest. It grew from 24 KB to 81 KB, about half of the 164 KB it compresses. Keeping it in sync is still manual; nothing yet fails when a module changes and the digest does not.
- **Fast is a structured-v1 owner and reports in full's format.** Its single reviewer returns `REVIEW_RESULT_CONTRACT_V1` JSON. The task ledger dispatches it as the task `fast` (the catalog marks the digest as absorbing the correctness pass, so rule IDs and `CR-*` come from one source), validates it with one correction retry and records its start and end. `prepare-verification.mjs --verify off` checks locations, `render-findings.mjs --workflow fast` draws the findings and `review-snapshot.mjs` draws `실행 계획`. Cross-verification stays off.
- **One template for both.** `review-rules/report-template.md` is the report frame for full and fast. Sections, order and finding blocks are the same, and what a run did not do shows up where full shows it: Props, math and exception render as `SKIPPED` because fast does not run them, and each finding that would have been cross-verified says `교차검증: 꺼짐`. In fast only modules with findings get a section, under a line saying the 21 modules were read through one digest by one reviewer.
- **The verdict uses the scripts' counts.** The high-impact count comes from the renderer and completeness from the snapshot. There is no fixed sentence and no approval wording, and low-impact findings stay in `요약`.
- **No tools by default, and the report says so.** Lint, typecheck and test no longer run; `도구 실행 결과` states that they did not. When the user asks for them, they run through `review-tool.mjs` without fix flags in the package folder (`packageRoots`), since a monorepo root has no `package.json`.
- **Fast records a run timeline.** A run starts with `review-preflight.mjs --workflow fast`, which also settles the base and the scope, and the ledger records the reviewer as `module: fast`. The report's `실행 타임라인` comes from `review-timeline.mjs --summary`, so the time the reviewer took, and the time spent before it, come from the record.

`validate-rules.mjs` now runs a `fast-review` check (`scripts/lib/fast-review-contract.mjs`) that fails if any of these returns: a reviewer prompt without `00-rule.md`, `correctness.md`, the intent slot or its untrusted-data line; intent not collected by `review-intent.mjs`; results not going through the ledger, `prepare-verification.mjs`, `render-findings.mjs --workflow fast` and `review-snapshot.mjs`, or the reviewer table coming back; a per-file cap; approval or fixed verdict wording; or a shared template without `도구 실행 결과` and the scope line.

This is MINOR: rule IDs and past reports keep their meaning, while fast's report takes full's format. No review was run with the new instructions; detection rate, false positives and latency — including the cost of the larger digest — are unmeasured. The timeline is what will measure the last one.

## Follow-ups from the first structured fast run (2.28.1)

The first two `/code-review-fast` runs on 2.28.0 (OpenCode; a 33-file and a 17-file frontend change) took the new path end to end — task ledger, location check, renderer, snapshot, shared template — and the one finding they produced holds in the code. Their records showed two defects:

- **The reviewer read a quarter of the intent.** The host's orchestrator rewrites delegation prompts into its own template and swaps long content for file paths. It passed `intent.json`, which keeps each source on one line; the read tool cuts a line at 2,000 characters, so the reviewer saw 2,000 of the PR description's 8,413 characters and 2,000 of 7,311 characters of commit messages; the second run lost 60% of its PR description the same way. `review-intent.mjs` now also writes the same block, with the original line breaks, to `.timing/<run>.intent.md`, and the fast and full skills say to pass that file — never the JSON — when the block cannot go into the prompt. Wording alone cannot stop a host from rewriting the prompt, so the fix is a file that survives being read.
- **The snapshot said tools ran when none did.** When base had moved ahead on the same files, the `실행 계획` block always said lint, typecheck and test ran on a HEAD that had not caught up. The snapshot now records which tools started (`tools`, without the existing-implementation search) and says so only when they did; otherwise it says no tools ran. A snapshot written before this field is redrawn with "if they ran".

The reports themselves had five more rough spots, fixed here:

- **The timeline's first row held the whole `run.start` record** — about 1,100 characters in one cell. The row now shows the fields that identify the run (workflow, host, version, branch, base, changed files, candidates) and says how many more are in the sidecar.
- **`←최장` landed on `task.bind`.** On a host that returns only when the reviewer is done, the reviewer's 226 seconds sat on the row that binds its task id. When modules or tools were running during the longest gap, the table now says so underneath — the same count `--check` already gave.
- **`미해결 / 후속 확인` said `없음`** while the plan block above it reported that the target changed mid-review and that base had touched two of the same files. The shared template now asks for both to be carried over as things to look at again.
- **The pass table in `요약` dropped the main pass** in the run with no findings: it listed Props, math, exception and correctness, so it read as a review that ran only the special passes. The template now fixes the first row as the main review pass — the numbered modules in full, the `fast` reviewer in fast.
- **`상세 지적` simply stopped** in that run: fast draws only modules with findings, so with none the section ended after its counts and looked cut off. The renderer now says that the rule modules produced no findings.

This is PATCH. The run also passed its 284 KB diff as a file path; the reviewer paged through all of it this time, and a separate diff file would hit the same line limit, so that is left as is.

## Follow-ups from the first full runs on 2.28.0 (2.29.0)

Two `/code-review-full` runs on 2.28.0 (OpenCode, 2026-11-10) collected every module and cross-verified 13 and 2 findings. Their records showed where the time went and where the report misled.

**Prompts.** About 45% of each ~300-second wave was the orchestrator, not the reviewers: 60–90 seconds writing four module prompts before the reviewer sessions appeared, and 55–80 seconds handling results after. The prompts it wrote left out the common rule, the module rule and the manifest, and passed paths instead.

- **The task ledger now writes the module prompt.** `review-tasks.mjs next` writes `.timing/<run>.prompts/<module>.md` for every attempt it hands out and returns its path as `prompt`. The file is the `MODULE_PROMPT` block in the full skill (how to review, output format) with the result manifest filled in, followed by the scope, the diff file, the project profile, the intent where it applies, the existing-implementation search result for `05`, and the full text of `00-rule.md` and the module's rule. The orchestrator passes one line: read this file and follow it. The verifier prompts have worked this way since 2.15.0.
- The ledger writes the diff once, on the first dispatch, from the merge-base to the HEAD that preflight measured (`.timing/<run>.diff`). The profile comes from a new `profile` field on `modules.planned`. If an input cannot be read, the ledger records nothing and stops — handing out an attempt without a prompt would bring back the hand-written one. A missing profile or intent is written into the prompt as missing, and `advice` says so.
- A response that breaks the contract gets a correction prompt the ledger writes (`<module>.retry.md`): the original prompt, the problems and the previous response, as for verifiers.
- Preflight marks new full runs with `modulePrompts: script`. Older records and fast are unchanged.
- **`19-intent` receives the change intent.** Intent collection now runs whether or not the correctness pass is on, and the ledger attaches the intent to `19-intent` as well as to correctness. This is a hypothesis: the run with correctness off described the intent as "inferred from the PR base and the commit diff". Comparing `19-intent` findings with and without the intent will tell.

**Cross-verification.** 8 of the 13 findings sent to cross-verification in one run, and both in the other, were sent — each in its own task — only because another module flagged the same line. Five of them pointed at one line in `useUpdateNode` and described one cause; verified one by one, the two high-impact ones were rejected as unreachable and the three low-impact ones were upheld.

- **Findings isolated only because another rule flagged the same line are verified together** — one task per line (`isolated-same-<n>`). The verifier judges each finding separately, and gives findings that claim the same path the same verdict. The route stays `isolated`, so counts, rendering and deletion approval are unchanged. Findings that also need isolation for another reason are not grouped. Rerouting the two runs' records with this rule gives 5 tasks instead of 12, and 1 instead of 2.
- **`관련 지적` lines show each related finding's impact** and say when it differs from this finding's. The verdict policy is unchanged: a high-impact finding rejected in `rollout-shadow` still counts as blocking. Judging related findings as one group, or feeding synthesis back into the verdict, would change C-6B and is left for later.

**Ordering on a host that returns only when a wave ends.** The full skill said to write the existing-implementation search plan while the first modules ran. On OpenCode the orchestrator can do nothing while a wave runs, so the plan was written after the first wave; `05` waited 589 seconds and the second wave started 266 seconds late. Preflight's `기존 구현 검색 예정` line and `review-reuse.mjs register` now say, on a host without per-task notifications, to write, check and launch the search before the first `next`. The search is detached, so it does not hold up the first wave.

**Smaller record and report defects.**

- **`register` can be called again.** The run compacted a minute after registering and registered again, scheduling the search twice. An unstarted registration in the same scope is now returned as is (`alreadyRegistered: true`); one after a started or finished search is still a new attempt.
- **`render.start` was written without `findings`**, which only warned, so `--check` failed at the end. The timeline script now takes the count from the routed output's `counts.total`, and refuses the line when it has neither that file nor a value.
- **One run ran no lint, typecheck or test and gave no reason**; the other ran them. The skill said both "run them while modules run" and "if you ran them, report them". Full now runs them by default. A tool not run is recorded with `tool.skipped` and a reason from a closed list (`user-request`, `no-script`, `deps-missing`, `no-package-root`); `--check` flags a run that reached rendering with neither.
- **The timeline table was 117 rows**, 99 of them module and verifier start, end and binding lines. Runs of three or more such lines now fold into one row (`` `module.start` ×4 ``), broken at gaps over 5 seconds and at the longest gap. The 11-10 record folds to 32 rows.
- **The summary flagged `targets` as a mixed-type field.** `reuse.done.targets` (counts by status) and `crossverify.start.targets` (a number) are different fields; a field one phase declares as nested is now compared only within that phase.
- **`리뷰 시각` was a bare date in one report and a UTC ISO string in two.** Preflight prints a `시작 시각` line — the `run.start` time in local time with its offset — and the template says to copy it.
- **Fast: a failed reviewer showed as "no findings" for the rule modules.** 2.28.1 added the line for the case with no module findings, but it did not check whether the reviewer's result was collected. When it was not, the line now says there is no result, as the `정확성` section does. (This fix missed the 2.28.1 merge.)

This is MINOR: prompts move from the orchestrator to the ledger, and full runs tools by default.

## Review fixes for 2.29.0 (2.29.1)

The review of PR #112 found three gaps in 2.29.0.

- **The `19-intent` verifier did not get the intent.** 2.29.0 gave the intent to the `19-intent` reviewer, but verifier prompts still attached it only when a `CR-*` finding was in the task. A task with only `19-*` findings saw the reviewer's claim and not the requirement it was judged against. Verifier tasks with `19-*` findings now get the same intent block; other rule findings still do not. The missing-intent warning also fires when `19-intent` ran with correctness off.
- **A hand-recorded `malformed-output` produced no correction prompt.** The ledger checked only JSON parsing and language; the skill told the orchestrator to find other contract errors (such as a missing `openQuestions`) and record `done --status failed --failure-class malformed-output`. That call carries no response and no errors, so no `.retry.md` was written and `next` sent the original prompt again. In full runs, `done` now checks the result contract itself, with the same function `validate-rules.mjs` uses for the contract fixtures (moved to `scripts/lib/contract-validate.mjs`), and reports contract and language problems together in the correction prompt. A hand-recorded `malformed-output` for a full module or any verifier task is refused (exit 3, nothing recorded). Older records and fast are unchanged.
- **One tool record passed the check for all three.** `--check` accepted a run once any tool ran or any `tool.skipped` was recorded, so `test: no-script` alone hid lint and typecheck. It now checks `lint`, `typecheck` and `test` one by one and names the missing ones. A rerun (`test-rerun`) does not count as the tool.

## Telling a cut-off module from an empty one (2.29.2)

A module that reports no findings should mean it read everything and found nothing. Four gaps made a cut-off or skipped module hard to tell from that:

- **A module prompt can be longer than one read.** OpenCode's read tool returns at most 50 KB per call ("Output capped at 50 KB … Use offset=… to continue"). The 2.29.0 module prompts carry the full common and module rules and run 38–54 KB; for `02-type` and `03-react-rules` the first read stops about 90 lines before the end, inside the module's own rules. The first line of every module prompt now gives the file's line count and says to keep reading with `offset` up to that line before reviewing. Correction prompts (`.retry.md`) are recounted. In earlier runs reviewers continued capped diff reads 274 times out of 277, so they will likely continue here too — a hypothesis until a run's session log shows it.
- **The renderer drew skipped modules as missing results.** A full run on 2.28.0 called `render-findings.mjs` without `--dir`/`--run`. Without the run's plan, the 14 modules it had skipped became sections, and since none had a collected result each showed "결과 없음 — 실행이 실패했거나 결과가 빠졌다". A routed output from `--collect` carries its run ID; the renderer now refuses to draw it without that run's record, and refuses a record from a different run.
- **"No `module.done`" meant two things.** The snapshot gave one reason, `no-record`, to a module dispatched but never finished and to one never dispatched. A module with `module.start` and no `module.done` is now `unfinished`; `no-record` is left for a module with neither.
- **The module instructions did not say to ignore judgments in the delegation message.** One run's orchestrator wrote answers the modules were meant to reach — "existing tokens are reused", "tests cover …" — into the task message. The verifier prompt already says to judge only from the prompt and the code; the module instructions now say the same, and the skill tells the orchestrator not to add such context.

Not covered: a reviewer that stops reading the diff partway and returns a valid empty result still renders as "지적 없음.". In earlier OpenCode runs this happened to 3 of 40 reviewers on two changes of about 3,000 changed lines (one returned an empty result) and to none on changes of about 1,500 lines or fewer. Catching it needs an end-of-input check in the result contract; that waits until the next runs show how often it happens.

This is PATCH. No review was run with these changes.

## Detached tools and failure paths (2.29.3)

The first full run on 2.29.2 (OpenCode on Windows) read everything: all 21 reviewers read their prompt and the diff to the last line, including the four prompts over 50 KB. The same run showed four problems.

- **`--detach` did not return on Windows.** The orchestrator started lint, typecheck and test with `review-tool.mjs --detach`. The shell call came back 24 minutes later, one second after the test finished, and no module reviewer started in between. Node hands every inheritable handle to a child it spawns, even with `stdio: 'ignore'`. When PowerShell runs the script, the script's standard output is the host's output pipe, so the detached tool held that pipe and the host waited for it to close. On Windows the tool is now started with PowerShell's `Start-Process`, which passes no handles; the arguments and working folder go through environment variables. A new test runs `--detach` under PowerShell and checks that the pipe closes before an 8-second tool ends.
- **Failure paths were resolved from the wrong folder.** `npm --prefix apps/frontend test`, run from the repository root, prints paths relative to the app folder. They were resolved from the root, matched no file, and all three — tracked test files — were counted as `untracked`. The skill says to report `untracked`-only failures as unrelated and to leave them out of the blocking reasons. Paths are now looked up from the calling folder and from each package root in `scope.json`, and a path is placed only when exactly one existing file matches. Otherwise it goes to a new group, `unlocated`, which the skill says not to call unrelated.
- **Verification prep ran outside the repository without an error.** One call to `prepare-verification.mjs` ran in a temp folder. It could read no file, so all five candidates came back as "location unresolvable", and a verification round started from that result. The script now stops before recording anything when the working folder is not a git repository or does not contain the merge base.
- **`unfinished` said the module was dispatched.** The ledger writes `module.start` when it hands a module out, before the reviewer starts — in this run, 24 minutes before. The snapshot text now says the ledger handed the module out, and lists stopping before the reviewer started as one possible cause.

This is PATCH. No review was run with these changes.

## The assembly script writes the verdict, summary, tool results and follow-ups (2.31.8)

Fixes from two 2026-12-21 OpenCode full runs on 2.31.7, each on a different PR. Both reports were read against their `.timing` records and the OpenCode session database.

- **The sections the orchestrator wrote said the same facts in different words.** In both runs the orchestrator wrote the verdict, summary, tool results and follow-ups by reading script output. One summary used the renderer's old count label 「반박 후 정책상 유지」, the other the internal phase name `rollout-shadow`. One follow-up called the existing-implementation search 「중복 검색」, while the snapshot calls it 「기존 구현 검색」. One baseline note said a repository instruction blocked the comparison, but the file was the user's global instruction file. One verdict said three high-impact findings came from two common causes, and one of those two groups held a single finding. Fixing one sentence left the next run free to get a different one wrong. `assemble-report.mjs` now writes these four sections itself (`{{verdict}}`, `{{summary}}`, `{{tools}}`, `{{followups}}`). It writes them from the renderer's new `.render.json`, the snapshot JSON, `tools.json` and the record (`lib/report-sections.mjs`). Under those headings, and under `실행 계획`, the template may hold only placeholder lines. Anything else there is refused. The orchestrator still writes the title, the review basis and the timeline check note. Assembly refuses those lines if they contain internal phase or value names, profile condition names such as `contract-provider`, candidate IDs with `#n`, the old label or 「중복 검색」. Assembly prints the `verdict`; `render.wrote` records it, and `run.end` is refused if its verdict differs.
- **The render facts belong to the findings they came with.** `.render.json` carries the SHA-256 of the findings file written in the same call. Assembly and the flow's part check both refuse a findings file that no longer matches it. The flow then sends the run back to the render step.
- **The renderer drew code names, quotes and counts badly.** Titles and bodies with backtick pairs came out as escaped backticks, and a quote of several lines was squeezed onto one line. Balanced pairs are now code spans. A multi-line quote is a fenced block, labelled with the file's language and using a fence longer than any backtick run inside. The label for a verifier's location that was not checked against the file now says so in words. The blocking-candidate line is split by cross-verification label and lists only labels with findings. A note under the counts says that 「지적 없음.」 means the module's reviewer returned a result with no findings. Whether it opened source files outside the diff is not recorded, so zero findings is not proof of no defects. In both runs several reviewers returned zero findings without opening any source file.
- **Common-cause groups outside the definition were drawn.** `10-principles.md` defines a group as findings from at least two modules. In the first run six of eight groups came from one module, and in the second run the only group did. The renderer now keeps only groups that fit, lists the dropped ones with the reason, and rewrites candidate IDs in the hypothesis text as report labels. It also says that the synthesis reads only the findings' text and does not reread code. Each finding in a kept group names its group. The synthesis step now passes the definition in the prompt and tells the orchestrator not to choose which findings to compare. In the second run the prompt had named three findings.
- **Tool results lost their counts.** In the first run the test run failed only on unhandled errors, eight of them from two test files (3 and 5). Vitest's unhandled errors are now counted per file. `review-tool.mjs` now keeps the summary counts from vitest, jest, eslint and tsc, and the table shows them, for example `통과 — 테스트 파일 606개 · 테스트 5,898개`.
- **An instruction file that blocks the comparison is its own reason.** `tool.uncompared` takes `reasonCode: instructions` with `source`, the instruction file's path. The record refuses it without a `source`, or when no file is at that path. The tools section prints that path as given.
- **「05 대기」 counted a wait that did not happen.** The summary measured `05`'s wait from the first dispatch until the search was released. In the second run `05` started in the second batch, after the search had ended, and the summary still said 47 seconds. The ledger now records `reuse.held` the first time it holds `05` for the search, and the wait is measured from that line. With no such line, `05` did not wait. Records from before 2.31.8 say the wait was not measured.
- **The snapshot now states what the orchestrator used to add.** The status line breaks the applied count down by kind, for example 「번호 모듈 19 · 특수 패스 1」. Before, one section said 20 and the orchestrator's line under it said 19. The fast reviewer line and the note that `10-principles` runs only as the synthesis step are in the snapshot. A partial search is broken down by the limit each target reached. A target that reached only the quote-length limit still received all its candidates.
- **The report folder.** One run added `review-reports` under the folder named in an instruction file. The preflight step and the flow's first instruction now say to use that folder as written. This one is a wording change only, because the script cannot see which folder an instruction file names.

Checked with the test suite. Both runs' records were also replayed through the new snapshot, renderer and section code. No review was run with these changes. This is PATCH.

Review fixes in 2.31.9 (PR #126 review):

- **「05 대기」 was still counted when `05` could not have started.** 2.31.8 recorded `reuse.held` whenever the ledger held `05` for the search. That included the first call, when every slot was already taken and `05` could not go out anyway. The second run's 47 seconds came back. `reuse.held` is now recorded only when `05`'s turn came, meaning a slot and calls were left, and the search had not finished. Records from before 2.31.9 say the wait was not measured.
- **A fast run's failed test was reported as not run.** The fast skill did not pass `--out` to `--wait`, so `tools.json` was never written and the tools section said 「실행하지 않음 — fast 기본값」. The skill now gives the result path. Assembly refuses to run when the record has a `tool.start` or `tool.queued` whose call is missing from `tools.json`. A call that did not finish within the wait, or did not start, is listed as not received, and it counts as neither pass nor fail.
- **A verdict that differed from the assembled one was accepted.** The orchestrator copied the assembly's verdict into `render.wrote`, and the record accepted a different value. Assembly now records `render.wrote` itself, with the report's path, line count, SHA-256 and verdict. A hand-written `render.wrote` is refused if its verdict differs from the one recomputed from the render facts and snapshot, or if its hash does not match the report file. `run.end` is refused if the report changed after assembly, and `--check` reports it.
- **Math findings `A-1` and `C-1` counted as two modules.** The cluster check took the module from the label prefix, and the math pass uses both `A` and `C`. Modules now come from the catalog's `rulePrefixes`.
- **A `location-wrong` rebuttal was explained as 「확인된 결함 아님」.** That kind means the verifier accepted the defect and pointed elsewhere. The render facts now carry the rebuttal kind, and the verdict explains `location-wrong` and `other` in their own terms.
- **Findings moved to scope-open lost their content.** The render facts carried only the title and reason, so the follow-ups had no body, evidence or source pass. They now carry all of them, plus the location line. A module or pass whose findings were all moved or deleted no longer says 「지적 없음.」. It gives the count and says where those findings are, and fast shows that module's section. The verdict says how many moved findings (and how many high-impact) are outside it.
- **Tool follow-ups ignored C-6.** Every uncompared failure got the same "compare with merge-base" step. Failures only in untracked files (`untracked-only`) and timed-out files that passed on rerun (`rerun-passed`) do not count as failures, so they get no follow-up. The tools section no longer calls them `baseline 미측정`. A failure that remained on the tree merged with base now gets a comparison with the base tip. A failure with neither a comparison nor a reason, which fast allows, still gets the merge-base step.
- **A failed search was described as a limit.** The follow-up said "N개가 상한에 닿았다" for every partial search, including one whose only problem was targets with no finished git search. Failed targets, targets cut short by errors, and targets that reached a limit are now listed separately. The snapshot's `partialBy` now counts the time limit and the shared candidate cap (`candidates-total`) too. The per-target cap is now labelled 「대상별 후보 상한」.

Checked with the test suite only; no review was run with these changes. This is PATCH.

## Correct locations marked wrong, and a stopped test run (2.31.13)

Fixes from one OpenCode full run on 2.31.9 (2026-12-24, vitest-select-by-export), read against its `.timing` records.

- **A correct location was reported as wrong.** A finding on lines 34-56 quoted line 34, and the location check compared that one line with all 23. The reviewer prompts ask for a one-line quote, while `00-rule.md` 00-10 asked for the whole range. A quote that matches from the first line of the range is now accepted; one that matches only a middle or last line is still a mismatch. The verifier is told that the unquoted lines were not compared.
- **A test run stopped by the time limit was listed as 「실패로 세지 않음」.** The run stopped at 1,800 seconds and only the three files that had failed were rerun. The report now says the run is not counted as a pass, also when only untracked files had failed, and the follow-ups ask to rerun it with a longer limit.
- **The failed files of a stopped Vitest run were not read.** Vitest prints its `FAIL` lines at the end, so a stopped run has only the per-file lines. Those are now read too, including files that failed in setup or import and so show no failed count, and not counted twice when both exist.
- **Backslashes showed in code spans that contain `|`.** They are now escaped only inside tables.

Checked with the test suite and by replaying that run's records; no review was run with these changes. This is PATCH.

## Issue cleanup: JavaScript-only projects, partial location checks, restated rules (2.31.12)

- **`02-type.md` ran on projects without TypeScript (#73).** It now requires the new `typescript` profile: a `typescript` dependency, a `tsconfig*.json`, or a `.tsx` file in the reviewed package. Otherwise the module is `SKIPPED` with the reason. `07-5` (type and interface naming) has the same condition, and "type check failure" counts as high impact only where the project runs a type check.
- **`/code-review` could report a partial location check as a finished one (#44).** Malformed location rows were dropped with exit code 0, and identical rows were merged without saying so. The script now reports `input = total + merged + invalid`, names the rows it could not check, and writes the report line itself (`check.line`). A missing `--merge-base` falls back to the one in `run.start`, never to `HEAD`; one that names a different commit than `run.start` stops the script.
- **The `restatements` check passed on any occurrence of a phrase (#48).** A phrase in a code sample, or inside a sentence that negated it, counted. It must now be a whole list item inside an `OWNER_RESTATEMENTS` block, outside code fences.

Checked with the test suite only; no review was run with these changes. This is PATCH.

## What changed during the review, and which search targets were cut short (2.31.10)

Fixes from two OpenCode full runs on 2.31.9: 2026-12-22 (storage-mesh-sort) and 2026-12-23 (select-option-order). Both reports were read against their `.timing` records and the OpenCode session database. In the second run the orchestrator followed every step, and all 17 reviewers read the 63,849-byte diff to its last line in pages. The 94 seconds between `reuse.planned` and the search start were the orchestrator writing the search plan, which that step asks for.

- **A tool result from code that changed while the tool ran was reported as the reviewed code's result.** In the first run the test ran for about 30 minutes. About 21 minutes in, a commit changed two files in the review scope, and the tools section still said the test passed on the reviewed code. `review-tool.mjs` now measures HEAD and the uncommitted files (as a SHA-256) before and after the tool, leaving out the run's own output files. If either changed, `tool.done` and the result file carry `changedDuringRun`. The tools table marks it 「도는 동안 바뀜」, a line under the table says the result is not counted as the reviewed code's, and the follow-ups ask to rerun the same command. `tool.done` also carries `worktree`, so a tool that ran on different uncommitted files is marked 「리뷰 대상 아님」.
- **Drift during the review recorded only the new HEAD.** The first run's snapshot said HEAD moved and nothing else: not which files changed, whether they were in scope, whether any finding was in them, or which stages saw the old code. `dispatch.end`, `crossverify.end` and `synthesis.end` now carry `target` (HEAD and uncommitted files), measured by the timeline script, not passed in. When HEAD or the uncommitted files drift, the snapshot carries `driftDetail`: the changed files (up to 100), the number of new commits, which changed files are in scope, the findings located in them, and whether each stage end saw the starting target. The verdict says what changed and when, and the follow-ups list the files to review again, and the findings in them to recheck.
- **The search summary read the number of targets as the limit.** Both runs printed 「대상별 후보 상한 8개 · 원문 길이 상한 5개」, where 8 and 5 were the numbers of targets that reached each limit. The per-target limit was 5 candidates. The snapshot now carries the limit values (`reuse.limits`), and the text puts each value next to the limit's name, as in 「대상별 후보 상한(대상마다 5개)에 8개」. The follow-up used to end with 「그 대상들의 기존 구현은 따로 확인한다」 without saying which targets. The snapshot now carries `reuse.missed`, the targets that did not receive every candidate, with their locations. Failed targets come first, then targets cut short by errors, then targets cut by a limit, most omitted candidates first. Targets with only a truncated quote are left out, since they received every candidate. The follow-up lists up to five, for example `LlmSessionBar.tsx:93`(생략한 후보 73개) in the second run.
- **The dispatch line counted the props pass, and `dispatch.end` did not.** The first run's timeline said 「모듈 19개」 next to `terminalOk` 18, with no reason. The line now reads 「모듈 19개(번호 모듈 18 · `props` — `dispatch.end`는 번호 모듈만 센다)」 when numbered modules and other passes ran together.

Checked with the test suite. The second run's record was also replayed through the new snapshot and follow-up code, scripts only; the first run is covered by tests built from its record. No review was run with these changes. This is PATCH.

Review fixes in 2.31.11 (PR #127 review):

- **The failure comparison accepted a tool result that the tools table did not.** The table stopped calling a run 「리뷰 대상」 when its target changed while it ran, but the check for an uncompared failure still looked only at the tree. A rerun that passed because files changed mid-run cleared the first failure, and a comparison whose tree changed mid-run counted as an answer. Both now use one rule: a run counts as the reviewed code's result, and a comparison counts as an answer, only if its target was the same before and after.
- **A tool whose target could not be measured after it ran was reported as 「리뷰 대상 · 통과」.** When the second measurement fails (for example, the tool created its own git repository inside the work tree), `tool.done` and the result file now carry `remeasureFailed: true`. The table marks it 「끝난 뒤 재지 못함」, it is not counted as the reviewed code's result, and the follow-ups ask for a rerun.
- **Files changed during the review were compared with the starting commit.** A file that had uncommitted changes at the start and was reverted mid-review came out as 「바뀐 파일 0개 — 다시 리뷰할 파일은 없다」. Preflight now writes `.timing/<run>.target.json` with each path that differed from the starting commit and its content id. The snapshot and the stage-end measurement compare with that state. If the file is missing or does not match `run.start` (checked by recomputing the fingerprint), the changed files are reported as unknown. `driftDetail.startDirty` is gone, since the list no longer mixes in files changed before the start.
- **A change seen at a stage end disappeared when it was reverted before the snapshot.** The snapshot compared only the start and the end. A stage end that differs from the start now records the files changed at that point (up to 1,000), and the snapshot writes `driftDetail` when any stage end differed, even if the end matches the start. The changed files are the end's list plus every differing stage end's list. The verdict says the target changed and came back.
- **Stage ends measured the folder that called the timeline.** A comparison worktree of the same repository has the same root commit, so `dispatch.end` called from there recorded that worktree's HEAD. Preflight now records `repoPath`, the folder the review started in. Stage ends measure that folder, and the snapshot uses it when `--repo` is not given. Older records without `repoPath` are not measured.
- **A search target with a truncated quote and a read error was counted as having every candidate.** It was left out of the missed targets. A target counts as quote-only only when it also has no errors. Otherwise it is listed as cut short by errors. The snapshot's `partialBy` also counts targets that reached a limit and had errors (`limitedWithErrors`).
- **The hit cap was labelled 「검색어마다 200개」.** The cap applies to each git grep call, which runs once per search scope and commit, so one search term could receive 400. The label now says 「git grep 한 번마다 200개 — 검색 범위 · commit마다 따로 센다」. The `hitsPerQuery` key is unchanged.
- **A run with verification off still said 「리뷰어와 검증자는 시작 때 코드를 읽었다」.** The stages that read code now come from the record: reviewers in the module review, verifiers only when `verify.start` exists, and synthesis never, because it does not re-read code. `driftDetail` carries `verified`.

Checked with the test suite only; no review was run with these changes. This is PATCH.

## The search starts only after its plan passes and shares its candidate cap across targets (2.31.6)

Six fixes from two 2026-12-17 OpenCode runs on 2.31.5, each on a different PR. No Claude Code run was made to compare.

- **The existing-implementation search failed although the check had caught the problem.** The step printed `check` and the search launch as two lines. The orchestrator ran them, plus `review-flow next`, as one shell command joined with `;`. `check` reported that one target's anchor range (lines 18–57) ran past the end of a 55-line file, the search started anyway and ended `failed` with `plan-invalid` five seconds later, and the orchestrator fixed the plan 12 seconds after that. A search id cannot be launched twice, so `05` ran without search evidence. The new `review-reuse.mjs launch` checks the plan and starts the search under `review-tool.mjs --detach --name reuse-search` only if the check passes. If it does not, nothing is started or recorded, and the output is `{ ok: false, launched: false, problems }` with exit 2. The step now prints that one line. Calling it again after a launch returns `alreadyStarted: true` without starting a second search. `check` stays for diagnosis.
- **The report said only `plan-invalid`.** `reuse.done` now carries the first five problem sentences as `problems`. The snapshot writes them on the failure line, so a reader sees what was wrong without opening `.timing`.
- **The timeline summary called OpenCode's batches a rule violation.** It said "by the rule the run is one continuous stretch" after counting four drops to zero in-flight. On a host without per-task notifications, `steps/dispatch.md` tells the orchestrator to dispatch a batch at once and wait for all of it, so several stretches are the designed behaviour. On such hosts (`perTaskNotification: false`, read from `run.start.host`) the summary now says so. The count and the idle seconds are unchanged.
- **A garbled sentence in the base-ahead note.** The report, preflight and one comment said the failure cause "다시 재 가린다", which does not parse. It now says that if a tool failed, whether base being ahead caused it can only be told by running it again on the tree merged with base. The new sentence also fits a run where every tool passed: the snapshot does not record pass or fail, and that run's three tools all exited 0.
- **The total candidate cap left later targets empty.** The search keeps at most 5 candidates per target and 40 in all, and the 40 were spent in plan order. In the second run the first 8 of 14 targets took 5 each, and the other 6 ended with none, although the search had found between 4 and 79 for each of them. Replaying the first run's plan gave 7 of 15 targets none. Every target is searched in full either way, so the cap only decides what reaches the `05` reviewer. After all targets are searched, `shareCandidates` now hands out the 40 one per target per round, in plan order. A target that found fewer leaves its share to the others. In the second run that gives 3 each to 12 targets and 2 each to the other 2. A target that loses candidates in this step still gets `candidates-total` and the omitted count, and is `partial`.
- **A verifier rejected a finding because the rule did not fit, not because the claim failed.** A `04-2` finding (effect dependency arrays) said that starting an edit before the active profile has loaded leaves no pin checkpoint. The verifier answered that the code is a plain function, not an effect, and rejected it as `contract-differs`, one of the kinds allowed to delete a finding. It did not look outside the file to check the claimed loss. Runs are still in the observation phase, so the finding stayed in the report, but it was drawn as rejected, and an incremental re-review reads such a rejection as resolved. The verifier prompt now says that a rule that does not fit is not code that blocks the claim. A deleting kind needs such code. If the claimed result holds, the rebuttal is `other`, which never deletes. If the verifier could not check the result, the verdict is `needs-context`.

Review fixes in 2.31.7:

- **A launch that failed could not be retried.** `review-tool` records `tool.start` before it starts the process. `launch` counted that line as already started, while `review-flow` waited for the search's own `reuse.start`. When the process could not be started, `launch` answered `alreadyStarted: true` and the flow printed the launch step again, with no end; the review reproduced this on Windows by hiding `powershell.exe`. Even after a successful launch, an immediate `next` printed the launch step once more. Both now ask one function, `reuseLaunched`: the search counts as launched from its `reuse.start`, or from the wrapper's `tool.start` unless that call ended with `launched: false`. The same line retries a failed launch, and the step says that `launch-failed` is not a plan problem. The wait for `05` no longer reads a call that never started as a lost search.
- **Two launches at once started two searches.** Both read the record before either had written `tool.start`, and both searches wrote the same result file. `launch` now holds a per-run lock while it reads the record again and starts the wrapper. The wrapper writes `tool.start` before it returns, so the second call finds it.
- **`launch` read HEAD from the folder it was called in.** It passed `--repo` to the search but not to `review-tool`, which reads HEAD from its working folder. Called outside a repository it failed with `not a git repository`; called inside another repository it would record that repository's HEAD. `review-tool` now gets the same `--repo`, and every path handed to the search is absolute, because the search now runs in that repository.
- **Two failures still left no reason sentence.** When every target ran out of time before its first query, `reuse.done` said only `failed`. When the result file could not be written, it said only `write-failed`. The first now carries `limits-or-errors` and one sentence per target (time limit or git error), the second the path and the error.

Not changed: if the search can never be started, the flow keeps printing the launch step. 2.31.5 did the same, where the orchestrator re-ran the wrapper line.

Checked with the test suite only; no review was run with these changes. Both versions are PATCH.

## The timeline check accepts the tool folder, and the search plan no longer carries quotes (2.31.5)

Four fixes from the two 2026-12-16 runs of one PR (OpenCode and Claude Code, both on 2.31.4).

- **`--check` failed on every run.** `review-tool.mjs` has written `packageRoot` on `tool.queued`, `tool.start` and `tool.done` since 2.31.2, and `folderReason` since 2.31.4. Neither name was in the timeline's field table, so both runs ended with `--check` exit 1 on nine lines each. A real gap would have been reported next to that and looked the same. Both names are now in the table.
- **The search plan's anchor is a line range only.** The plan had to quote the anchor lines, and the check compared the quote with HEAD. In the OpenCode run three quotes of about 20 lines each did not match, the check refused the plan twice (143 seconds), and the orchestrator passed it by shrinking every anchor to one line. The Claude Code run used one-line anchors for all nine targets from the start. The script now reads the lines from HEAD and fills `anchor.quote` in the result. A `quote` in the plan is ignored.
- **06-3 says whether it covers `renderItem`.** The rule named `map` callbacks. All ten 06-3 findings of the OpenCode run were on a `renderItem` prop; one verifier rejected one because it is not a `map` callback, two verifiers upheld two others. The rule, and its line in `fast.md`, now say that a callback a list component calls per item counts.
- **Reviewers are not told to number rule ids.** `00-rule.md` told them to write `17-3 (1/2)`, while `prepare-verification.mjs` strips that suffix and records it as a repaired id — 23 of 30 findings in the OpenCode run. The rule now says the renderer adds the number and a JSON result carries the bare id.

The two runs' high-impact findings did not overlap at all (3 and 4 findings, none at the same place), and the reports alone could not say why. Two additions make the next pair of runs answer that:

- **`scripts/compare-runs.mjs <report A.md> <report B.md>`** reads the two runs' intermediate files and prints one comparison: whether the conditions matched (commit, diff file, rules digest, plugin version, host, model), whether each module's reviewer got the same prompt, which places both runs flagged and where impact or rule differed, and which findings only one run reported, next to the other run's task id for the same module. It runs no review and writes nothing under `.timing`. It does not link findings written against different files; it lists the other run's findings under the same rule and leaves that call to the reader.
- **`review-preflight.mjs --model <id>`** records the orchestrator's model in `run.start`. Neither run recorded a model anywhere. The flag is optional and the step text says to leave it out when the model id is not known. It is the orchestrator's model, not the reviewers'.

On the two 2026-12-16 runs the comparison shows the same commit, the same diff file and the same rules; 19 of 21 module prompts identical apart from one project-summary line the orchestrator writes; and two modules with different input: `05-structure` (search results for 3 targets against 9) and `19-intent` (the PR description had been rewritten between the runs). What a reviewer read is still not in the record; the task ids point into the host's session log.

Checked by rerunning `review-timeline.mjs --check` on the Claude Code run's record: it passes. No review was run with these changes. Not changed: the search still ends `partial` whenever a target has more than five candidates (12 of 12 targets in the two runs), and preflight still records only the count of uncommitted files, not their names. This is PATCH.

## Folders off the list need a stated instruction, and npx cannot reuse an earlier download (2.31.4)

Two holes in 2.31.2 and 2.31.3, both found by replaying the recorded test calls of the 2026-12-09 run against the same worktree.

- **`--package-root` alone no longer admits a folder off the list.** 2.31.3 accepted any named folder with a `package.json`. An orchestrator could add `--package-root .` and run `npm --prefix apps/frontend exec -- vitest …` from the repository root, which is the 17:14 call of that run again. A folder off the list now needs `--allow-folder "<instruction file and what it says>"`, for repositories whose instructions run checks elsewhere (`turbo run lint` at the root). The text is recorded as `folderReason`.
- **`npm_config_yes=false` did not stop a package downloaded earlier.** npx keeps downloads under `_npx` in the npm cache and runs them without asking. On 2026-12-14 the vitest 5.1.2 downloaded on 12-09 ran from the repository root with the setting on and rewrote 4,011 cache files there. Tools now also get `npm_config_cache` pointing at a folder only this script uses, so npx finds what the project installed and nothing else.
- **The printed tool line says where a prescribed command goes.** The target repository in that run tells agents to run `npx vitest run --changed origin/main` instead of the full `npm test`; the 2.31.2 line ran the full script. The line's note and `steps/tools.md` now say to append `--shell -- "<the prescribed command>"` and keep `--package-root`.

Checked by hand in that worktree: the two root calls of 12-09 and the `--package-root .` variant are refused; with a stated reason, `npx vitest` at the root is cancelled instead of run; the prescribed command starts in `apps/frontend` with the installed 5.0.0. That last run was cut off at the 900-second limit given for the check (the worktree is 39 commits behind its base, so `--changed` selects many files), so its test results were not read. No review was run. This is PATCH.

## Tools still run in repositories laid out differently (2.31.3)

2.31.2 was written against one monorepo and shut out others. Read from the code, not from a run:

- **Only calls without `--package-root` are refused.** 2.31.2 also refused `--package-root .` when the root was not on the list, so a repository that runs its checks from the root (`turbo run lint`) could not run them at all. Both incidents behind the check were calls that named no folder. A named folder is accepted if it has a `package.json`.
- **The package manager is picked per package** (`scripts/lib/package-manager.mjs`): the `packageManager` field, then a lockfile, walking up from the package root to the repository root. If that manager is not installed, npm is used. 2.31.2 always ran `npm run <name>`.
- **The target repository's instructions decide the command and the folder.** `steps/tools.md` used to allow only extra arguments. It now says to follow `AGENTS.md` and the like when they name a different script (`type-check`), a different folder, or arguments, still through `review-tool.mjs` with the folder named in `--package-root`. Commands are not guessed when the instructions say nothing.

Not measured: no review was run with this change, in this monorepo or another repository. The first two items have tests; the third is wording. This is PATCH.

## The tool script picks the folder and the command (2.31.2)

On 2026-12-09 the same PR was reviewed on 2.31.1 from two hosts. The OpenCode orchestrator wrote its own test command, `npm --prefix apps/frontend exec -- vitest run …`, which ran from the repository root. The path aliases in the app's config did not resolve, the run failed, and the rerun took 17 minutes and left a `node_modules` folder with 17,093 files at the root. A later run on the same version used `npm --prefix apps/frontend run test` and passed. The tools step only said to use "the package root's command"; the folder and the command were chosen by the orchestrator each time.

- **`review-tool.mjs --package-root <folder>` runs the tool in that folder.** With no command after `--`, it reads that folder's `package.json` and runs `npm run <name>` there. If the script is missing it runs nothing and records `tool.skipped` with `no-script` itself. A command may still be given, for arguments the target repository prescribes; it runs in the package root too. The folder is recorded as `packageRoot` on `tool.queued`, `tool.start` and `tool.done`.
- **The tools step hands out finished lines.** `review-flow.mjs next` used to print a `<패키지 루트의 … 명령>` slot for the orchestrator to fill. It now prints one line per package root and tool, with `--package-root` and no command.
- **Package roots with only documents are left out** (`toolRoots`). In a monorepo whose root has a `package.json`, three changed `.md` files under `docs/` made the root a package root; running its scripts would repeat the app's checks. A root whose `package.json` has no dependencies is also left out when a package root beneath it runs, since it only forwards to that package (preflight records the dependency count in `scope.json`). If nothing is left, the step prints lines that record `tool.skipped` with `no-package-root`; it no longer falls back to the repository root.
- **`review-tool.mjs` refuses to run outside those folders.** When the run has a `scope.json`, it compares the folder it is about to run in (`git rev-parse --show-prefix`) with the same list and exits before recording anything if the folder is not on it. `--name reuse-search` is exempt. Comparison calls take `--repo <tree to compare> --package-root <folder>`, and the printed comparison line now carries `--package-root`.
- **npx cannot download during a review.** Tools run with `npm_config_yes=false`. On 2026-12-09 `npx vitest` at the repository root found no install, downloaded another major version without asking, and left 17,093 cache files; with the setting npx exits with `npx canceled due to missing packages`.
- **Reruns of timed-out test files use the same folder.** On 2026-12-10 a 2.31.1 run started the tools correctly but then reran three timed-out files with `npm --prefix apps/frontend exec -- vitest run …` from the repository root, twice, before running them in `apps/frontend`. `steps/tool-results.md` now tells the orchestrator to pass the same `--package-root` and paths relative to it. This item is wording only and has no test.

Not measured: no review was run with this change. Each item above except the rerun wording has a test; the npx setting was also tried by hand on npm 11.19.0. This is PATCH.

## Tools run one at a time without holding up reviewers (2.31.1)

Two full runs on 2.31.0 (2026-12-09, OpenCode, michelo.studio) dispatched the first reviewer 1,567 and 631 seconds after the run started. The target repository's `AGENTS.md` says to run one local check at a time, because several together run the PC out of memory. The orchestrator followed it the only way it could: start one tool, wait for it, start the next. The waits were 203 + 91 + 989 seconds in one run and 137 + 74 + 26 in the other.

- **`review-tool.mjs --detach --queue` keeps the order itself.** A queued call returns at once and starts its tool only after every tool launched earlier in the run has ended or disappeared. Launching records `tool.queued`; the real start records `tool.start` with the same `callId`, so a tool's duration does not include the time it waited. The tools step now hands out `--detach --queue` for lint, typecheck and test, and the flow counts `tool.queued` as launched, so the orchestrator goes straight to module review. `--wait` and the wait-before-render step treat a queued call like a running one.
- **The tools step named package roots as `[object Object]`.** `scope.json` stores each package root as `{ root, files }` and the note joined the objects. It now prints the folder names.

The queue was reviewed before merge (PR #119) and five cases were fixed:

- **A slow starter no longer lets two tools run together.** A queued call judged the call ahead of it gone when 30 seconds passed without a status file. With the first process delayed 34.5 seconds the record read typecheck start → lint start. The launcher now writes the launched process's pid, so liveness is read from the pid and not from elapsed time, and a call takes a run slot (`.timing/<run>.tool.slot`) right before it starts. Only one call holds the slot.
- **`treeSha` is read when the tool starts**, not when it was launched. A commit made while a tool waited was attributed to the old commit.
- **A launch that cannot record `tool.queued` fails.** It used to return success; the launched process then found no line for itself and ran nothing, and `--wait` succeeded with an empty result.
- **A call that could not be launched is recorded as not run** (`tool.done` with `launched: false`). `--wait` lists it under `lost`, and `--check` no longer reports it as a tool that ended without a start.
- **A rerun ends the wait.** The flow waited for a `tool.done` with the lost call's own `callId`, which never comes, so rerunning the tool as instructed did not release the step. A lost call is now released by a later call with the same name and command, or by `tool.skipped`; without either the flow stays and hands out the rerun command. `--wait` reports the replacement as `replacedBy` and exits 0 once every lost call has one.

Also fixed while here: `--wait` could report a tool that had just ended as "no result file", because the end is recorded before the result file is written. It now waits up to five seconds for the file.

Not measured: no review was run with this change. The order is covered by a test that launches three queued tools and checks that each starts after the previous one ends; the five cases above each have a test. This is PATCH.

## What the first 2.30.0 run showed (2.31.0)

One full run on 2.30.0 (2026-12-02, OpenCode, 22 modules, 24 verifier dispatches) was measured from the OpenCode session database, the same way as the 2026-11-30 baseline. The first orchestrator call fell from about 120K tokens to 58K. No step was skipped. The sum of context over all calls did not fall: 20.8M tokens over 137 calls, against 15.7M over 60 and 14.9M over 101. Per dispatched sub-agent it was 0.44M, against 0.58M and 0.41M. The fixed part shrank; the number of calls and what piles up between them did not. Four fixes follow from that run.

- **A failed tool must be compared, or the reason recorded.** `test` failed in four files and the report said only that no baseline comparison was run. The orchestrator had not read the step's instructions file — the step's only command was a shell command, so it ran the command and moved on. `review-flow` no longer hands out the render step while a `lint`, `typecheck` or `test` call ended non-zero, unless that call is resolved in one of two ways.
  - *A comparison run that names it.* `review-tool.mjs --compares <callId of the failed call> --tree <merge-base|merged|base-tip>` records which failure the run compares and which tree it ran on. A result on `merge-base` or `base-tip` resolves the failure, and so does a pass on `merged` (the branch merged into the current base). A failure on `merged` does not: C-6 then asks for the base tip, and so does the flow. `treeSha` cannot tell these apart, because a tree merged without a commit has the base tip's sha.
  - *A `tool.uncompared` line that names it*, with a reason code from a closed list (`untracked-only`, `prep-stage`, `rerun-passed`, `no-comparison-tree`, `user-request`) and a `reason` saying what was tried and what error came back. A code alone is not accepted. "It takes long" is not on the list.

  Each failed call is judged on its own. With several package roots `test` runs several times, and only a rerun of the same command replaces an earlier call, so one package passing does not hide another failing. A comparison whose exit code or tree is missing from the record does not count. The PR #118 review reproduced all three of these against the first version of this check.
- **One command receives a batch.** Each batch of four reviewers cost five model calls: dispatch, write the results, four `bind`, four `done`, `next`. `review-tasks.mjs collect --stage <module|verify> --items "<task>#<attempt>=<host task id>,…"` does the last three in one call and returns the next dispatch in the same answer. It runs `bind`, `done` and `next` as separate processes, so the record is the same as before. An item that is rejected does not stop the rest; a missing result file stops before `next` and a second call skips what was already received.
- **The SKILL no longer points the orchestrator at `workflow-contract.md`.** Both runs read it early: on 12-02 in the third and fifth calls (31,284 and 8,724 characters returned; the first attempt failed), on 12-03 in the second call (31,284 characters). The file is 123,906 characters, so the host returned part of it. That text was then re-sent with every later call until compaction. The saving in tokens is an estimate, not a measurement.
- **`render` is not handed out again after the report is assembled.** `render.wrote` is itself a new line in the record, which made the timeline fragment look stale; the flow sent the orchestrator back to rebuild a fragment the report no longer reads.

Not changed here: the orchestrator still writes each reviewer response to its result file, because the script cannot see the response on OpenCode. Also outside the plugin: on OpenCode with oh-my-openagent's Atlas agent, about 5,400 of the 6,000 characters returned per reviewer were a verification reminder appended by that host plugin, not the reviewer's JSON (52 to 2,354 characters).

This is MINOR: the full workflow gains a gate it did not have (a failed tool blocks rendering until it is compared or excused), the timeline's closed phase list gains `tool.uncompared`, and the orchestrator's batch procedure changes from `bind` · `done` · `next` to `collect`. Rule IDs and past reports keep their meaning. No review was run with these changes; the call count and context totals need a real run on this version.

## The full skill follows the record (2.30.0)

The full review SKILL went from 129 KB to under 8 KB. It now holds only the orchestrator's role, how to dispatch reviewers (`rule-module-reviewer`, `load_skills=[]`, stop when the agent is missing), and one loop: call `review-flow.mjs next`, read the step's instructions file when the step changes, do what `do` says, call `next` again. Each step's instructions live in `skills/code-review-full/steps/<step>.md` and `next` returns that path as `instructions`. The module reviewer prompt block moved to `skills/code-review-full/module-prompt.md`; the task ledger reads it from there. The dated incidents that explained each rule are gone from the instructions; they remain in this README and the git history. There is no fallback to the old SKILL path — pin 2.29.5 to go back.

`validate-rules.mjs` reads the SKILL, the step files and the module prompt as one text, so a required sentence that moved between them is still checked. `review-flow` also passes `--evidence` and `--rechecks` to the renderer when those files exist, and `--discard-verdicts` to verification prep in a segment opened by `resume`. Not measured yet: the per-run context totals in the plan (15M tokens on 2026-11-30) need a real run on this version.

## Next step from the record (2.29.5)

`scripts/review-flow.mjs next --dir <report dir> --run <basename>` reads the run record, the ledger status and a few sidecar files and prints the step the full review is at, with the commands for that step only. It writes nothing, so calling it again after context compaction lands on the same step. The 2026-11-30 runs re-read a 129 KB SKILL two or three times and sent 15M tokens of context per run; one also skipped the last ledger call, so `dispatch.end` was never written — the flow stays on `dispatch` until it is. Rendering is done only when every report part (plan, findings, synthesis, timeline) passes the same check `assemble-report.mjs` runs and was written after this segment's `render.start`; otherwise the flow repeats only the commands for the missing parts. The skill does not use it yet; the next release moves the procedure out of the SKILL and onto this command. Step table and tests: `scripts/lib/flow-steps.mjs`, `tests/review-flow.test.mjs` (replays the two 2026-11-30 records).

## Report wording from the 2026-11-30 run (2.29.4)

A full run on 2.29.2 (OpenCode, a 33-file frontend change) read everything again: all 21 reviewers reached the last line of their prompt and of the 2,284-line diff, including a 2,465-line prompt for `05`. The report still had four problems.

- **A finding on an unchanged line read as caused by the change.** A 🔴 finding said a new test run showed the previous run's joint graph. The branch that does this was already in the base; the change had promised "show 계산 중… while waiting for the record" and fixed only the branch with no record. `00-rule.md` now says that when a finding points at a line the diff did not change, the body says the line predates the change and names the change's part in it: it made the bad path newly reachable, it changed an assumption the line relied on, or it promised to change that behavior and did not (quoting the promise). If none of the three applies, the finding is a pre-existing defect and is not reported.
- **An intent finding hedged when the intent was written down.** The PR description said the selected tab stays across recomputation for the same source. The finding still ended with "if automatic switching is the product intent, change the comment instead". `19-intent.md` (and its digest in `fast.md`) now says to quote the stated sentence with its source label and, when it settles the behavior, to propose only that direction. Two-way proposals are for intent that comes only from commit messages or is missing.
- **The longest silent gap was reported as unknown.** `--check` and `--summary` said nothing was recorded during 558 seconds (27% of the run) between `reuse.planned` and the search's `tool.start`. That window is the plan being written — on OpenCode the plan must be done before the first dispatch, and here a sub-agent spent 535 seconds and 47 tool calls on it. The time between registering a search and starting it under the same ID is now counted as `기존 구현 검색 계획 작성(등록 → 시작)`. A registration that never started is not counted.
- **The tool-failure section dropped the recovery hint.** All three tools stopped in an SDK-generation pre-hook on a backend import error. The log ended with the command to fix it; the report said only "recover the environment and rerun". The skill and contract now say to copy the preparation step's recovery hint as written, or to say there was none.

Not covered: a low-impact accessibility finding claimed disabled tabs leave the keyboard order, the opposite of both the component library and the PR description. Low-impact, high-confidence findings are not cross-verified, and module reviewers other than `19-intent` do not receive the change intent. Passing the intent to every module would push most prompts past the 50 KB read cap, so this release leaves it.

A second full run on 2.29.2 the same day (a 111-file change, 67 files reviewed, about 86 minutes to the report) added three more fixes.

- **The first dispatch failed and cost about four minutes to recover.** `review-tasks.mjs next` built the diff with `git -C <run.start.repoRoot>`, but preflight records `repoRoot` as the repository's root commit, not a path. The call stopped with `cannot change to '<sha>'`, and the orchestrator had a sub-agent write the diff by hand (two rounds, because the first copy went through a PowerShell pipe and changed line endings). The tests had planted a directory path in that field, which hid the bug. The ledger now diffs in the repository that contains the folder it was called from, and refuses (writing nothing) when that repository's root commit differs from the one in `run.start`.
- **The dispatch summary reported numbers the record cannot support.** In every wave of four, the four `module.done` lines were written within one second — the orchestrator recorded them after all four reviewers returned. The reviewers actually took 59 to 233 seconds each. Counting from those timestamps, the summary said 7,944 seconds of reviewer time and effective concurrency 3.64; the hosts' own task times add up to 4,041 seconds, or 1.85. When every wave of three or more has its completions within three seconds, `--summary` now prints `모듈별 소요 미측정` and says why instead of the sum, effective concurrency and idle slots. When only some waves are like that, it keeps the numbers and says which way they are off.
- **The report did not show the root-cause groups.** The skill says the `10-principles` synthesis is shown separately, but the template had no place for it. One report dropped it. The other had one sentence. In this run, 13 🔴 findings came from five causes, and four of them pointed at one request field. The renderer now writes the groups to `.timing/<run>.synthesis.md`, using the labels it gave the findings (`P-1 (1/2)`); the synthesis IDs had been in a different order. `assemble-report.mjs` puts that file at a `{{synthesis}}` line inside `요약` in full runs, and stops if the line or the file is missing or the file belongs to another run. The verdict guidance asks for one line saying how many of the high-impact findings share a cause.

This is PATCH. No review was run with these changes.

## Applicability metadata

`review-rules/catalog.json` records **when** a module applies — required profile (TypeScript, FSD, Tailwind, RSC, Electron, TanStack Query, server code, contract provider), minimum React version, which workflows load it, and which individual rules carry a narrower gate than their module. The Markdown modules stay canonical for **what** a rule says; the catalog never generates documentation and never restates rule text.

A module whose profile does not hold is reported as `SKIPPED` with a reason. It is never silently dropped and never counted as passing — a rule that was not run and a rule that found nothing are different outcomes.

Each profile carries the **signals that establish it** in `profiles[].detect`, so a skip rests on something found rather than on an impression about the stack. A signal is a dependency, a file glob, a string with a search scope, a set of directories with a minimum match count, or another profile that implies this one; signals combine under `any` / `all`. The matched signal is recorded in the report (`workflow-contract.md` C-3), which is what makes a skip auditable.

Two properties of that list are load-bearing:

- **A missed profile costs as much as a false positive.** A module skipped because its signal never matched reads exactly like a module that found nothing. Where a plausible-looking check would produce that outcome, the profile records it in `cautions` — `tailwind` exists because a `tailwind.config` check skips styling review on every Tailwind 4 project, which configures through CSS and ships no config file.
- **What cannot be detected says so.** `contract-provider` sets `detect: "declared"`: whether anything outside this repository consumes a contract is a fact about the outside world. It comes from the user or project config, never from inference, and its `hints` justify asking rather than concluding.

`scripts/validate-rules.mjs` enforces the shape — a profile with no `detect`, a mistyped signal key, a `content` signal with no search scope, a `dirs` signal with no threshold, a reference to an undefined profile, a reference cycle, or a profile no module requires all fail the `catalog` check.

## Rule IDs

Every finding carries an ID that matches its source file, so a report can always be traced back to the rule text.

| Module kind | Format | Example |
|-------------|--------|---------|
| Numbered | `{file}-{rule}` | `03-1`, `16-2`, `20-4` |
| Principles | `10-{abbrev}` | `10-SSOT` |
| Exception | `EX-{n}` | `EX-3` |
| Props | `P-{n}` | `P-5` |
| Math | `A-{n}` / `C-{n}` | `A-2`, `C-5` |
| Correctness pass (`correctness.md`) and agent | `CR-{n}` — numbers findings, names no clause | `CR-2` |

`CR-` is a separate namespace on purpose. The correctness pass argues from the PR's stated intent rather than from a rule document, so borrowing a module's ID would send the reader to rule text that says nothing about the finding.

## Report output

Reports are written to `./review-reports/code-review-{workflow-name}-{branch-name}-{date}.md`, where `workflow-name` is one of `default`, `full`, `fast`, `commit`, `props`, `math`, `exception`. An existing report never counts as a completed review — each run performs a fresh review and writes a new file.

## Execution safety

Every workflow is **read-only by default** (`review-rules/00-rule.md` 00-9). Reviews run lint, typecheck, and tests without mutating flags; auto-fix (`lint:fix`, `--fix`, `--write`) and code changes happen only when the user explicitly asks. Tool output is reported in its own section, separate from review findings, so what a tool caught is never confused with what the reviewer judged.

If the user asks for a read-only review, says not to modify files, or wants a text-only answer, that request outranks every other rule — including report generation. No file is written and the result is returned in the response.

Read-only is enforced by tools, not by the prompt (`workflow-contract.md` C-6). In every workflow, the sub-agent that produces findings runs as `agents/rule-module-reviewer.md`, which has only `Read`, `Grep` and `Glob`: it receives the diff from the orchestrator and cannot edit files or run a shell. Lint, tests and scripts run in the orchestrator. `scripts/validate-rules.mjs` fails a skill that dispatches a sub-agent without naming such an agent. If the host cannot launch that agent — it is not registered, or the host cannot restrict its tools — the review stops rather than letting the orchestrator review on its own, and `validate-rules` also fails a skill that dispatches producers without saying so.

## Rule directory resolution

Skills resolve the rules directory in this order and use the first that exists:

1. `${CLAUDE_PLUGIN_ROOT}/review-rules/` — installed as a plugin. On a host that does not set the variable (OpenCode), the plugin root is two levels above the skill's base directory; that is the same directory found another way, and it is still the first entry
2. `./review-rules/` — vendored into the repository
3. `~/.claude/review-rules/` — copied into the home configuration

Skills never hardcode the module list; they enumerate the directory at runtime, so adding or removing a module requires no skill changes.

The third entry is a fallback for older setups, and it is the one that bites: if the plugin fails to resolve, a stale `~/.claude/review-rules/` silently takes over and the review runs against whatever rules were copied there months ago. The resolved path is reported with every review (`workflow-contract.md` C-1) precisely so this is visible rather than assumed. If you have no reason to keep that directory, delete it.

## Included agent

`agents/correctness-reviewer.md` is an optional evidence-first correctness reviewer (does the implementation match the PR's stated intent across all branches?). It is not part of the default workflows and not part of phase-1 structured-v1 ownership — invoke it explicitly when you want a correctness pass alongside the rule-based review. Inside `/code-review-full`, use `--correctness on` instead: the same criteria run as a structured pass without a shell (see above).

It answers a question the rule modules do not: a module asks whether the code breaks a rule, this pass asks whether the code does what the PR says it does. Because its findings land in the same report, it is bound by the same contract — read-only execution (`00-9`), verified line numbers with a quoted line (`00-10`), and stated search scope behind any absence claim (`00-11`) — and its findings carry `CR-{n}` IDs. The `agent` check in `scripts/validate-rules.mjs` enforces that: an agent document that cites no contract clause, or uses an ID prefix registered nowhere, fails the build. Being outside the workflows is a scoping decision; being outside the contract was an oversight.

## Directory structure

```text
claude-code-review-plugin/
├── .claude-plugin/plugin.json
├── .github/workflows/validate.yml
├── LICENSE
├── scripts/validate-rules.mjs
├── tests/
│   ├── effective-common-context-validator.test.mjs
│   └── workflow-fixtures.md
├── docs/                          # design records, not current state
├── agents/correctness-reviewer.md
├── skills/
│   ├── code-review/SKILL.md
│   ├── code-review-fast/SKILL.md
│   ├── code-review-commit/SKILL.md
│   ├── code-review-full/SKILL.md
│   ├── code-review-props/SKILL.md
│   ├── code-review-math/SKILL.md
│   └── code-review-exception/SKILL.md
├── review-rules/
│   ├── 00-rule.md … 21-rsc.md
│   ├── workflow-contract.md
│   ├── report-template.md        # report frame shared by full and fast
│   ├── catalog.json
│   ├── fast.md
│   ├── props.md
│   ├── math.md
│   ├── exception.md
│   └── correctness.md
└── README.md
```

`skills/` and `review-rules/` must stay together. Do not copy the skill files without the rules.

## Validation

```bash
node --test tests/effective-common-context-validator.test.mjs
node scripts/validate-rules.mjs
```

No dependencies, no install step. CI runs it on every pull request and a failure blocks the merge.

Unit tests for the deterministic verification module run alongside it:

```bash
node --test tests/*.test.mjs
```

It checks the properties this repo promises but cannot hold by hand:

| Check | What it catches |
|-------|-----------------|
| `inventory` | gaps or duplicates in module numbering |
| `rule-id` | a heading whose ID disagrees with its file prefix; duplicate IDs |
| `cross-ref` | a reference to a module file or rule ID that does not exist |
| `readme` | README inventory out of step with the actual files |
| `skill` | a skill that does not defer to the contract, declares an unregistered `workflow-name`, or points at a missing rule document |
| `verdict-fixtures` | a cross-verification verdict fixture whose expected error codes drifted from the validator |
| `verdict-contract` | a verdict contract that no skill injects, or an owner naming a disposition or rebuttal kind the manifest does not define |
| `clause-refs` | a skill pointing at a `C-` contract clause that `workflow-contract.md` does not define |
| `restatements` | a C-6B rule the owner skill never restates as a whole list item in an `OWNER_RESTATEMENTS` block, so an orchestrator reading only the skill cannot follow it — this is how a shadow-rejected blocker got dropped from a verdict |
| `render-tokens` | a report rendering a cross-verification status the contract never declared, which is how producer enums leak into public output |
| `catalog` | a module scheduled out of the normal fan-out in `catalog.json` without the matching declaration in C-2, or without the workflow's own skill excluding it — either gap makes the module run twice or count as missing |
| `fixtures` | two workflow-contract scenarios sharing an id, which makes a regression impossible to attribute |
| `fast-sync` | a missing digest section, a conditional rule whose applicability, exception, or typical impact calibration was lost in compression, a stale module range |
| `fast-review` | a `/code-review-fast` reviewer prompt that drops `00-rule.md`, `correctness.md`, the change intent or its untrusted-data line, intent not collected by `review-intent.mjs`, results not going through the ledger, `prepare-verification.mjs`, `render-findings.mjs --workflow fast` and `review-snapshot.mjs`, a per-file finding cap, approval or fixed verdict wording, or a shared report template without `도구 실행 결과` and the scope line |
| `hardcoded-path` | `~/.claude/review-rules` re-introduced into a skill instead of using the resolution order |
| `catalog` | a module with no catalog entry, an entry pointing at a missing file, an undefined profile, a profile with no detection signal, a mistyped or incomplete signal, a profile reference cycle, a profile no module requires, workflow membership that disagrees with the module set a skill declares it loads |
| `manifest` | missing manifest fields, plugin/marketplace disagreement, a second `version` string anywhere in `marketplace.json`, a packaged directory that is absent, skill frontmatter without name or description |
| `agent` | an agent document that cites no contract clause, states no read-only/position/absence handling, or uses a finding ID prefix registered in neither `00-rule.md` nor this README |
| `structured-contract` | drift in the canonical `REVIEW_RESULT_CONTRACT_V1` manifest in `workflow-contract.md`, required fields, enums, location variants, low-impact evidence policy, rendering-safety tokens, ownership matrix sync, or closed high-impact categories |
| `structured-producer` | a structured owner missing the V1 marker/sentinel, a legacy workflow claiming structured ownership, or a workflow-neutral rule module leaking schema/raw-output/render instructions |
| `fixtures` | a contract clause with no scenario in `tests/workflow-fixtures.md` or missing owner-specific structured/legacy cases |

The validator also runs JSON fixtures through the static V1 shape checks, including required arrays, forbidden severity, conditional impact/confidence fields, closed categories, and verified/deleted/unverified location rules.

**What it does not check.** Whether a workflow actually behaves as the contract says. It does not execute the model, the one-retry failure path, aggregation, or Markdown rendering. `tests/workflow-fixtures.md` lists runtime scenarios for manual runs. Semantic preservation also remains manual: compare representative legacy Markdown and V1-rendered reports for the same findings, specialist details, unverified locations, and open questions. Markdown escaping is documented and synchronized statically, but not runtime-proven here. The validator does not use prose regex as the primary contract; stable owner markers and inverse rule-module neutrality checks are the primary guardrails. It still does not claim or prove semantic equivalence.

## Maintenance notes

- Adding a numbered module: **append the next free number — never renumber existing modules.** Rule IDs are quoted in review reports and in this repo's own cross-references, so renumbering silently invalidates every past report and breaks traceability, which is the one property the ID convention exists to provide. Grouping by topic is a readability preference; stable IDs are a correctness property, and the latter wins. Add the module to the README inventory and to the matching section of `fast.md` in the same change.
- `fast.md` is a hand-maintained compression of the numbered modules. Three things must match the source exactly: **applicability conditions**, **exception clauses**, and **typical impact calibration**. Final finding severity still comes from the global two-axis derivation, but if the digest loses applicability, exceptions, or source calibration cues, fast review stops being a faithful compression.
- Project-specific assumptions belong in each module's header, not in this README.
