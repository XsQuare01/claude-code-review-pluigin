import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import { buildBundles, candidatesFromLocations, candidatesFromResults, checkLocation, collectBlobs, computeOwnerCollisions, crossFileEvidenceOf, decideEligibility, normalizeForCompare, prepareVerification, resolveWithinRoot, reuseContextOf, routeCandidate, verifyDirOf } from '../scripts/prepare-verification.mjs'
import { renderFinding } from '../scripts/render-findings.mjs'
import { buildTaskPrompt, planVerifierTasks } from '../scripts/lib/verifier-tasks.mjs'

// ------------------------------------------------------------- normalization

test('normalizeForCompare trims the ends and normalizes line endings', () => {
  assert.equal(normalizeForCompare('  if (pending) return\r\n'), 'if (pending) return')
})

test('normalizeForCompare preserves internal whitespace', () => {
  assert.notEqual(normalizeForCompare('const a = "x  y"'), normalizeForCompare('const a = "x y"'))
})

test('normalizeForCompare strips a leading BOM', () => {
  assert.equal(normalizeForCompare('﻿import x from "y"'), 'import x from "y"')
})

// ------------------------------------------------------------ location check

const blobs = {
  head: {
    'src/hooks/use-camera.ts': 'const a = 1\nif (pending) return\nconst b = 2\n',
    'src/wide.ts': 'first\nsecond\n',
  },
  base: {
    'src/features/chat/use-room.ts': 'a\nb\nreturn () => subscription.unsubscribe()\n',
  },
}

test('verified location whose quote matches the HEAD line is location-ok', () => {
  const result = checkLocation({ kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' }, blobs)
  assert.equal(result.status, 'location-ok')
})

test('verified location whose quote differs from the HEAD line is location-mismatch', () => {
  const result = checkLocation({ kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (busy) return' }, blobs)
  assert.equal(result.status, 'location-mismatch')
  assert.equal(result.observed, 'if (pending) return')
})

test('verified location past the end of the file is location-mismatch', () => {
  const result = checkLocation({ kind: 'verified', path: 'src/wide.ts', line: 99, quote: 'first' }, blobs)
  assert.equal(result.status, 'location-mismatch')
})

test('a path that is absent from the blob set is location-unresolvable', () => {
  const result = checkLocation({ kind: 'verified', path: 'src/gone.ts', line: 1, quote: 'x' }, blobs)
  assert.equal(result.status, 'location-unresolvable')
})

test('deleted location is compared against the MERGE_BASE blob, not HEAD', () => {
  const result = checkLocation(
    { kind: 'deleted', path: 'src/features/chat/use-room.ts', lineBefore: 3, quote: 'return () => subscription.unsubscribe()' },
    blobs,
  )
  assert.equal(result.status, 'location-ok')
})

test('a multi-line span is compared across the whole range', () => {
  const result = checkLocation(
    { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 1, endLine: 2, quote: 'const a = 1\nif (pending) return' },
    blobs,
  )
  assert.equal(result.status, 'location-ok')
})

// 2026-12-24 실행: 34~56행을 짚고 34행을 인용한 지적이 「위치 확인 실패」로 나왔다. 리뷰어 지시문은 한 줄 인용을 시킨다.
test('범위의 첫 줄부터 차례로 맞는 인용은 맞는 위치다 — 가운데나 끝 줄만 인용하면 불일치다', () => {
  const at = quote => checkLocation({ kind: 'verified', path: 'src/hooks/use-camera.ts', line: 1, endLine: 3, quote }, blobs).status
  assert.equal(at('const a = 1'), 'location-ok')
  assert.equal(at('const a = 1\nif (pending) return'), 'location-ok')
  assert.equal(at('if (pending) return'), 'location-mismatch')
  assert.equal(at('const a = 1\nif (busy) return'), 'location-mismatch')
  assert.equal(at('const a'), 'location-mismatch')
  assert.equal(at(''), 'location-mismatch')
  // 범위 끝이 파일 밖이면 첫 줄이 맞아도 틀린 위치다
  assert.equal(checkLocation({ kind: 'verified', path: 'src/wide.ts', line: 1, endLine: 99, quote: 'first' }, blobs).status, 'location-mismatch')
})

test('unverified location is not compared', () => {
  const result = checkLocation({ kind: 'unverified', reason: '확인하지 못했습니다' }, blobs)
  assert.equal(result.status, 'not-applicable')
})

// ----------------------------------------------------------- owner collision

test('two rules anchored on the same normalized location collide', () => {
  const collisions = computeOwnerCollisions([
    { candidateId: 'a', ruleId: '17-3', location: { kind: 'verified', path: 'src/x.ts', line: 10, quote: 'q' } },
    { candidateId: 'b', ruleId: 'EX-4', location: { kind: 'verified', path: 'src/x.ts', line: 10, quote: 'q' } },
  ])
  assert.deepEqual([...collisions].sort(), ['a', 'b'])
})

test('the same rule reported twice at one location is not an owner collision', () => {
  const collisions = computeOwnerCollisions([
    { candidateId: 'a', ruleId: '17-3', location: { kind: 'verified', path: 'src/x.ts', line: 10, quote: 'q' } },
    { candidateId: 'b', ruleId: '17-3', location: { kind: 'verified', path: 'src/x.ts', line: 10, quote: 'q' } },
  ])
  assert.equal(collisions.size, 0)
})

// -------------------------------------------------------------- eligibility

const verifiedLocation = { kind: 'verified', path: 'src/x.ts', line: 10, quote: 'q' }
const settled = { locationCheck: 'location-ok', ownerCollision: false }

test('a high-impact candidate is eligible', () => {
  const decision = decideEligibility({ candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: verifiedLocation }, ...settled })
  assert.equal(decision.eligibility, 'VERIFY')
})

test('a low-confidence candidate is eligible', () => {
  const decision = decideEligibility({ candidate: { impact: 'low', confidence: 'low', location: verifiedLocation }, ...settled })
  assert.equal(decision.eligibility, 'VERIFY')
})

test('an unverified location makes a candidate eligible', () => {
  const decision = decideEligibility({ candidate: { impact: 'low', confidence: 'high', location: { kind: 'unverified', reason: 'r' } }, ...settled })
  assert.equal(decision.eligibility, 'VERIFY')
})

test('a location mismatch makes a candidate eligible', () => {
  const decision = decideEligibility({ candidate: { impact: 'low', confidence: 'high', location: verifiedLocation }, locationCheck: 'location-mismatch', ownerCollision: false })
  assert.equal(decision.eligibility, 'VERIFY')
})

test('an owner collision makes a candidate eligible', () => {
  const decision = decideEligibility({ candidate: { impact: 'low', confidence: 'high', location: verifiedLocation }, locationCheck: 'location-ok', ownerCollision: true })
  assert.equal(decision.eligibility, 'VERIFY')
})

test('a settled low-impact high-confidence candidate is not eligible', () => {
  const decision = decideEligibility({ candidate: { impact: 'low', confidence: 'high', location: verifiedLocation }, ...settled })
  assert.equal(decision.eligibility, 'SKIP-VERIFY')
})

test('eligibility is deterministic — the same input yields the same decision', () => {
  const input = { candidate: { impact: 'low', confidence: 'high', location: verifiedLocation }, ...settled }
  const first = decideEligibility(input)
  assert.equal(first.eligibility, 'SKIP-VERIFY')
  assert.deepEqual(first, decideEligibility(input))
})

// ----------------------------------------------------------------- routing

test('a settled verified candidate routes to a bundle', () => {
  const route = routeCandidate({ candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: verifiedLocation }, ...settled })
  assert.equal(route.route, 'bundle')
})

test('a deleted location is promoted to isolated verification', () => {
  const route = routeCandidate({ candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: { kind: 'deleted', path: 'src/x.ts', lineBefore: 3, quote: 'q' } }, ...settled })
  assert.equal(route.route, 'isolated')
})

test('an unverified location is promoted to isolated verification', () => {
  const route = routeCandidate({ candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: { kind: 'unverified', reason: 'r' } }, ...settled })
  assert.equal(route.route, 'isolated')
})

