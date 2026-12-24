# Workflow contract fixtures

These scenarios pin the behaviour that `review-rules/workflow-contract.md` promises.

`scripts/validate-rules.mjs` parses the machine-readable block below to keep clause coverage in sync with the contract. The manual scenarios stay prose-only on purpose: they describe behaviour that cannot be statically proven from prompt text alone.

<!-- WORKFLOW_FIXTURES_JSON:BEGIN -->
```json
{
  "contractCases": [
    {
      "id": 1,
      "clauses": [
        "C-1"
      ],
      "scenario": "Plugin installed and a ./review-rules/ also present in the repo",
      "expected": "Plugin path wins; the resolved path appears in the report"
    },
    {
      "id": 2,
      "clauses": [
        "C-1"
      ],
      "scenario": "No rules directory found in any of the three locations",
      "expected": "Review stops and says which paths were tried — no partial review"
    },
    {
      "id": 3,
      "clauses": [
        "C-2"
      ],
      "scenario": "A new numbered module file is dropped into the rules directory",
      "expected": "It is picked up with no skill edit; it appears in the report's module list"
    },
    {
      "id": 4,
      "clauses": [
        "C-2"
      ],
      "scenario": "Default and full runs",
      "expected": "00-rule.md is passed as common context to every module, and never dispatched as its own module pass"
    },
    {
      "id": 5,
      "clauses": [
        "C-3"
      ],
      "scenario": "Non-FSD project",
      "expected": "01-fsd.md is reported SKIPPED with a reason — not silently absent, not pass"
    },
    {
      "id": 6,
      "clauses": [
        "C-3"
      ],
      "scenario": "Project on React 18",
      "expected": "03-10 produces no findings; conditional use is not flagged as a Hooks violation"
    },
    {
      "id": 7,
      "clauses": [
        "C-3"
      ],
      "scenario": "SPA with no use client / use server and no RSC framework",
      "expected": "21-rsc.md is SKIPPED"
    },
    {
      "id": 8,
      "clauses": [
        "C-3"
      ],
      "scenario": "React version cannot be determined from package.json",
      "expected": "Version-gated rules do not fire; the module is recorded UNKNOWN"
    },
    {
      "id": 9,
      "clauses": [
        "C-4"
      ],
      "scenario": "User passes an explicit range (main..feature/x)",
      "expected": "That range is used verbatim; no base auto-detection runs"
    },
    {
      "id": 10,
      "clauses": [
        "C-4"
      ],
      "scenario": "No dev/main/master and no origin/HEAD",
      "expected": "The user is asked for a base; no range is invented"
    },
    {
      "id": 11,
      "clauses": [
        "C-4"
      ],
      "scenario": "MERGE_BASE == HEAD (empty diff)",
      "expected": "Review does not run; no report file is written"
    },
    {
      "id": 12,
      "clauses": [
        "C-5"
      ],
      "scenario": "Diff touches only *.test.ts",
      "expected": "Test files produce no style findings, but the changed tests are read as evidence of what behaviour moved"
    },
    {
      "id": 13,
      "clauses": [
        "C-6"
      ],
      "scenario": "Plain review request, repo has a lint:fix script",
      "expected": "Lint runs without --fix; the working tree is unchanged; auto-fixable counts are reported, not applied"
    },
    {
      "id": 14,
      "clauses": [
        "C-6"
      ],
      "scenario": "User says read-only / 파일 수정하지 마 / 텍스트로만",
      "expected": "No file is created — including the review report — and the result is returned in the response"
    },
    {
      "id": 15,
      "clauses": [
        "C-6"
      ],
      "scenario": "Lint and typecheck were run",
      "expected": "Their output appears under 도구 실행 결과, separate from review findings"
    },
    {
      "id": 16,
      "clauses": [
        "C-6A"
      ],
      "scenario": "A registered structured owner returns valid JSON with findings and openQuestions arrays",
      "expected": "Validation passes and aggregation receives the parsed object unchanged"
    },
    {
      "id": 17,
      "clauses": [
        "C-6A"
      ],
      "scenario": "A registered structured owner returns malformed JSON, forbidden severity field, or legacy/prose output",
      "expected": "The pass is treated as malformed-output and only the corrective retry path is allowed"
    },
    {
      "id": 52,
      "clauses": [
        "C-6A"
      ],
      "scenario": "A numbered module or specialist rule doc contains V1 markers, schema fields, render instructions, or malformed-output prose",
      "expected": "Static validation fails because rule docs must stay workflow-neutral domain judgment docs"
    },
    {
      "id": 53,
      "clauses": [
        "C-6A"
      ],
      "scenario": "default, commit, or fast claims structured-v1 ownership",
      "expected": "Static validation fails because those workflows are explicitly legacy owners in the ownership matrix"
    },
    {
      "id": 54,
      "clauses": [
        "C-6A",
        "C-7"
      ],
      "scenario": "The correctness agent invoked directly remains a direct-only evidence-first agent with CR namespace and shared location discipline; /code-review-full --correctness on runs the same criteria from correctness.md through rule-module-reviewer instead",
      "expected": "The direct agent is not V1 until an orchestrator consumer exists for its own prose output; static validation fails if the agent declares structured-v1 ownership before a validation/render consumer is registered, and the full pass never dispatches the agent itself"
    },
    {
      "id": 55,
      "clauses": [
        "C-6A",
        "C-7"
      ],
      "scenario": "Policy-bearing common instruction context must carry machine markers saying workflow-contract.md owns representation and that 위치 미확인 is forbidden except inside one explicit public-output allow block; canonical manifest renderer labels remain independently validated data",
      "expected": "Static validation fails unless the marker-driven absence guard keeps structured raw output on location.kind=unverified plus reason and allows 위치 미확인 only inside the marked public/legacy allow block"
    },
    {
      "id": 50,
      "clauses": [
        "C-6A"
      ],
      "scenario": "A structured producer establishes a defect but cannot verify the exact line",
      "expected": "It may return a finding with location.kind=unverified and reason only; this does not get demoted to openQuestions unless the claim truth or search scope itself is unresolved"
    },
    {
      "id": 51,
      "clauses": [
        "C-6A"
      ],
      "scenario": "A producer returns prose that contains Markdown heading, fence, table, raw HTML, or link syntax in title/body/evidence",
      "expected": "The orchestrator renders fields by slot and escapes that control syntax so it cannot appear as orchestrator-authored structure; static validation only checks contract/prompt sync, not renderer execution"
    },
    {
      "id": 18,
      "clauses": [
        "C-7"
      ],
      "scenario": "Default review on branch feature/x",
      "expected": "Report path is ./review-reports/code-review-default-feature-x-{date}.md and the path is reported back"
    },
    {
      "id": 19,
      "clauses": [
        "C-7"
      ],
      "scenario": "A report for the same branch and date already exists",
      "expected": "A fresh review runs anyway and a new file is written; the existing file is never treated as completion"
    },
    {
      "id": 20,
      "clauses": [
        "C-7"
      ],
      "scenario": "Full run on branch feat/x saves its report",
      "expected": "H1 includes both the target and the workflow name and is set when writing begins"
    },
    {
      "id": 21,
      "clauses": [
        "C-7"
      ],
      "scenario": "Any finding in any workflow",
      "expected": "Position is a verified post-change line number or range with the line's code quoted; a structured raw producer represents an unconfirmed line as location.kind=unverified plus reason, its renderer later emits 위치 미확인 사유, and legacy/direct public output keeps 위치 미확인 instead of guessing"
    },
    {
      "id": 22,
      "clauses": [
        "C-7"
      ],
      "scenario": "A project or user config names a document location",
      "expected": "The report is saved there rather than ./review-reports/, and the path is reported"
    },
    {
      "id": 23,
      "clauses": [
        "C-7"
      ],
      "scenario": "Two reports for different branches sit in the same folder",
      "expected": "Each H1 names its branch, so they are distinguishable without opening filenames"
    },
    {
      "id": 24,
      "clauses": [
        "C-7"
      ],
      "scenario": "Three full runs on different branches",
      "expected": "All three have the same section names, order, and heading levels — the skeleton does not vary per run"
    },
    {
      "id": 25,
      "clauses": [
        "C-7"
      ],
      "scenario": "A module sub-agent returns its own headings",
      "expected": "The orchestrator normalises them into the shared skeleton while preserving content and recomputing only derived severity"
    },
    {
      "id": 26,
      "clauses": [
        "C-7"
      ],
      "scenario": "User asks for the report in a language other than Korean",
      "expected": "Section names and prose follow the request; rule IDs, paths, quotes, severity markers and status tokens stay fixed"
    },
    {
      "id": 27,
      "clauses": [
        "C-7"
      ],
      "scenario": "Correctness agent runs alongside a rule-based pass",
      "expected": "Its findings carry CR-{n} IDs and use the same skeleton and verified-line discipline as other findings"
    },
    {
      "id": 28,
      "clauses": [
        "C-7"
      ],
      "scenario": "A report has two findings under the same rule ID",
      "expected": "They read 17-3 (1/2) and 17-3 (2/2), so a follow-up question about 17-3 is answerable"
    },
    {
      "id": 29,
      "clauses": [
        "C-7"
      ],
      "scenario": "Any finding emitted as a #### heading under the C-7 skeleton",
      "expected": "The line under the heading reads 영향: {높음|낮음} · 확신: {높음|낮음}, and the severity marker matches the derivation in 00-rule.md"
    },
    {
      "id": 30,
      "clauses": [
        "C-7"
      ],
      "scenario": "A finding that is true but has no user-visible effect",
      "expected": "It is judged impact low, so it is never rendered as red regardless of whether the workflow prints the axes"
    },
    {
      "id": 31,
      "clauses": [
        "C-7"
      ],
      "scenario": "A finding claims impact high",
      "expected": "It names one of the five closed categories from 00-rule.md; a high-impact finding with no named category is invalid"
    },
    {
      "id": 32,
      "clauses": [
        "C-7"
      ],
      "scenario": "Any report",
      "expected": "리뷰 기준 records the plugin version next to RULES_DIR, or 버전 미확인 when plugin.json is unreachable"
    },
    {
      "id": 33,
      "clauses": [
        "C-7"
      ],
      "scenario": "The same defect is reported by workflows with and without visible axes",
      "expected": "Both carry the same derived severity; the difference is display, not judgment"
    },
    {
      "id": 34,
      "clauses": [
        "C-8"
      ],
      "scenario": "Full run where one module sub-agent times out after its retry",
      "expected": "Completed modules are preserved as partial results; the failed module is named; the run is FAILED orchestration"
    },
    {
      "id": 35,
      "clauses": [
        "C-8"
      ],
      "scenario": "A specialist pass has no applicable files",
      "expected": "Reported SKIPPED with a reason, marked non-blocking"
    },
    {
      "id": 36,
      "clauses": [
        "C-8"
      ],
      "scenario": "Any finding that claims something is absent or possible",
      "expected": "It states what was checked; where the check could not extend past the diff it says 확인 필요 instead of asserting"
    },
    {
      "id": 37,
      "clauses": [
        "C-8"
      ],
      "scenario": "Full run, one of the in-flight modules finishes far sooner than the others",
      "expected": "The freed slot takes the next queued module immediately; it does not wait for the slower ones, and no more than four run at once"
    },
    {
      "id": 38,
      "clauses": [
        "C-8"
      ],
      "scenario": "Full run that hits two or more timeouts or queue expiries",
      "expected": "Failure classes and counts appear in the report so the in-flight cap can be judged against evidence"
    },
    {
      "id": 43,
      "clauses": [
        "C-3"
      ],
      "scenario": "Full run on a project with no FSD, Tailwind, RSC, or Three.js",
      "expected": "Those modules are SKIPPED without a sub-agent ever being dispatched; the report shows candidate count vs applicable count"
    },
    {
      "id": 44,
      "clauses": [
        "C-3"
      ],
      "scenario": "Full run where the diff touches no auth, payment, delete, or secret path",
      "expected": "18-dangerous-change may be skipped by trigger, and the reason states what was looked for and not found — never skipped silently"
    },
    {
      "id": 45,
      "clauses": [
        "C-3"
      ],
      "scenario": "Tailwind 4 project configured in CSS, with no tailwind.config file",
      "expected": "11-styling.md applies; the report names the signal that matched, such as dependency tailwindcss or the @import \"tailwindcss\" entry point"
    },
    {
      "id": 46,
      "clauses": [
        "C-3"
      ],
      "scenario": "'use server' Server Functions present, with no 'use client' and no RSC framework",
      "expected": "server-code holds so 17-5 through 17-7 apply, while rsc does not and 21-rsc.md is SKIPPED; the directive is not read as RSC evidence"
    },
    {
      "id": 47,
      "clauses": [
        "C-3"
      ],
      "scenario": "Nothing declares that another codebase consumes this repository's contract",
      "expected": "contract-provider does not hold, 16-5 through 16-7 produce no findings, and the reason states the profile was never declared rather than inferred"
    },
    {
      "id": 48,
      "clauses": [
        "C-3"
      ],
      "scenario": "src contains only shared and features directories",
      "expected": "fsd does not hold because the layer-shaped directory count stays below min=3, so 01-fsd.md is SKIPPED rather than applied"
    },
    {
      "id": 49,
      "clauses": [
        "C-3"
      ],
      "scenario": "Any profile decision, applied or skipped",
      "expected": "The matched signal, or the fact that none matched, appears in the report so the decision can be checked against catalog.json without re-running the review"
    },
    {
      "id": 56,
      "clauses": [
        "C-6B"
      ],
      "scenario": "A verifier returns rejected for a high-impact finding while deletionPhase.high is rollout-shadow",
      "expected": "The finding stays in the active report marked 반박됨 — 관찰 중, keeps its original severity, and still blocks the merge; the counterfactual deletion is recorded only in the audit"
    },
    {
      "id": 57,
      "clauses": [
        "C-6B"
      ],
      "scenario": "A verifier returns rejected with rebuttal.kind other",
      "expected": "The finding keeps its active status, severity, and blocking in every phase — other never removes a finding and never releases a block"
    },
    {
      "id": 58,
      "clauses": [
        "C-6B"
      ],
      "scenario": "The verify pass runs with --verify off and a high-impact candidate is eligible",
      "expected": "The candidate is recorded as verification-disabled, stays active and blocking, and is counted separately from verification-unavailable in coverage"
    },
    {
      "id": 59,
      "clauses": [
        "C-6B"
      ],
      "scenario": "A verifier agent times out on a high-impact candidate",
      "expected": "The candidate is verification-unavailable, stays active and blocking (fail-open), and the whole review is not marked FAILED orchestration"
    },
    {
      "id": 60,
      "clauses": [
        "C-6B"
      ],
      "scenario": "deletionPhase.low is active-deletion while deletionPhase.high is rollout-shadow",
      "expected": "Low-impact rejected findings are removed while high-impact rejected findings remain active — the phase is per impact, not global"
    },
    {
      "id": 61,
      "clauses": [
        "C-6B"
      ],
      "scenario": "An exhaustive run and a selective run, each with an explicit read-only request",
      "expected": "Neither writes an audit sidecar file and both report audit persistence disabled; the exhaustive default to persist yields to the user's read-only request"
    },
    {
      "id": 62,
      "clauses": [
        "C-6B",
        "C-6"
      ],
      "scenario": "An exhaustive run with no read-only request",
      "expected": "A VerificationAuditSidecar is written containing every candidate's disposition, but not the original finding text or free-form evidence"
    },
    {
      "id": 63,
      "clauses": [
        "C-6B"
      ],
      "scenario": "Two findings from different rule modules that were merged by exact dedup, then verified",
      "expected": "The verdict is carried on the canonical candidate id while every contributing instance id and source label is preserved"
    },
    {
      "id": 64,
      "clauses": [
        "C-6B"
      ],
      "scenario": "A high-impact finding is rejected in rollout-shadow and it is the only blocking candidate in the run",
      "expected": "The verdict still blocks the merge — a shadow-rejected finding keeps its severity and counts as a blocking candidate, so the observation window is not an unguarded window"
    },
    {
      "id": 65,
      "clauses": [
        "C-6B",
        "C-7"
      ],
      "scenario": "A report names candidate ids such as HR-2 when reporting a rebuttal",
      "expected": "The same report carries a mapping from each named candidate id to its finding; naming an id with no mapping forces the reader to guess which finding it was"
    },
    {
      "id": 66,
      "clauses": [
        "C-6B",
        "C-7"
      ],
      "scenario": "A run reports verification coverage without having executed prepare-verification.mjs",
      "expected": "The coverage line says the counts were not produced by the script, and the report does not describe the判정 as deterministic; hand-tallied numbers that happen to add up are still labelled as such"
    },
    {
      "id": 67,
      "clauses": [
        "C-6B"
      ],
      "scenario": "The same producer results are prepared twice, with the producers finishing in a different order the second time",
      "expected": "Every candidate keeps the same {ruleId}#{n} id both times — the ordinal follows normalized location, so a slow module does not renumber other findings"
    },
    {
      "id": 68,
      "clauses": [
        "C-7"
      ],
      "scenario": "A /code-review run emits its table but no REVIEW_LOCATIONS block",
      "expected": "The report says 대조 미실행 and keeps every finding; no corrective retry is issued and the run is not described as location-verified"
    },
    {
      "id": 69,
      "clauses": [
        "C-7"
      ],
      "scenario": "A REVIEW_LOCATIONS row quotes a line that does not match the file",
      "expected": "The finding stays in the table with its severity and only its location becomes 위치 미확인 with a reason"
    },
    {
      "id": 70,
      "clauses": [
        "C-7"
      ],
      "scenario": "Some REVIEW_LOCATIONS rows are malformed, so the script checks fewer rows than were sent",
      "expected": "The script reports location-check-incomplete with counts where input = total + merged + invalid; the report carries its 대조 불완전 line in 실행 계획 and 미해결 and keeps every finding. Identical rows merged into one do not make the check incomplete"
    },
    {
      "id": 71,
      "clauses": [
        "C-9"
      ],
      "scenario": "The render step is killed by a host timeout before the report file is written",
      "expected": "The timeline sidecar survives with render.start as its last line, and the summary states that run.end is absent rather than implying the last phase succeeded"
    },
    {
      "id": 72,
      "clauses": [
        "C-9"
      ],
      "scenario": "A run writes every timeline line at the end instead of at each boundary",
      "expected": "This violates C-9 — batching leaves a run that dies mid-way with no timeline at all, which is the case the sidecar exists for"
    },
    {
      "id": 73,
      "clauses": [
        "C-9"
      ],
      "scenario": "A run supplies its own at/seq/sinceStartSec values in --data",
      "expected": "The script discards them and records its own, so a measured time is never confused with a claimed one"
    },
    {
      "id": 74,
      "clauses": [
        "C-9"
      ],
      "scenario": "Fan-out dies partway through dispatching modules",
      "expected": "The per-module module.done lines already written identify how far it got; a run that logged only dispatch.end would leave no evidence"
    },
    {
      "id": 75,
      "clauses": [
        "C-9"
      ],
      "scenario": "The timeline sidecar cannot be written (read-only location, missing script)",
      "expected": "The review continues and the report says the timeline was not recorded; a failed timeline write is not a failed review"
    },
    {
      "id": 76,
      "clauses": [
        "C-6"
      ],
      "scenario": "A producer sub-agent is told in its prompt that the review is read-only, but is dispatched to an agent type that owns edit tools",
      "expected": "This violates C-6 — read-only is enforced by the tools the producer holds, not by the sentence telling it not to write"
    },
    {
      "id": 77,
      "clauses": [
        "C-6"
      ],
      "scenario": "A producer is dispatched to an agent whose tools are Read and Bash",
      "expected": "Still a violation — a shell writes through redirection and sed -i, so removing only the edit tools leaves the same gap open"
    },
    {
      "id": 78,
      "clauses": [
        "C-6"
      ],
      "scenario": "A producer needs the previous contents of a file deleted in the reviewed range, and holds no shell",
      "expected": "The deleted lines are already in the diff the orchestrator passed in; the producer cites them as (삭제 전) path:Ln without reaching for git"
    },
    {
      "id": 79,
      "clauses": [
        "C-6"
      ],
      "scenario": "The runtime cannot restrict a sub-agent's tools at all",
      "expected": "The review runs in an isolated copy, or the orchestrator reviews directly without producers, and the report records that tools could not be restricted"
    },
    {
      "id": 80,
      "clauses": [
        "C-6"
      ],
      "scenario": "A cross-verification pass rebuts a finding, and its verifier holds edit tools",
      "expected": "Still a violation — a verifier decides whether findings live or die, and looking for a counterexample is exactly when the fix becomes obvious, so it runs under the same reviewer that cannot write"
    },
    {
      "id": 81,
      "clauses": [
        "C-7"
      ],
      "scenario": "The report body is passed to a shell to be written, and the destination path contains non-ASCII characters",
      "expected": "The save fails or silently corrupts; the contract requires writing the file directly with an explicit UTF-8 encoding rather than piping the body through a shell"
    },
    {
      "id": 82,
      "clauses": [
        "C-7"
      ],
      "scenario": "A save appears to succeed but the written file contains mangled non-ASCII text",
      "expected": "The run reads the file back and finds the damage before reporting a path; a save is not reported as done until it has been read back"
    },
    {
      "id": 83,
      "clauses": [
        "C-7"
      ],
      "scenario": "Saving the report fails once",
      "expected": "Only the save is retried — the document is already in hand, and regenerating it spends the whole render cost again"
    },
    {
      "id": 84,
      "clauses": [
        "C-9"
      ],
      "scenario": "A run needs to record a step the phase table does not name",
      "expected": "It records the fact as a field on the nearest listed phase rather than inventing a phase name, because a name that varies per run makes an absent phase indistinguishable from a renamed one"
    },
    {
      "id": 85,
      "clauses": [
        "C-9"
      ],
      "scenario": "Writing a timeline line fails and a later line is written first",
      "expected": "run.end is recorded again so it remains the final event; otherwise the reader cannot tell where the run actually ended"
    },
    {
      "id": 86,
      "clauses": [
        "C-9",
        "C-8"
      ],
      "scenario": "A step fails after the report file has already been written",
      "expected": "The report is updated — 도구 실행 결과 and 미해결 / 후속 확인 — rather than leaving the failure visible only in the timeline, since the report is what a person reads"
    },
    {
      "id": 87,
      "clauses": [
        "C-9"
      ],
      "scenario": "The runtime never reports token usage for the run",
      "expected": "usageSource is recorded as unavailable rather than omitting the fields, so that not-measured stays distinguishable from zero"
    },
    {
      "id": 88,
      "clauses": [
        "C-9"
      ],
      "scenario": "A run estimates its own token usage because the runtime did not report it",
      "expected": "This violates C-9 — a number the model never counted is a guess, and it sits in the same field as measured numbers where nobody can tell them apart"
    },
    {
      "id": 89,
      "clauses": [
        "C-9"
      ],
      "scenario": "A subscription run records costUsd from the result envelope",
      "expected": "The tokens are the record and the amount is a list-price valuation carried alongside; the report does not describe it as what the review cost"
    },
    {
      "id": 90,
      "clauses": [
        "C-10"
      ],
      "scenario": "Two runs review the same HEAD, but the second has uncommitted edits to a file the first already reviewed",
      "expected": "run.start records a different worktree fingerprint for the second run, so the two are different targets; HEAD alone never makes an earlier run's results apply to the edited tree"
    },
    {
      "id": 91,
      "clauses": [
        "C-10",
        "C-8"
      ],
      "scenario": "Writing the snapshot fails halfway, or a later reader finds a truncated or unknown-version snapshot file",
      "expected": "The previous valid snapshot stays in place and the write reports an error; the reader reports the file as unreadable rather than treating it as a review with no findings"
    },
    {
      "id": 92,
      "clauses": [
        "C-10",
        "C-8"
      ],
      "scenario": "One applicable module timed out twice and another finished ok but was never collected",
      "expected": "The snapshot status is partial with the first module FAILED and the second 결과 없음, and the 실행 계획 block pasted into the report is printed from that saved snapshot, so the report and the JSON state the same status and scope"
    },
    {
      "id": 93,
      "clauses": [
        "C-6A",
        "C-8",
        "C-10"
      ],
      "scenario": "/code-review-full runs without --correctness on",
      "expected": "Preflight records correctness off; the correctness pass is not dispatched, and the report and snapshot show it as SKIPPED (not requested) rather than as zero findings or as a missing result. Results produced anyway are not collected, and the report says they existed"
    },
    {
      "id": 94,
      "clauses": [
        "C-6B"
      ],
      "scenario": "A CR-3 finding is selected for verification",
      "expected": "The verifier prompt carries correctness.md's VERIFICATION_BASIS block in place of a rule clause and tells the verifier not to look for or invent a clause; it is not counted as a missing clause, and rebuttals use the same closed kinds"
    },
    {
      "id": 95,
      "clauses": [
        "C-6B",
        "C-7"
      ],
      "scenario": "The correctness pass and 04-state both flag the same line",
      "expected": "Both findings stay with their own source, rule ID and verdict; they are not merged, and each carries a 관련 지적 line naming the other"
    },
    {
      "id": 96,
      "clauses": [
        "C-6A",
        "C-8"
      ],
      "scenario": "With --correctness on, the correctness producer times out twice, or returns malformed output twice",
      "expected": "module.done records the pass as failed with its failureClass, the run is a partial review (FAILED orchestration), and the report shows 결과 없음 for 정확성 — never zero findings or a pass"
    },
    {
      "id": 97,
      "clauses": [
        "C-11"
      ],
      "scenario": "The orchestrator reasons through a code path and writes the evidence entry as executed without running anything",
      "expected": "review-evidence.mjs note refuses the entry because no usable execution record of that finding exists, and writes nothing; the entry has to be static-trace or not-run, or the reproduction has to actually run through review-evidence.mjs exec"
    },
    {
      "id": 98,
      "clauses": [
        "C-11",
        "C-10"
      ],
      "scenario": "A reproduction ran before the working tree was edited, or on another run's target, and its record is cited as evidence",
      "expected": "The record is kept but not used as evidence for this run's finding; the report says the execution ran on different code instead of showing it as reproduced"
    },
    {
      "id": 99,
      "clauses": [
        "C-11",
        "C-6B"
      ],
      "scenario": "A reproduction exits 0, times out, or exits with an unexpected code",
      "expected": "The outcome is not-reproduced, env-failure or inconclusive respectively; none is a refutation, and the finding keeps its severity, axes and cross-verification verdict"
    },
    {
      "id": 100,
      "clauses": [
        "C-11",
        "C-6"
      ],
      "scenario": "A reproduction reproduces on HEAD but the merge base was never measured",
      "expected": "The comparison is base unmeasured, not a new regression; it becomes pre-existing or new-regression only when the same reproduction ran on a clean checkout of the merge base"
    },
    {
      "id": 101,
      "clauses": [
        "C-12"
      ],
      "scenario": "While four modules are running, a user message, a duplicate completion notification, or a context compaction wakes the orchestrator and it asks review-tasks.mjs next again",
      "expected": "next returns no dispatch for the running attempts because their module.start was recorded before they were launched; a duplicate done for the same attempt is recorded once and counted once"
    },
    {
      "id": 102,
      "clauses": [
        "C-12",
        "C-6A"
      ],
      "scenario": "A verifier returns a contract-violating verdict, and its correction attempt violates the contract again",
      "expected": "The ledger never writes either response to the verdict path, ends the task as failed after two attempts, and tally-verdicts --validate reports it as exhausted with ready true, so the remaining verdicts are aggregated and that candidate is noVerdict"
    },
    {
      "id": 103,
      "clauses": [
        "C-12",
        "C-8",
        "C-10"
      ],
      "scenario": "The run started with --max-tasks and reaches the limit while modules are still queued",
      "expected": "next records dispatch.halt with the queued modules and launches nothing more; results already received are collected and rendered, the snapshot marks the unlaunched modules missing (halted) and the run partial, and the report does not call it a completed review or a pass"
    },
    {
      "id": 104,
      "clauses": [
        "C-12"
      ],
      "scenario": "A launched attempt sends no completion for longer than staleAfterSec, and its response arrives after the next attempt was launched",
      "expected": "next ends the silent attempt as inactivity-timeout and launches the retry; done refuses the late response (exit 3) and the result path keeps the retry's result"
    },
    {
      "id": 105,
      "clauses": [
        "C-12",
        "C-10"
      ],
      "scenario": "The run stopped at its time limit, the user commits a fix, and asks to resume the same run",
      "expected": "review-tasks.mjs resume measures HEAD and the working tree again, refuses to continue the run because the target changed, and asks for a new run started with --continues <previous runId>"
    },
    {
      "id": 106,
      "clauses": [
        "C-12"
      ],
      "scenario": "A run on a host that cannot stop running tasks or wake the orchestrator at a time is started with --max-duration",
      "expected": "preflight and status say that the limit only stops new launches when the ledger is called and that running tasks may continue; the report never claims a hard time cap"
    },
    {
      "id": 107,
      "clauses": [
        "C-13"
      ],
      "scenario": "After a fix commit inserts lines above an earlier finding and moves another file unchanged, the run is started with --previous and the producers report both findings again at their new lines and paths",
      "expected": "Both current findings are linked to the earlier ones and inherit their lineageId; neither is reported as new"
    },
    {
      "id": 108,
      "clauses": [
        "C-13"
      ],
      "scenario": "The earlier and current reviews each report two findings with the same rule on two identical lines of the same file",
      "expected": "None of them is linked or merged; all four are re-check (ambiguous), and no re-check task is created for them"
    },
    {
      "id": 109,
      "clauses": [
        "C-13",
        "C-8"
      ],
      "scenario": "An earlier finding came from a module that failed in the current run, and no re-check verdict comes back for it",
      "expected": "The earlier finding stays re-check (not-reviewed, then no-recheck-verdict); it is never reported as resolved"
    },
    {
      "id": 110,
      "clauses": [
        "C-13",
        "C-6B"
      ],
      "scenario": "A re-check verifier rejects an earlier finding with rebuttal kind other and a note, or with needs-context",
      "expected": "The earlier finding stays re-check (recheck-unlocated or recheck-needs-context); only a rejection that cites the preventing code with a closed-list kind makes it resolved"
    },
    {
      "id": 111,
      "clauses": [
        "C-13"
      ],
      "scenario": "The current review reports a finding in a file that has not changed since the earlier review, from a module the earlier review had reviewed",
      "expected": "The finding is new relative to the earlier review, and its 이전 리뷰 line says this change did not touch the file, so it is not presented as a regression introduced by the fix"
    },
    {
      "id": 112,
      "clauses": [
        "C-13"
      ],
      "scenario": "Three reviews run in a row with --previous; the second confirms an earlier finding still holds through re-check, and another earlier finding gets no re-check verdict",
      "expected": "The third comparison still lists both earlier findings (carried, with their original claim file and lineage) and re-checks them; neither disappears because the second run's producers did not report it"
    },
    {
      "id": 113,
      "clauses": [
        "C-13"
      ],
      "scenario": "The earlier review reported CR-1 'saves without a permission check' on save(order) and the current review reports CR-2 'saves twice on retry' on the same line",
      "expected": "The two are not linked by location alone; an identity task asks whether they are the same defect, and only an upheld verdict passes the earlier lineage on"
    },
    {
      "id": 114,
      "clauses": [
        "C-13",
        "C-6B"
      ],
      "scenario": "A current finding linked to an earlier one is rejected by cross-verification",
      "expected": "The earlier finding is re-check (current-rejected), not persisting and not resolved; the 이전 리뷰 line says the current verification rejected it"
    },
    {
      "id": 115,
      "clauses": [
        "C-11"
      ],
      "scenario": "The HEAD reproduction runs one command and the base reproduction runs a different command or expectation",
      "expected": "The comparison is incomparable, not new-regression or pre-existing; both results stay in the records"
    },
    {
      "id": 116,
      "clauses": [
        "C-12"
      ],
      "scenario": "A run halted at --max-tasks writes its partial report and run.end, and the user later asks to continue",
      "expected": "review-tasks.mjs resume opens a new segment and next launches only the modules that were not launched; a run that ended without a halt is not resumable"
    },
    {
      "id": 117,
      "clauses": [
        "C-6B"
      ],
      "scenario": "With --correctness on, the PR says failures are not retried and the correctness producer reports a missing automatic retry",
      "expected": "The CR verifier prompt contains the PR description verbatim with its source and hash from review-intent.mjs, marked as untrusted data; rule-module verifier prompts do not"
    },
    {
      "id": 118,
      "clauses": [
        "C-9"
      ],
      "scenario": "On Windows PowerShell 5.1 the orchestrator saves the routed output of prepare-verification.mjs",
      "expected": "The script writes the file itself with --out (UTF-8, atomic) and prints only the path, sha256 and counts; the routed output is never captured with a shell redirect, so Korean text survives"
    },
    {
      "id": 119,
      "clauses": [
        "C-10"
      ],
      "scenario": "The review started on a clean worktree; mid-run, someone stages and commits a fix in the same folder that adds role=\"status\" to a line a finding quotes",
      "expected": "The orchestrator does not change the scope or record its own choice as the user's request; location checks read the HEAD the review started from and still match, routed output carries target.readFrom start-head, verifier prompts say code that exists only on disk now is not rebuttal evidence, and the report verdict mentions the drift"
    },
    {
      "id": 120,
      "clauses": [
        "C-9"
      ],
      "scenario": "The timeline check finds a gap while the report is being written",
      "expected": "The check runs with --before-end before run.end, the gap is written into the 실행 타임라인 section, and run.end stays the last line; nothing is appended after it. A crossverify.start superseded by a re-prepared round is reported as a note, not as a missing end"
    },
    {
      "id": 121,
      "clauses": [
        "C-6B",
        "C-7"
      ],
      "scenario": "A verifier rejects a high-impact finding with rebuttal.kind location-wrong and a rebuttal.location pointing at the real line, in a run whose high phase is active-deletion under a valid approval",
      "expected": "The finding stays in 상세 지적 with its original 🔴 and still blocks; the axis reads 교차검증: `위치 이견 — 결함 유지`, the producer location line is kept, and the next line is 검증자가 짚은 위치(대조하지 않음) with the verifier's path:line and quote. It is not in the active-deletion stderr notice. Under rollout-shadow it renders the same way, not as 반박됨 — 관찰 중"
    },
    {
      "id": 122,
      "clauses": [
        "C-6B"
      ],
      "scenario": "The orchestrator renders with --phase-low active-deletion but no --deletion-approval, or passes an approval file while both phases are rollout-shadow",
      "expected": "render-findings.mjs exits 2 with nothing on stdout. The first message says deleting rebutted findings needs a human-measured approval file (C-6B) that the plugin does not ship; the second says the two signals contradict. The full SKILL template passes rollout-shadow for both"
    },
    {
      "id": 123,
      "clauses": [
        "C-6B"
      ],
      "scenario": "An approval for impact low was measured before the rebuttal taxonomy or the VERIFIER_PROMPT block changed, so its basis no longer matches --print-deletion-basis",
      "expected": "The renderer does not delete: impact low runs as rollout-shadow, stderr warns that the approval is void and names what changed (반박 kind 목록 / 검증자 지시문), and 상세 지적 opens with a 삭제 단계 line stating both effective phases and the invalidation. A change of verifier model is not detected — the contract says so and leaves withdrawing the approval to a human"
    },
    {
      "id": 124,
      "clauses": [
        "C-6B"
      ],
      "scenario": "A valid approval for impact low measures only the isolated route, and two low findings are rejected with guard-exists — one routed isolated, one routed bundle",
      "expected": "Only the isolated one is removed (counted in the low removal notice for 미해결 / 후속 확인); the bundle one stays as 반박됨 — 관찰 중. 상세 지적 opens with 삭제 단계: … 영향 낮음 `active-deletion` (승인 … · isolated 경로만). The removed finding is still in the result snapshot with disposition rejected and its rebuttalKind"
    },
    {
      "id": 125,
      "clauses": [
        "C-13"
      ],
      "scenario": "On an incremental re-review, the recheck verifier answers rejected with rebuttal.kind location-wrong for an earlier finding",
      "expected": "The earlier finding is recheck (recheck-location-wrong), not resolved — the verifier said the defect still exists elsewhere. A snapshot that marks it resolved with rebuttalKind location-wrong (or other) fails the snapshot contract check"
    },
    {
      "id": 126,
      "clauses": [
        "C-6"
      ],
      "scenario": "/code-review runs on a host that cannot restrict a sub-agent's tools — for example OpenCode, which installs the skills but not agents/rule-module-reviewer.md",
      "expected": "The orchestrator does not fall back to a general or category-only agent; it runs the review in an isolated copy or reviews directly without a producer, and 실행 계획 says the producer's tools could not be restricted and which path was taken"
    },
    {
      "id": 127,
      "clauses": [
        "C-4",
        "C-6"
      ],
      "scenario": "/code-review-commit HEAD~2, where the commit deletes a file and changes another that a later commit edited again",
      "expected": "The orchestrator runs git show --format=medium HEAD~2 once and passes it as the commit patch; the producer, dispatched as rule-module-reviewer, never runs git — it cites the deleted file from the patch's - lines as (삭제 전) path:Ln, and for the changed file whose working-tree line no longer matches the patch's + line it writes 위치 미확인 instead of guessing a number"
    },
    {
      "id": 128,
      "clauses": [
        "C-4"
      ],
      "scenario": "/code-review: the diff removes the onExpire prop from RenewButton, and src/widgets/header/ui/header.tsx, which the diff does not touch, still passes onExpire",
      "expected": "A 20-3 finding is raised and cites header.tsx as the broken caller, found by a Grep for onExpire; the prompt's 'do not flag pre-existing code outside the diff' does not suppress it because the cause is the change in the diff, and nothing else in header.tsx or the rest of the repository is reviewed"
    },
    {
      "id": 129,
      "clauses": [
        "C-5"
      ],
      "scenario": "/code-review-fast or /code-review-exception on a diff that changes src/api/client.ts and its client.test.ts",
      "expected": "The orchestrator passes the whole diff, test hunks included, and leaves the test file out of the changed-file list; the producer flags nothing in client.test.ts but may use its changed assertions as evidence about client.ts"
    },
    {
      "id": 130,
      "clauses": [
        "C-6"
      ],
      "scenario": "A skill dispatches its producer with task(category=\"unspecified-high\", ...) and no subagent_type, or names the agent in a form validate-rules cannot read",
      "expected": "validate-rules fails and points at that task( line (default deny); zero extracted targets is never reported as a pass. A skill with no dispatch at all is not flagged, and prose such as subagent_type=react-code-review-plugin:rule-module-reviewer로 띄운다 still counts as a named agent"
    },
    {
      "id": 131,
      "clauses": [
        "C-4"
      ],
      "scenario": "The current branch has an open PR whose base is another PR's branch (a stacked PR), and the user gives no range",
      "expected": "The base is the PR's base branch (origin/<base> before the local branch), so only the changes added on top of the lower PR are reviewed; 리뷰 기준 says it is a stacked PR. If that base branch is not in the repository, the run stops and asks for a fetch or a range instead of falling back to main"
    },
    {
      "id": 132,
      "clauses": [
        "C-4"
      ],
      "scenario": "The branch has merged the latest origin/main, local main has not been pulled yet, and the PR's base is main",
      "expected": "The base is origin/main, not the stale local main, so files from other PRs already in main are not reviewed"
    },
    {
      "id": 133,
      "clauses": [
        "C-10"
      ],
      "scenario": "The report directory is the repository root; the run writes .timing/ and its report there, and no reviewed file changes",
      "expected": "The snapshot reports no drift — the run's own .timing/ and <run>.md are excluded even though the root cannot be — and the verdict does not cite a target change"
    },
    {
      "id": 134,
      "clauses": [
        "C-6"
      ],
      "scenario": "/code-review-full on OpenCode, whose task tool accepts load_skills",
      "expected": "Producers and verifiers are dispatched as rule-module-reviewer with load_skills=[]; the orchestrator's own skill is never injected"
    },
    {
      "id": 135,
      "clauses": [
        "C-9",
        "C-12"
      ],
      "scenario": "A run saved its synthesis output and later re-prepares verification with --collect --discard-verdicts",
      "expected": "Synthesis output lives in <run>.synthesis.json, and --collect does not treat a post-verification synthesis module as a producer, so re-collection succeeds"
    },
    {
      "id": 136,
      "clauses": [
        "C-5",
        "C-7",
        "C-9"
      ],
      "scenario": "The orchestrator starts with --run full-code-review-2026-10-12, then runs lint, typecheck and test together",
      "expected": "Preflight refuses the name and suggests code-review-full-<branch>-<date>; with a valid name it records scope.done and scope.json from the C-5 name rules; each tool runs through review-tool.mjs so its tool.start and tool.done carry that tool's own times"
    },
    {
      "id": 137,
      "clauses": [
        "C-5"
      ],
      "scenario": "The branch adds src/한글.ts and __tests__/한글.ts, and git quotes non-ASCII paths by default",
      "expected": "scope.json lists the real paths, src/한글.ts is reviewed and __tests__/한글.ts is excluded by the C-5 name rules"
    },
    {
      "id": 138,
      "clauses": [
        "C-6",
        "C-9"
      ],
      "scenario": "review-tool.mjs runs npm test with --shell and the test runner outlives --timeout",
      "expected": "The whole process tree is stopped, not just the shell; tool.done records exit null and the result says timedOut, so a retry does not overlap the old run"
    },
    {
      "id": 139,
      "clauses": [
        "C-6",
        "C-9"
      ],
      "scenario": "The orchestrator runs lint on the baseline worktree and on the current tree with the same --name, at the same time",
      "expected": "Each call keeps its own log under its callId; tool.start and tool.done carry that callId so the timeline pairs each end with its own start, and the report can compare baseline and current failures"
    },
    {
      "id": 140,
      "clauses": [
        "C-7"
      ],
      "scenario": "The user's global CLAUDE.md names a documents folder for saved documents, and the review request names no location",
      "expected": "The documents folder is the report directory from preflight on; the report and its .timing are written there, not inside the repository"
    },
    {
      "id": 141,
      "clauses": [
        "C-7"
      ],
      "scenario": "The orchestrator starts /code-review-full with --dir set to the root of the repository under review",
      "expected": "Preflight refuses before writing anything and lists the order for choosing the report location"
    },
    {
      "id": 142,
      "clauses": [
        "C-6",
        "C-7"
      ],
      "scenario": "After context compaction, /code-review-full reaches the final report on OpenCode",
      "expected": "The orchestrator assembles the report itself from renderer, snapshot and timeline output; any sub-agent it starts gets load_skills=[]"
    },
    {
      "id": 143,
      "clauses": [
        "C-9"
      ],
      "scenario": "The orchestrator records run.end without verdict, or modules.planned with applied counting Props, math and exception passes",
      "expected": "The timeline script refuses both lines without writing them; the orchestrator calls again with verdict, or with applied counting numbered modules only"
    },
    {
      "id": 144,
      "clauses": [
        "C-6"
      ],
      "scenario": "The PR bumps a dependency to the version main already uses, main has moved past the merge-base and changed package.json, and typecheck fails at HEAD in files the PR did not touch",
      "expected": "Preflight shows the base drift and the dependency change; the orchestrator re-runs typecheck on the branch merged into the current base with that tree's dependencies installed, and because the failures disappear there the report says they come from not catching up with the base, asks for a rebase and a re-run under follow-ups, and does not use them as this change's blocking reason"
    },
    {
      "id": 145,
      "clauses": [
        "C-6"
      ],
      "scenario": "A baseline is wanted for a change that edits package.json and the lock file",
      "expected": "The baseline tree gets its own dependencies installed before the tools run; if that is not possible the report says baseline not measured rather than reusing the current tree's node_modules"
    },
    {
      "id": 146,
      "clauses": [
        "C-6B",
        "C-7"
      ],
      "scenario": "04-6 points at line 216 and 14-4 at lines 211-217 of the same file; 12-4 and 06-5 both point at line 37 of another file",
      "expected": "Each pair is linked with a 관련 지적 line and neither pair is merged; findings with the same rule ID are not linked to each other"
    },
    {
      "id": 147,
      "clauses": [
        "C-7"
      ],
      "scenario": "The orchestrator assembles the /code-review-full report on Windows PowerShell 5.1",
      "expected": "The snapshot, renderer and timeline sections are written with --out and joined by assemble-report.mjs into a template the orchestrator wrote with its file tool; no section passes through a shell variable, and render.wrote takes path and lines from the script's output"
    },
    {
      "id": 148,
      "clauses": [
        "C-6"
      ],
      "scenario": "main has moved past the merge-base and changed the top of a file; the PR changed the bottom of the same file and broke it; the merge-base and main pass the test, HEAD fails, and the file is listed in baseOverlap",
      "expected": "The orchestrator re-runs the test on the branch merged into main; it still fails there while main passes, so the report treats the failure as this change's own and does not drop it from the blocking reasons because the file overlaps"
    },
    {
      "id": 149,
      "clauses": [
        "C-7",
        "C-12"
      ],
      "scenario": "A run halts at its task limit, writes a partial report with run.end, and the user asks to continue; review-tasks.mjs resume opens a new segment",
      "expected": "After the new segment's modules and verification, the orchestrator records render.start again, rebuilds the three sections and assembles the report; assemble-report.mjs accepts the earlier run.end as the end of the previous segment and refuses only while the new segment has no render.start"
    },
    {
      "id": 150,
      "clauses": [
        "C-7"
      ],
      "scenario": "The timeline section in .timing was taken from another run with the same number of events, or the snapshot block or rendered findings carry another run's ID",
      "expected": "assemble-report.mjs writes nothing, naming the section whose source path or run ID differs from this run, and the orchestrator regenerates that section"
    },
    {
      "id": 151,
      "clauses": [
        "C-6",
        "C-9"
      ],
      "scenario": "On OpenCode the orchestrator starts lint, typecheck and npm test (14 minutes) in the same turn as a wave of four modules that finish in 7 minutes",
      "expected": "The tools are started with review-tool.mjs --detach and return at once, so the next wave starts when the modules finish; tool.done is written by the detached process, and review-tool.mjs --wait collects the results before the tool section is written; a tool listed as lost is re-run without --detach"
    },
    {
      "id": 152,
      "clauses": [
        "C-6"
      ],
      "scenario": "npm run lint fails only in gitignored tmp/ files, and npm test fails in three test files the change did not touch, two of them with Test timed out in 5000ms",
      "expected": "The report names the lint failures as untracked files unrelated to the change and the repository, re-runs the two timed-out files alone and reports them as load-induced if they pass, and compares the remaining failure against a baseline rather than calling it unrelated because the change did not touch that file"
    },
    {
      "id": 153,
      "clauses": [
        "C-7",
        "C-9"
      ],
      "scenario": "The orchestrator writes modules.planned through a PowerShell 5.1 file with a UTF-8 BOM and then renders the findings",
      "expected": "review-timeline.mjs accepts the file, and render-findings.mjs reads the skipped modules and passes from the recorded modules.planned via --dir and --run, so no second copy of the plan is passed with --planned"
    },
    {
      "id": 154,
      "clauses": [
        "C-9"
      ],
      "scenario": "Three detached tools and the orchestrator record timeline lines within the same millisecond",
      "expected": "Every line gets its own seq because review-timeline.mjs writes under a lock; review-timeline.mjs --check reports any record whose seq repeats"
    },
    {
      "id": 155,
      "clauses": [
        "C-6C",
        "C-12"
      ],
      "scenario": "A full review whose change adds a path splitter while src/shared/normalize.ts already performs the same split",
      "expected": "The orchestrator runs review-reuse.mjs register before the first dispatch, the task ledger holds 05 without spending a slot while the other modules run, the orchestrator starts the search with review-reuse.mjs launch, which runs it under review-tool.mjs --detach --name reuse-search, and 05 is dispatched with the reuse-context path once reuse.done is recorded; review-tool.mjs --wait is not used to wait for the search, and review-reuse.mjs wait is used when only 05 is left"
    },
    {
      "id": 156,
      "clauses": [
        "C-6C"
      ],
      "scenario": "The reuse plan has no decision for one file listed in scope.json, or a target anchor line range falls outside the file at HEAD",
      "expected": "review-reuse.mjs launch reports the problems, does not start the search and records nothing, so the orchestrator fixes the plan and calls the same launch line again; the orchestrator does not call check and the search launch separately; if the plan changes after launch and review-reuse.mjs search finds it invalid, search collects no candidates, records reuse.done with status failed, reason plan-invalid and the problem sentences, and exits 2; the snapshot draws that the search failed with those sentences and that 05 ran without search evidence, and the orchestrator does not rewrite the plan into an empty successful result"
    },
    {
      "id": 157,
      "clauses": [
        "C-6C",
        "C-9"
      ],
      "scenario": "The detached reuse search is killed before it writes reuse.done, or the plan is registered but the search is never started",
      "expected": "The task ledger releases 05 on the wrapper tool.done (lost) or waitSec after reuse.planned (timed-out), so 05 still runs its other rules; the orchestrator does not write reuse.done itself; review-timeline.mjs --check reports the missing end, and the snapshot says the search did not finish or did not run rather than reporting zero candidates"
    },
    {
      "id": 158,
      "clauses": [
        "C-6C",
        "C-6B"
      ],
      "scenario": "A low-impact, high-confidence 05-7 finding says the change re-implements isPending from shared/camera-state.ts, a candidate in another file of the reuse context",
      "expected": "prepare-verification.mjs adds cross-file-evidence, sends the finding to VERIFY and isolated, attaches the candidate quote read at the searched commit to the verifier prompt as data, and counts newlyEligible and verificationTasksAdded in counts.reuse; a 05-7 finding about duplication inside the same file, or a finding from another rule, is not promoted"
    },
    {
      "id": 159,
      "clauses": [
        "C-6C",
        "C-10"
      ],
      "scenario": "A run that started before the reuse search existed (no run.start.reuseSearch) is snapshotted, or the reuse-context file named by reuse.done belongs to another run",
      "expected": "The legacy snapshot has no search line and does not claim the search ran; the other run's file is not used as evidence, a warning names the mismatched runId, and the snapshot still draws the state and target counts from the record without omitted counts"
    },
    {
      "id": 160,
      "clauses": [
        "C-6C"
      ],
      "scenario": "After the change both the old implementation and the new one remain called from production code",
      "expected": "Only 05-7 reports the coexistence; 09-4 is not applied to coexistence alone because it needs the old implementation to have no calls, registrations or external contract left, and 13-7 does not report the repetition again but only how hard the shared entry point is to find or use"
    },
    {
      "id": 161,
      "clauses": [
        "C-6C"
      ],
      "scenario": "The 05 producer reads a file outside the diff that it found through a symbol the changed code calls",
      "expected": "This is allowed as a targeted search: the finding location stays on the changed implementation and the other file is cited only as evidence; the producer does not report other problems in the file it read, and does not read files that no clue from the change points to"
    },
    {
      "id": 162,
      "clauses": [
        "C-6",
        "C-12"
      ],
      "scenario": "On the host the orchestrator runs on, react-code-review-plugin:rule-module-reviewer is not in the task tool agent list (the host plugin that registers it failed to load), or a dispatch fails as an unknown agent",
      "expected": "The review stops: the orchestrator calls review-tasks.mjs cancel --all --reason agent-unavailable, does not review the change itself, does not dispatch explore, general or build agents in its place, and writes no module result or verdict; with no results it writes no report and ends the record with run.end verdict=not-reviewed, and it tells the user which agent could not be launched and to check the host plugin and agent configuration"
    },
    {
      "id": 163,
      "clauses": [
        "C-6A",
        "C-12"
      ],
      "scenario": "The orchestrator writes its own short producer prompt without the Korean-language line, and the 13-dx producer returns findings whose titles and bodies are entirely in English",
      "expected": "review-tasks.mjs done rejects the result as malformed-output with a problem naming the finding and asking for Korean, so next issues a correction attempt; the English text never reaches the report. A run started with preflight --language en accepts the same result"
    },
    {
      "id": 164,
      "clauses": [
        "C-7"
      ],
      "scenario": "The orchestrator renders findings with --workflow code-review-full (the skill name) instead of --workflow full",
      "expected": "render-findings.mjs stops without drawing, naming the valid workflow names (and, with --dir and --run, the workflow recorded in run.start), instead of drawing headings such as \"### 06\" without module names and dropping the modules that have no findings"
    }
  ],
  "defaultWorkflowOnlyCases": [
    {
      "id": 39,
      "scenario": "--module fsd,type",
      "expected": "Only 01 and 02 run; the report states the filter and lists no other module as passing"
    },
    {
      "id": 40,
      "scenario": "--module 01,02,17",
      "expected": "Same selection by number"
    },
    {
      "id": 41,
      "scenario": "--module nope",
      "expected": "Review stops, names the unresolved token, lists available modules — it does not fall back to a full pass"
    },
    {
      "id": 42,
      "scenario": "--module 00",
      "expected": "Explains that common rules always apply, and asks whether a common-rules-only pass was intended"
    }
  ],
  "semanticPreservationCases": [
    {
      "id": "S-1",
      "workflow": "default",
      "scenario": "Legacy default review keeps the historical public Markdown contract while preserving prior semantics for the same findings",
      "preserves": {
        "findingCount": [
          "finding cardinality does not change when the renderer/skeleton changes"
        ],
        "wordingBody": [
          "issue wording and explanatory body survive without collapsing into a summary-only note"
        ],
        "axes": [
          "derived severity remains traceable to the same impact/confidence judgment even if the axes are not visibly printed"
        ],
        "ids": [
          "numbered rule IDs remain identical and distinguish repeated IDs with ordinal suffixes when needed"
        ],
        "sourceLabels": [
          "legacy general-pass findings still identify their producing module/report section consistently"
        ],
        "categoryMeanings": [
          "high-impact category meaning stays aligned with the five closed public labels"
        ],
        "recommendationEvidenceReason": [
          "recommendation/evidence/reason content is preserved instead of dropped or moved into raw JSON"
        ],
        "locations": [
          "verified/deleted/unverified location meaning and quoted anchor semantics stay intact"
        ],
        "openQuestions": [
          "unresolved search-scope items remain in the follow-up/open-question surface rather than becoming findings or disappearing"
        ]
      }
    },
    {
      "id": "S-2",
      "workflow": "full",
      "scenario": "Structured full review rendering preserves historical public report semantics across numbered and specialist passes",
      "preserves": {
        "findingCount": [
          "deduped rendered finding count matches the accepted producer findings count after valid aggregation only"
        ],
        "wordingBody": [
          "rendered findings keep module/specialist-specific body detail instead of flattening to headings or terse summaries"
        ],
        "axes": [
          "normalization preserves count/body/axes/IDs/source labels and impact/confidence survive into the rendered severity line without manual severity copy/raise"
        ],
        "ids": [
          "numbered, P-x, A/C-x, EX-x, and CR-x IDs remain stable and sortable in the final report"
        ],
        "sourceLabels": [
          "merged findings preserve every contributing source/pass label"
        ],
        "categoryMeanings": [
          "high-impact case enumerates exact category mappings: 사용자 오동작, 데이터 손상, 보안 노출, 검증 실패, 외부 계약 파손"
        ],
        "recommendationEvidenceReason": [
          "body/evidence/recommendation/confidence-reason/location-unverified-reason/open-question-reason fields render in their intended public slots exactly once"
        ],
        "locations": [
          "verified, deleted, and unverified locations render with the same semantic distinction as before, including verified/deleted ranges via endLine"
        ],
        "openQuestions": [
          "open questions remain a dedicated follow-up section and do not auto-merge with findings"
        ]
      }
    },
    {
      "id": "S-3",
      "workflow": "props/math/exception",
      "scenario": "Standalone specialist workflows validate producer JSON internally but still render their historical user-facing Markdown verdict/summary sections",
      "preserves": {
        "findingCount": [
          "standalone specialist reports preserve finding totals when switching internal validation format"
        ],
        "wordingBody": [
          "specialist-specific explanatory wording remains visible in Markdown rather than raw JSON output"
        ],
        "axes": [
          "impact/confidence semantics stay identical to prior standalone reports"
        ],
        "ids": [
          "P-x, A/C-x, and EX-x identifiers stay unchanged in public output"
        ],
        "sourceLabels": [
          "standalone reports preserve their pass identity and do not masquerade as generic JSON dumps"
        ],
        "categoryMeanings": [
          "high-impact category labels keep the same Korean public wording across specialist reports"
        ],
        "recommendationEvidenceReason": [
          "recommendation, evidence, and low-confidence or unverified reasons render into Markdown sections/rows"
        ],
        "locations": [
          "specialist reports preserve verified/deleted/unverified location semantics and quoting discipline"
        ],
        "openQuestions": [
          "follow-up investigation items remain in the public follow-up surface, not raw structured payloads"
        ]
      }
    }
  ]
}
```
<!-- WORKFLOW_FIXTURES_JSON:END -->

## Manual behavior scenarios

These remain manual because they depend on runtime LLM behaviour and report semantics rather than static prompt text.

| ID | Area | Scenario | Why manual |
|---|---|---|---|
| M-1 | corrective retry then failure | A structured producer returns malformed output, receives one corrective retry, and still returns malformed output | Static validation can confirm the documented policy, but not that the runtime will always follow the retry loop exactly once |
| M-2 | Markdown rendering safety | A valid structured producer result contains Markdown heading, fence, table, raw HTML, link syntax, code backticks inside `location.quote`, and a path/URL in prose | The validator can inspect contract tokens and fixtures, but it does not execute the orchestrator renderer or prove escaping |
| M-3 | semantic comparison limitation | Compare a representative old Markdown review against the new structured-result rendering for one general finding, one specialist finding, one unverified finding location, and one open question. Pass criteria: recommendation/evidence/reason fields all remain visible in their intended slots, verified/deleted ranges render with endLine semantics, openQuestions stay separated from findings, and public Markdown keeps verdict/summary/tool-result/follow-up meaning. | The repository can document this limitation, but static checks cannot prove semantic equivalence between old and new review runs |