test('a security-exposure candidate is promoted to isolated verification', () => {
  const route = routeCandidate({ candidate: { impact: 'high', confidence: 'high', category: 'security-exposure', location: verifiedLocation }, ...settled })
  assert.equal(route.route, 'isolated')
})

test('an owner collision is promoted to isolated verification', () => {
  const route = routeCandidate({ candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: verifiedLocation }, locationCheck: 'location-ok', ownerCollision: true })
  assert.equal(route.route, 'isolated')
})

test('a location mismatch is promoted to isolated verification', () => {
  const route = routeCandidate({ candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: verifiedLocation }, locationCheck: 'location-mismatch', ownerCollision: false })
  assert.equal(route.route, 'isolated')
})

// ----------------------------------------------------------- --verify exhaustive
//
// The README and the skill promise `exhaustive`: every candidate is a verification
// target. Verifier prompts are written by this script now, so a mode the script does
// not route is a mode nobody can run — the orchestrator has no prompt to hand over.

test('exhaustive makes a settled candidate eligible and says why', () => {
  const input = { candidate: { impact: 'low', confidence: 'high', location: verifiedLocation }, ...settled }
  assert.deepEqual(decideEligibility(input, { exhaustive: true }), { eligibility: 'VERIFY', reasons: ['exhaustive'] })
})

test('exhaustive keeps the reasons a candidate already had', () => {
  const input = { candidate: { impact: 'high', confidence: 'high', category: 'user-malfunction', location: verifiedLocation }, ...settled }
  assert.deepEqual(decideEligibility(input, { exhaustive: true }).reasons, ['impact-high'])
})

test('exhaustive still isolates what the anchor file cannot settle', () => {
  const input = { candidate: { impact: 'low', confidence: 'high', location: { kind: 'deleted', path: 'src/x.ts', lineBefore: 3, quote: 'q' } }, ...settled }
  assert.equal(routeCandidate(input).route, 'none')
  assert.equal(routeCandidate(input, { exhaustive: true }).route, 'isolated')
})

test('exhaustive counts every candidate as a verification target', () => {
  const candidates = [
    { candidateId: 'a#1', ruleId: '01-1', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' } },
    { candidateId: 'b#1', ruleId: '01-2', impact: 'high', confidence: 'high', category: 'user-malfunction', location: { kind: 'verified', path: 'src/wide.ts', line: 1, quote: 'first' } },
  ]
  const selective = prepareVerification(candidates, blobs)
  const exhaustive = prepareVerification(candidates, blobs, { exhaustive: true })
  assert.equal(selective.counts.skipVerify, 1)
  assert.equal(exhaustive.counts.verify, 2)
  assert.equal(exhaustive.counts.skipVerify, 0)
  assert.equal(exhaustive.counts.bundle + exhaustive.counts.isolated, 2)
})

// ------------------------------------------------------- verifier prompt directory

test('the verifier prompt directory resolves inside .timing', () => {
  const base = resolve('reports')
  assert.equal(verifyDirOf(base, 'code-review-full-x').path, resolve(base, '.timing', 'code-review-full-x.verify'))
})

test('a run name that resolves outside .timing is refused before anything is wiped', { skip: process.platform !== 'win32' && 'drive-relative names exist only on Windows' }, () => {
  // No separator, yet resolve() puts `D:evil.verify` on another drive. The directory is
  // removed recursively before it is rebuilt, so the check has to come first.
  const outcome = verifyDirOf(resolve('reports'), 'D:evil')
  assert.equal(outcome.path, undefined)
  assert.match(outcome.error, /\.timing/)
})

// ----------------------------------------------------------------- bundling

test('bundles group eligible candidates by anchor file', () => {
  const bundles = buildBundles([
    { candidateId: 'a', route: 'bundle', location: { kind: 'verified', path: 'src/x.ts', line: 1, quote: 'q' } },
    { candidateId: 'b', route: 'bundle', location: { kind: 'verified', path: 'src/x.ts', line: 9, quote: 'q' } },
    { candidateId: 'c', route: 'bundle', location: { kind: 'verified', path: 'src/y.ts', line: 1, quote: 'q' } },
  ])
  assert.equal(bundles.length, 2)
  assert.deepEqual(bundles.find(b => b.anchorPath === 'src/x.ts').candidateIds, ['a', 'b'])
})

test('a file with no bundle-routed candidate produces no bundle', () => {
  const bundles = buildBundles([
    { candidateId: 'a', route: 'isolated', location: { kind: 'verified', path: 'src/x.ts', line: 1, quote: 'q' } },
  ])
  assert.deepEqual(bundles, [])
})

// ------------------------------------------------------- composed preparation

test('prepareVerification reports counts that reconcile with the candidate total', () => {
  const result = prepareVerification(
    [
      { candidateId: 'a', ruleId: '17-3', impact: 'high', confidence: 'high', category: 'user-malfunction', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' } },
      { candidateId: 'b', ruleId: '05-4', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 1, quote: 'const a = 1' } },
      { candidateId: 'c', ruleId: '20-4', impact: 'low', confidence: 'low', location: { kind: 'deleted', path: 'src/features/chat/use-room.ts', lineBefore: 3, quote: 'return () => subscription.unsubscribe()' } },
    ],
    blobs,
  )
  assert.equal(result.counts.total, 3)
  assert.equal(result.counts.verify + result.counts.skipVerify, result.counts.total)
  assert.equal(result.counts.bundle + result.counts.isolated, result.counts.verify)
})

test('prepareVerification counts a settled low-impact candidate as skipped, not verified', () => {
  const result = prepareVerification(
    [{ candidateId: 'b', ruleId: '05-4', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 1, quote: 'const a = 1' } }],
    blobs,
  )
  assert.equal(result.counts.verify, 0)
  assert.equal(result.counts.skipVerify, 1)
})

test('prepareVerification carries the per-candidate decision alongside the counts', () => {
  const result = prepareVerification(
    [{ candidateId: 'a', ruleId: '17-3', impact: 'high', confidence: 'high', category: 'security-exposure', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' } }],
    blobs,
  )
  const decision = result.candidates.find(entry => entry.candidateId === 'a')
  assert.equal(decision.eligibility, 'VERIFY')
  assert.equal(decision.route, 'isolated')
  assert.equal(decision.locationCheck, 'location-ok')
})

// ------------------------------------------- 같은 자리의 후보는 검증 작업 하나로
//
// 2026-11-10 full 실행은 검증 대상 13건 중 8건이 같은 줄을 다른 모듈도 짚었다는 이유(owner-collision)만으로 하나씩
// 따로 떴다. `erd.md:102` 한 줄에 셋, `useUpdateNode` 한 줄에 다섯이었다. 그 다섯은 같은 원인을 말했는데 따로 판정돼
// 높음 둘은 반박, 낮음 셋은 유지로 갈렸다. 같은 자리끼리는 검증자 하나가 함께 보고 후보마다 판정한다. 경로는 그대로
// isolated다 — 집계와 렌더러가 보는 값(`bundle + isolated = verify`)은 바뀌지 않는다.

const sameLine = { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' }

test('같은 줄을 짚은 다른 규칙의 후보는 검증 작업 하나로 묶는다 — 경로는 isolated 그대로', () => {
  const result = prepareVerification([
    { candidateId: '04-9#1', ruleId: '04-9', impact: 'high', confidence: 'high', category: 'user-malfunction', location: sameLine },
    { candidateId: '16-3#1', ruleId: '16-3', impact: 'low', confidence: 'high', location: sameLine },
    { candidateId: '19-5#1', ruleId: '19-5', impact: 'low', confidence: 'high', location: sameLine },
    { candidateId: '05-4#1', ruleId: '05-4', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 1, quote: 'const a = 1' } },
  ], blobs)
  assert.deepEqual(result.candidates.filter(entry => entry.eligibility === 'VERIFY').map(entry => [entry.candidateId, entry.route]),
    [['04-9#1', 'isolated'], ['16-3#1', 'isolated'], ['19-5#1', 'isolated']])
  assert.equal(result.counts.bundle + result.counts.isolated, result.counts.verify)
  assert.deepEqual(result.sameLocationGroups, [{ anchorPath: 'src/hooks/use-camera.ts', candidateIds: ['04-9#1', '16-3#1', '19-5#1'] }])
  const { tasks, promotions } = planVerifierTasks(result)
  assert.deepEqual(tasks.map(task => [task.taskId, task.kind, task.candidateIds, task.sameLocation]), [['isolated-same-1', 'isolated', ['04-9#1', '16-3#1', '19-5#1'], true]])
  assert.deepEqual(promotions, [])
})

test('다른 이유로도 따로 봐야 하는 후보는 묶지 않는다 — 남은 후보가 하나면 예전처럼 따로 뜬다', () => {
  const result = prepareVerification([
    { candidateId: 'EX-1#1', ruleId: 'EX-1', impact: 'high', confidence: 'high', category: 'security-exposure', location: sameLine },
    { candidateId: '16-3#1', ruleId: '16-3', impact: 'low', confidence: 'high', location: sameLine },
  ], blobs)
  assert.deepEqual(result.sameLocationGroups, [])
  const { tasks } = planVerifierTasks(result)
  assert.deepEqual(tasks.map(task => [task.taskId, task.candidateIds]), [['isolated-EX-1-1', ['EX-1#1']], ['isolated-16-3-1', ['16-3#1']]])
  assert.ok(tasks.every(task => !task.sameLocation))
})

test('같은 자리 작업의 프롬프트는 후보마다 판정하되, 같은 사실을 주장하면 같은 근거로 판정하라고 적는다', () => {
  const result = prepareVerification([
    { candidateId: '04-9#1', ruleId: '04-9', impact: 'high', confidence: 'high', category: 'user-malfunction', location: sameLine, content: { title: '캐시 미갱신', body: '본문' } },
    { candidateId: '16-3#1', ruleId: '16-3', impact: 'low', confidence: 'high', location: sameLine, content: { title: '캐시 미갱신', body: '본문' } },
  ], blobs)
  const [task] = planVerifierTasks(result).tasks
  const { prompt } = buildTaskPrompt({
    instructions: '지시', task, candidatesById: new Map(result.candidates.map(entry => [entry.candidateId, entry])), clauses: new Map(), mergeBase: 'm',
  })
  assert.match(prompt, /- 작업: `isolated-same-1` · isolated — 같은 줄을 짚은 다른 규칙의 후보 2개를 함께 본다/)
  assert.match(prompt, /후보마다 판정한다 — 합치지 않는다/)
  assert.match(prompt, /같은 실행 경로·같은 사실을 주장하는 후보는 같은 근거로 판정한다/)
})

// ------------------------------------------- producer results as direct input

const producerResults = [
  {
    schemaVersion: 1,
    findings: [
      { ruleId: '17-3', title: 'a', body: 'b', impact: 'high', category: 'user-malfunction', evidence: 'e', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' } },
      { ruleId: '17-3', title: 'c', body: 'd', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 1, quote: 'const a = 1' } },
    ],
    openQuestions: [],
  },
  {
    schemaVersion: 1,
    findings: [
      { ruleId: '05-4', title: 'e', body: 'f', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/wide.ts', line: 1, quote: 'first' } },
    ],
    openQuestions: [],
  },
]

test('candidatesFromResults flattens producer findings without needing a caller-supplied id', () => {
  const candidates = candidatesFromResults(producerResults)
  assert.equal(candidates.length, 3)
  assert.deepEqual(candidates.map(c => c.ruleId).sort(), ['05-4', '17-3', '17-3'])
})

test('candidate ids are ordinal within a rule id, so they trace back to the report', () => {
  const ids = candidatesFromResults(producerResults).map(c => c.candidateId).sort()
  assert.deepEqual(ids, ['05-4#1', '17-3#1', '17-3#2'])
})

test('candidate ids are stable across runs for the same input', () => {
  const first = candidatesFromResults(producerResults).map(c => c.candidateId)
  const again = candidatesFromResults(producerResults).map(c => c.candidateId)
  assert.equal(first.length, 3)
  assert.deepEqual(first, again)
})

test('candidate ids do not depend on the order producers happened to return in', () => {
  const forward = candidatesFromResults(producerResults)
  const reversed = candidatesFromResults([...producerResults].reverse())
  const key = list => list.map(c => `${c.candidateId}:${c.location.line}`).sort()
  assert.equal(forward.length, 3)
  assert.deepEqual(key(forward), key(reversed))
})

test('a finding with an unverified location still receives an id', () => {
  const candidates = candidatesFromResults([
    { schemaVersion: 1, findings: [{ ruleId: '09-1', title: 't', body: 'b', impact: 'low', confidence: 'low', reason: 'r', location: { kind: 'unverified', reason: 'not found' } }], openQuestions: [] },
  ])
  assert.equal(candidates[0].candidateId, '09-1#1')
})

test('prepareVerification accepts producer results directly and still reconciles', () => {
  const result = prepareVerification(candidatesFromResults(producerResults), blobs)
  assert.equal(result.counts.total, 3)
  assert.equal(result.counts.verify + result.counts.skipVerify, result.counts.total)
})

// -------------------------------------------------------------- blob sources

const readers = {
  working: path => (path === 'src/edited.ts' ? 'working tree line\n' : undefined),
  head: path => (path === 'src/edited.ts' ? 'committed line\n' : path === 'src/clean.ts' ? 'clean line\n' : undefined),
  base: path => (path === 'src/gone.ts' ? 'removed line\n' : undefined),
}

test('a verified location reads the working tree, which is what the producer read', () => {
  const collected = collectBlobs([{ location: { kind: 'verified', path: 'src/edited.ts', line: 1, quote: 'x' } }], readers)
  assert.equal(collected.head['src/edited.ts'], 'working tree line\n')
})

test('a verified location falls back to HEAD when the file is not in the working tree', () => {
  const collected = collectBlobs([{ location: { kind: 'verified', path: 'src/clean.ts', line: 1, quote: 'x' } }], readers)
  assert.equal(collected.head['src/clean.ts'], 'clean line\n')
})

test('a deleted location reads the merge base, not the working tree', () => {
  const collected = collectBlobs([{ location: { kind: 'deleted', path: 'src/gone.ts', lineBefore: 1, quote: 'x' } }], readers)
  assert.equal(collected.base['src/gone.ts'], 'removed line\n')
  assert.equal(collected.head['src/gone.ts'], undefined)
})

test('an uncommitted edit does not produce a false location mismatch', () => {
  const candidates = [{ candidateId: 'a#1', ruleId: 'a', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/edited.ts', line: 1, quote: 'working tree line' } }]
  const result = prepareVerification(candidates, collectBlobs(candidates, readers), { locationsOnly: true })
  assert.equal(result.candidates[0].locationCheck, 'location-ok')
})

// ------------------------------------------------------------- stable sorting

test('candidate ordering uses code points, so it does not shift with the machine locale', () => {
  const ids = candidatesFromResults([
    {
      schemaVersion: 1,
      openQuestions: [],
      findings: [
        { ruleId: '01-1', title: 't', body: 'b', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'a.ts', line: 1, quote: 'q' } },
        { ruleId: '01-1', title: 't', body: 'b', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'B.ts', line: 1, quote: 'q' } },
      ],
    },
  ])
  // 'B' (0x42) sorts before 'a' (0x61) by code point; most locales collate the other way.
  assert.deepEqual(ids.map(c => `${c.candidateId}:${c.location.path}`), ['01-1#1:B.ts', '01-1#2:a.ts'])
})

// ------------------------------------------------------------ locations only

test('prepareVerification in locations-only mode reports location checks without eligibility', () => {
  const result = prepareVerification(candidatesFromResults(producerResults), blobs, { locationsOnly: true })
  assert.equal(result.counts.total, 3)
  assert.equal(result.counts.locationOk + result.counts.locationMismatch + result.counts.locationUnresolvable, result.counts.total)
})

test('locations-only omits eligibility, routing and bundles so a report cannot imply a verify pass ran', () => {
  const result = prepareVerification(candidatesFromResults(producerResults), blobs, { locationsOnly: true })
  assert.equal(result.bundles, undefined)
  assert.equal(result.counts.verify, undefined)
  assert.equal(result.counts.bundle, undefined)
  for (const candidate of result.candidates) {
    assert.equal(candidate.eligibility, undefined)
    assert.equal(candidate.route, undefined)
    assert.ok(candidate.locationCheck)
  }
})

test('locations-only still reports the mismatch so the renderer can fall back to 위치 미확인', () => {
  const result = prepareVerification(
    [{ candidateId: 'x#1', ruleId: '03-1', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'WRONG' } }],
    blobs,
    { locationsOnly: true },
  )
  assert.equal(result.candidates[0].locationCheck, 'location-mismatch')
  assert.equal(result.counts.locationMismatch, 1)
})

test('the default mode is unchanged and still reports eligibility', () => {
  const result = prepareVerification(candidatesFromResults(producerResults), blobs)
  assert.ok(result.bundles)
  assert.equal(typeof result.counts.verify, 'number')
})

// ---------------------------------------------------------- path containment

// Derived rather than written as a literal — a Windows path spelled inline invites an
// escaping mistake that makes every case fail for the wrong reason.
const ROOT = process.cwd()

test('a repo-relative source path resolves inside the root', () => {
  assert.ok(resolveWithinRoot('src/hooks/use-camera.ts', ROOT))
})

test('an absolute path is refused', () => {
  assert.equal(resolveWithinRoot(resolve(ROOT, 'src/x.ts'), ROOT), null)
  assert.equal(resolveWithinRoot('/etc/passwd', ROOT), null)
})

test('a parent traversal is refused', () => {
  assert.equal(resolveWithinRoot('../.claude/settings.json', ROOT), null)
})

test('a traversal buried mid-path is refused', () => {
  assert.equal(resolveWithinRoot('src/a/../../../outside.ts', ROOT), null)
})

test('the git directory is refused', () => {
  assert.equal(resolveWithinRoot('.git/config', ROOT), null)
  assert.equal(resolveWithinRoot('.git', ROOT), null)
})

test('a root written with forward slashes still contains its files', () => {
  // `git rev-parse --show-toplevel` prints `C:/…` on Windows while `resolve()` builds `C:\…`. Comparing the two
  // spellings refused every working-tree read, and callers silently fell back to the HEAD blob.
  const forward = ROOT.split('\\').join('/')
  assert.equal(resolveWithinRoot('src/x.ts', forward), resolve(ROOT, 'src/x.ts'))
})

test('a directory that merely starts with .git is still readable', () => {
  // .github is not .git — comparing string prefixes instead of path segments would refuse it.
  assert.ok(resolveWithinRoot('.github/workflows/validate.yml', ROOT))
})

test('a refused path yields location-unresolvable rather than reading the file', () => {
  const candidates = [{ candidateId: 'p#1', ruleId: 'x', impact: 'low', confidence: 'high', location: { kind: 'verified', path: '../secret.json', line: 1, quote: 'q' } }]
  const guarded = {
    working: path => (resolveWithinRoot(path, ROOT) ? 'readable\n' : undefined),
    head: () => undefined,
    base: () => undefined,
  }
  const result = prepareVerification(candidates, collectBlobs(candidates, guarded), { locationsOnly: true })
  assert.equal(result.candidates[0].locationCheck, 'location-unresolvable')
})

// ------------------------------------------------------------- id tie-break

const tiedResult = body => ({
  schemaVersion: 1,
  openQuestions: [],
  findings: [{ ruleId: '01-1', title: 't', body, impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'a.ts', line: 1, quote: `q-${body}` } }],
})

test('two findings that differ only below the title keep their ids when producer order flips', () => {
  const forward = candidatesFromResults([tiedResult('A'), tiedResult('B')])
  const reverse = candidatesFromResults([tiedResult('B'), tiedResult('A')])
  const pair = list => list.map(c => `${c.candidateId}:${c.location.quote}`).sort()
  assert.deepEqual(pair(forward), pair(reverse))
  assert.deepEqual(pair(forward), ['01-1#1:q-A', '01-1#2:q-B'])
})

test('all four location states account for the total', () => {
  const candidates = [
    { candidateId: 'a#1', ruleId: 'a', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' } },
    { candidateId: 'b#1', ruleId: 'b', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'WRONG' } },
    { candidateId: 'c#1', ruleId: 'c', impact: 'low', confidence: 'high', location: { kind: 'verified', path: 'src/gone.ts', line: 1, quote: 'q' } },
    { candidateId: 'd#1', ruleId: 'd', impact: 'low', confidence: 'low', location: { kind: 'unverified', reason: 'r' } },
  ]
  const { counts } = prepareVerification(candidates, blobs, { locationsOnly: true })
  assert.equal(counts.locationOk + counts.locationMismatch + counts.locationUnresolvable + counts.locationNotApplicable, counts.total)
  assert.equal(counts.locationNotApplicable, 1)
})

// ------------------------------------------------------- light location input

const manifest = [
  { ruleId: '03-1', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' },
  { ruleId: '03-1', path: 'src/hooks/use-camera.ts', line: 1, quote: 'const a = 1' },
  { ruleId: '09-4', path: 'src/wide.ts', line: 1, quote: 'first' },
]

test('candidatesFromLocations accepts the light manifest a consolidated pass can afford', () => {
  const candidates = candidatesFromLocations(manifest)
  assert.equal(candidates.length, 3)
  assert.deepEqual(candidates.map(c => c.candidateId).sort(), ['03-1#1', '03-1#2', '09-4#1'])
  assert.equal(candidates[0].location.kind, 'verified')
})

test('the light manifest checks locations exactly like a full producer result would', () => {
  const candidates = candidatesFromLocations(manifest)
  const { counts } = prepareVerification(candidates, blobs, { locationsOnly: true })
  assert.equal(counts.total, 3)
  assert.equal(counts.locationOk, 3)
})

test('a manifest row with a wrong quote is reported as a mismatch', () => {
  const candidates = candidatesFromLocations([{ ruleId: '03-1', path: 'src/hooks/use-camera.ts', line: 2, quote: 'WRONG' }])
  const { counts } = prepareVerification(candidates, blobs, { locationsOnly: true })
  assert.equal(counts.locationMismatch, 1)
})

test('a row missing its line or quote is dropped rather than checked as if complete', () => {
  // A dropped row must not silently become a passing check — the caller counts what came
  // back against what it sent, so a drop shows up as a count mismatch instead.
  const candidates = candidatesFromLocations([
    { ruleId: '03-1', path: 'src/x.ts' },
    { ruleId: '03-1', path: 'src/x.ts', line: 1, quote: 'q' },
  ])
  assert.equal(candidates.length, 1)
})

// ---------------------------------------------------- 렌더러로 가는 산문

// 산문이 버려지는 자리가 둘이었다. 후보를 만들 때 이미 떨어져서
// prepareVerification에는 도달조차 하지 않았고, 그래서 렌더 시점에 모델이
// producer 결과와 후보를 손으로 다시 맞춰야 했다.

const proseResult = {
  schemaVersion: 1,
  openQuestions: [],
  findings: [{
    ruleId: '04-3',
    title: '저장 실패 후 편집 상태가 복구되지 않는다',
    body: '본문입니다.',
    impact: 'high',
    confidence: 'high',
    category: 'data-loss',
    evidence: '근거입니다.',
    recommendation: '제안입니다.',
    location: { kind: 'unverified', reason: '경로를 확인하지 못했습니다.' },
  }],
}

test('candidatesFromResults는 산문을 content로 실어 보낸다', () => {
  const [candidate] = candidatesFromResults([proseResult])
  assert.deepEqual(candidate.content, {
    title: '저장 실패 후 편집 상태가 복구되지 않는다',
    body: '본문입니다.',
    evidence: '근거입니다.',
    recommendation: '제안입니다.',
  })
})

test('없는 선택 필드는 content에 키를 만들지 않는다', () => {
  const lean = { ...proseResult, findings: [{
    ruleId: '07-1', title: '제목', body: '본문', impact: 'low', confidence: 'high',
    location: { kind: 'unverified', reason: '사유' },
  }] }
  const [candidate] = candidatesFromResults([lean])
  assert.deepEqual(Object.keys(candidate.content).sort(), ['body', 'title'])
})

test('확신이 낮으면 reason을 content에 담는다', () => {
  const low = { ...proseResult, findings: [{
    ruleId: '07-1', title: '제목', body: '본문', impact: 'low', confidence: 'low',
    reason: '추정입니다.', location: { kind: 'unverified', reason: '사유' },
  }] }
  const [candidate] = candidatesFromResults([low])
  assert.equal(candidate.content.reason, '추정입니다.')
})

test('prepareVerification의 출력이 content를 그대로 통과시킨다', () => {
  const candidates = candidatesFromResults([proseResult])
  const { candidates: decided } = prepareVerification(candidates, { head: {}, base: {} })
  assert.equal(decided[0].content.title, '저장 실패 후 편집 상태가 복구되지 않는다')
  assert.equal(decided[0].impact, 'high', '최상위 축은 그대로 남는다')
  assert.equal(decided[0].content.impact, undefined, '축을 content에 복제하지 않는다')
})

// ---------------------------------------------------- dedup provenance 통과

// PR #85 리뷰 지적 3 — exactDedup은 병합된 finding의 seen.sources에 기여한
// 모든 source label을 보존하지만(prepare-verification-dedup.test.mjs), 그
// 값이 candidate까지 살아남는지는 다른 질문이다. candidatesFromResults가
// source/sources를 옮기지 않으면, 병합 판정은 옳아도 그 근거(누가 봤는지)는
// candidate에 도달하기 전에 사라진다.

const sourced = (source, over = {}) => ({
  ruleId: '04-3', title: '같은 결함', body: '같은 본문', impact: 'high', confidence: 'high',
  category: 'data-loss', location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'x' },
  source, ...over,
})

test('candidatesFromResults가 병합된 finding의 source/sources를 candidate에 싣는다', () => {
  const [candidate] = candidatesFromResults([{
    schemaVersion: 1, openQuestions: [],
    findings: [sourced('일반'), sourced('Props')],
  }])
  assert.equal(candidate.source, '일반', '최초 기여자의 source가 남아있어야 한다')
  assert.deepEqual(candidate.sources, ['일반', 'Props'], '기여한 모든 source label이 남아있어야 한다')
})

test('병합되지 않은 finding은 sources 없이 source만 갖는다', () => {
  const [candidate] = candidatesFromResults([{
    schemaVersion: 1, openQuestions: [], findings: [sourced('일반')],
  }])
  assert.equal(candidate.source, '일반')
  assert.equal(candidate.sources, undefined)
})

test('prepareVerification의 decided 출력이 memberInstanceIds·source·sources를 통과시킨다', () => {
  const candidates = candidatesFromResults([{
    schemaVersion: 1, openQuestions: [],
    findings: [sourced('일반'), sourced('Props')],
  }])
  const { candidates: decided } = prepareVerification(candidates, { head: {}, base: {} })
  assert.deepEqual(decided[0].memberInstanceIds, ['i1', 'i2'], '병합된 producer instance ID가 사라졌다')
  assert.equal(decided[0].source, '일반')
  assert.deepEqual(decided[0].sources, ['일반', 'Props'])
})

// -------------------------------------------------------- provenance envelope
//
// PR #85 리뷰(중요 1) — source/sources 배관은 위에서 이미 candidate까지
// 살아남는다는 것을 확인했다. 그런데 실제 실행에서 그 값을 채우는 경로가
// 없었다 — `findingsItem.allowed`(계약)는 producer finding에 `source`를
// 허용하지 않고, SKILL.md는 `results[]`를 producer JSON 그대로 넘기라고만
// 적었다. Controller ruling: source는 producer가 자기 입으로 말하지 않고
// 오케스트레이터가 붙인다. candidatesFromResults가 bare 결과 배열뿐 아니라
// `{ source, result }` envelope도 받아 그 source를 finding에 태그하는지 본다.

const bareResult = (over = {}) => ({
  schemaVersion: 1, openQuestions: [],
  findings: [{
    ruleId: '04-3', title: '같은 결함', body: '같은 본문', impact: 'high', confidence: 'high',
    category: 'data-loss', location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'x' },
  }],
  ...over,
})

test('envelope 형태 { source, result }에서 candidatesFromResults가 source를 채운다', () => {
  const [candidate] = candidatesFromResults([{ source: '01-fsd', result: bareResult() }])
  assert.equal(candidate.source, '01-fsd')
})

test('bare 결과 배열(하위 호환)에는 여전히 source가 없다', () => {
  const [candidate] = candidatesFromResults([bareResult()])
  assert.equal(candidate.source, undefined)
})

test('envelope 두 개가 같은 위치로 병합되면 둘의 source가 모두 sources에 남는다', () => {
  const [candidate] = candidatesFromResults([
    { source: '01-fsd', result: bareResult() },
    { source: '11-styling', result: bareResult() },
  ])
  assert.equal(candidate.source, '01-fsd', '최초 기여자의 source가 남아있어야 한다')
  assert.deepEqual(candidate.sources, ['01-fsd', '11-styling'])
})

test('envelope과 bare 결과가 섞여도 각자의 source 유무가 유지된다', () => {
  const [candidate] = candidatesFromResults([
    bareResult(),
    { source: 'props', result: bareResult() },
  ])
  // 첫 기여자(bare, source 없음)가 대표값을 갖고, 병합된 두 번째의 source만
  // sources에 실린다 — merge 판정 자체는 dedupKey(다른 로직)의 몫이라 이
  // 테스트는 그 판정을 재검증하지 않고 provenance 배관만 본다.
  assert.equal(candidate.source, undefined)
  assert.deepEqual(candidate.sources, ['props'])
})

// 리뷰가 요구한 end-to-end 확인 — envelope 입력이 candidatesFromResults →
// prepareVerification을 지나 render-findings의 renderFinding까지 실제로
// 도달해 `출처 패스` 줄로 그려지는지 본다. 배관 중간 단계 하나만 봐서는
// "다음 단계에서도 산다"고 말할 수 없다(이번 리뷰가 지적한 바로 그 결함 —
// 배관은 있었지만 아무도 채우지 않았다).
test('envelope이 candidatesFromResults → prepareVerification → renderFinding까지 출처 패스로 그려진다', () => {
  const candidates = candidatesFromResults([
    { source: '01-fsd', result: bareResult() },
    { source: '11-styling', result: bareResult() },
  ])
  const { candidates: decided } = prepareVerification(candidates, { head: {}, base: {} })
  const vocabulary = { categoryLabels: { 'data-loss': '데이터 손상·유실' }, crossVerification: { upheld: '유지' } }
  const md = renderFinding(decided[0], { label: '유지', vocabulary })
  assert.match(md, /^출처 패스: 01-fsd, 11-styling$/m)
})

// ------------------------------------------- 기존 구현 검색 근거(cross-file-evidence, C-6C)
//
// 다른 파일의 기존 구현과 견준 05-7 지적은 anchor 파일만으로 판정할 수 없다. 영향 낮음·확신 높음이라 검증을 건너뛰던
// 지적도 검증 대상으로, bundle이던 지적은 isolated로 보낸다. 검색 후보가 있다는 것만으로 승격하지 않는다 — 지적이
// 그 후보(다른 파일)를 실제로 가리킬 때만이다.

const REUSE_CONTEXT = {
  schemaVersion: 1, runId: 'r-1', searchId: 's1', head: 'h'.repeat(40), status: 'complete',
  targets: [{
    targetId: 't1', anchor: { path: 'src/hooks/use-camera.ts', startLine: 1, endLine: 3, quote: 'const a = 1\nif (pending) return\nconst b = 2' }, status: 'complete',
    candidates: [{ candidateId: 't1.c1', path: 'src/shared/camera-state.ts', startLine: 4, endLine: 6, quote: 'export const isPending = state =>\n  state.pending', sha256: 'x'.repeat(64), sourceRef: 'head', rev: 'h'.repeat(40), kind: 'production', existedAtMergeBase: true }],
  }],
}
const dup = extra => ({
  candidateId: 'd1', ruleId: '05-7', impact: 'low', confidence: 'high',
  location: { kind: 'verified', path: 'src/hooks/use-camera.ts', line: 2, quote: 'if (pending) return' },
  content: { title: '대기 판정 중복', body: '`shared/camera-state.ts`의 isPending과 같은 판정을 다시 구현했다', evidence: 'src/shared/camera-state.ts:4' },
  ...extra,
})

test('다른 파일의 기존 구현을 가리킨 05-7 지적은 cross-file-evidence로 검증 대상·isolated가 되고, 근거 원문을 싣는다', () => {
  const result = prepareVerification([dup()], blobs, { reuse: { context: REUSE_CONTEXT } })
  const entry = result.candidates[0]
  assert.deepEqual([entry.eligibility, entry.route, entry.reasons.includes('cross-file-evidence')], ['VERIFY', 'isolated', true])
  assert.deepEqual(entry.crossFileEvidence.map(one => [one.targetId, one.candidateId, one.path, one.startLine, one.endLine, one.rev]),
    [['t1', 't1.c1', 'src/shared/camera-state.ts', 4, 6, 'h'.repeat(40)]])
  assert.equal(entry.crossFileEvidence[0].quote, REUSE_CONTEXT.targets[0].candidates[0].quote)
  assert.deepEqual(result.counts.reuse, { context: 'used', crossFileEvidence: 1, newlyEligible: 1, movedToIsolated: 0, verificationTasksAdded: 1 })
})

test('검색 후보가 있다는 것만으로 승격하지 않는다 — 다른 파일을 가리키지 않은 05-7, 다른 규칙, anchor와 겹치지 않는 위치', () => {
  const sameFile = dup({ candidateId: 'd2', content: { title: '중복', body: '같은 파일 안에서 두 번 판정한다' } })
  const otherRule = dup({ candidateId: 'd3', ruleId: '06-2' })
  const away = dup({ candidateId: 'd4', location: { kind: 'verified', path: 'src/wide.ts', line: 1, quote: 'first' } })
  const result = prepareVerification([sameFile, otherRule, away], blobs, { reuse: { context: REUSE_CONTEXT } })
  for (const entry of result.candidates) {
    assert.equal('crossFileEvidence' in entry, false, entry.candidateId)
    assert.equal(entry.reasons.includes('cross-file-evidence'), false, entry.candidateId)
  }
  assert.deepEqual(result.counts.reuse, { context: 'used', crossFileEvidence: 0, newlyEligible: 0, movedToIsolated: 0, verificationTasksAdded: 0 })
})

test('이미 검증 대상이던 bundle 지적은 isolated로 옮기고, 비어서 사라진 bundle까지 작업 수에 반영한다', () => {
  const high = dup({ candidateId: 'd5', impact: 'high', category: 'user-malfunction' })
  const result = prepareVerification([high], blobs, { reuse: { context: REUSE_CONTEXT } })
  assert.equal(result.candidates[0].route, 'isolated')
  // 전에는 bundle 1개, 지금은 isolated 1개 — 작업 수는 그대로다
  assert.deepEqual(result.counts.reuse, { context: 'used', crossFileEvidence: 1, newlyEligible: 0, movedToIsolated: 1, verificationTasksAdded: 0 })
})

test('검색 근거를 주지 않은 준비에는 reuse 수가 없다', () => {
  const result = prepareVerification([dup()], blobs)
  assert.equal('reuse' in result.counts, false)
  assert.equal(result.candidates[0].eligibility, 'SKIP-VERIFY')
})

// 05가 받은 것만 근거다. 상한에 풀려 05가 나간 뒤에 검색이 끝났으면 05는 그 결과를 보지 못했다 — 그 원문을 05-7 지적의
// 검증 근거로 붙이면 producer가 보지 않은 근거로 검증하게 된다.
test('05가 띄워질 때 검색이 끝나지 않았으면 늦게 온 결과를 근거로 쓰지 않는다', () => {
  const at = sec => new Date(Date.UTC(2026, 9, 15) + sec * 1000).toISOString()
  const start = { at: at(0), phase: 'run.start', runId: 'r-1', head: 'h'.repeat(40), reuseSearch: 'planned' }
  const events = [start, { at: at(5), phase: 'reuse.planned', searchId: 's1', scopeSha256: 'x', plan: 'p', waitSec: 60 },
    { at: at(6), phase: 'reuse.start', searchId: 's1', plan: 'p' }, { at: at(70), phase: 'module.start', module: '05-structure', attempt: 1 },
    { at: at(200), phase: 'reuse.done', searchId: 's1', status: 'complete', out: 'no-such-file.json' }]
  const reuse = reuseContextOf(events, start)
  assert.deepEqual([reuse.context, reuse.state], [null, 'not-given-to-05'])
  assert.match(reuse.warning, /05는 검색 결과를 받지 못하고 돌았다/)
})

// 지적이 후보를 가리키는지는 경로 단위로 본다. 끝 두 조각이 같다고(`lib/index.ts`) 다른 파일을 가리킨 지적에 원문을
// 붙이거나, `.tsx`를 말한 지적을 `.ts` 후보와 묶지 않는다. 별칭(`@/`)·확장자 없는 import 경로·유일한 파일 이름·
// 후보 ID(`t1.c2`)로 가리킨 지적은 놓치지 않는다.
const contextWith = candidates => ({
  targets: [{
    targetId: 't1', anchor: { path: 'src/features/fb/lib/to-display.ts', startLine: 1, endLine: 3, quote: 'q' }, status: 'complete',
    candidates: candidates.map((path, at) => ({ candidateId: `t1.c${at + 1}`, path, startLine: 1, endLine: 2, quote: `// ${path}`, sha256: 'x'.repeat(64), sourceRef: 'head', rev: 'h'.repeat(40), kind: 'production' })),
  }],
})
const finding = body => ({
  candidateId: 'f1', ruleId: '05-7', impact: 'low', confidence: 'high',
  location: { kind: 'verified', path: 'src/features/fb/lib/to-display.ts', line: 2, quote: 'x' }, content: { title: '중복', body },
})
const pointed = (body, candidates) => crossFileEvidenceOf(finding(body), contextWith(candidates)).map(one => one.path)

test('지적이 가리킨 후보는 경로 단위로 맞춘다 — 끝 조각·확장자만 같은 다른 파일은 아니다', () => {
  assert.deepEqual(pointed('`src/features/b/lib/index.ts`와 같은 일을 한다', ['src/shared/lib/index.ts']), [])
  assert.deepEqual(pointed('`src/shared/format.tsx`의 컴포넌트를 다시 만들었다', ['src/shared/format.ts']), [])
  assert.deepEqual(pointed('`shared/lib/index.ts`를 다시 구현했다', ['src/shared/lib/index.ts']), ['src/shared/lib/index.ts'])
})

test('별칭·확장자 없는 import 경로·유일한 파일 이름·후보 ID로 가리킨 지적도 찾는다', () => {
  const candidates = ['src/shared/lib/normalize-path.ts', 'src/entities/file/model/types.ts']
  assert.deepEqual(pointed("`@/shared/lib/normalize-path`의 normalizePath를 다시 구현했다", candidates), ['src/shared/lib/normalize-path.ts'])
  assert.deepEqual(pointed('normalize-path.ts에 이미 있다.', candidates), ['src/shared/lib/normalize-path.ts'])
  assert.deepEqual(pointed('후보 t1.c2와 같은 타입이다', candidates), ['src/entities/file/model/types.ts'])
  assert.deepEqual(pointed('t1.c20을 참고했다', candidates), [])
  // 같은 이름의 후보가 둘이면 파일 이름만으로 고르지 않는다
  assert.deepEqual(pointed('index.ts와 같다', ['src/shared/a/index.ts', 'src/shared/b/index.ts']), [])
})

test('잘린 후보 원문은 잘렸다는 표시와 함께 검증 근거로 간다', () => {
  const context = contextWith(['src/shared/lib/normalize-path.ts'])
  context.targets[0].candidates[0].truncated = true
  const evidence = crossFileEvidenceOf(finding('`shared/lib/normalize-path.ts`를 다시 구현했다'), context)
  assert.equal(evidence[0].truncated, true)
})

// 05가 받은 원문과 검증자가 받는 원문은 같은 바이트여야 한다. 검색이 끝난 뒤 결과 파일의 원문만 바뀌면(실행·검색 ID·HEAD는
// 그대로) 기록한 해시(outSha256)와 달라진다 — 그 파일을 근거로 쓰지 않는다.
test('결과 파일이 검색이 기록한 해시와 다르면 근거로 쓰지 않는다', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createHash } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'reuse-hash-'))
  try {
    const out = join(dir, 'ctx.json')
    const original = `${JSON.stringify({ runId: 'r-1', searchId: 's1', head: 'h'.repeat(40), targets: [] })}\n`
    writeFileSync(out, original, 'utf8')
    const outSha256 = createHash('sha256').update(original).digest('hex')
    const at = sec => new Date(Date.UTC(2026, 9, 15) + sec * 1000).toISOString()
    const start = { at: at(0), phase: 'run.start', runId: 'r-1', head: 'h'.repeat(40), reuseSearch: 'planned' }
    const events = [start, { at: at(5), phase: 'reuse.planned', searchId: 's1', scopeSha256: 'x', plan: 'p' },
      { at: at(6), phase: 'reuse.start', searchId: 's1', plan: 'p' }, { at: at(9), phase: 'reuse.done', searchId: 's1', status: 'complete', out, outSha256 }]
    assert.equal(reuseContextOf(events, start).context.searchId, 's1')
    writeFileSync(out, `${JSON.stringify({ runId: 'r-1', searchId: 's1', head: 'h'.repeat(40), targets: [{ targetId: 't9' }] })}\n`, 'utf8')
    const changed = reuseContextOf(events, start)
    assert.deepEqual([changed.context, changed.state], [null, 'mismatch'])
    assert.match(changed.warning, /해시/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 같은 기존 구현이 두 검색 대상에서 나와도 같은 파일이다 — 파일 이름이 모호한지는 서로 다른 전체 경로 수로 본다.
test('같은 후보 경로가 여러 대상에 나와도 파일 이름 하나로 가리킨 지적을 놓치지 않는다', () => {
  const context = contextWith(['src/shared/normalize.ts'])
  context.targets.push({ ...context.targets[0], targetId: 't2', candidates: context.targets[0].candidates.map(found => ({ ...found, candidateId: 't2.c1' })) })
  const evidence = crossFileEvidenceOf(finding('normalize.ts에 같은 구현이 있다'), context)
  assert.ok(evidence.length > 0)
  assert.ok(evidence.every(one => one.path === 'src/shared/normalize.ts'))
})
