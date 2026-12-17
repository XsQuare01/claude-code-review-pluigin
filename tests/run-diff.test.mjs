import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareConditions, comparePrompt, findingOf, lineDiff, matchFindings, modulesOf, normalizePrompt, splitCommonPromptLines,
} from '../scripts/lib/run-diff.mjs'

// 같은 변경을 두 번 리뷰한 기록의 대조를 고정한다.
//
// 왜 있는가: 2026-12-16에 한 PR을 OpenCode와 Claude Code로 돌린 두 리포트의 높은 영향 지적이 하나도
// 겹치지 않았고, 리포트만으로는 까닭을 가를 수 없었다. 대조가 틀린 짝을 지으면 「같은 결함에 등급만
// 다르다」는 틀린 결론이 나오므로, 무엇을 같은 자리로 보고 무엇을 보지 않는지를 여기서 지킨다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'compare-runs.mjs')

const candidate = (ruleId, path, line, extra = {}) => ({
  candidateId: `${ruleId}#1`, ruleId, source: extra.source ?? 'm', impact: extra.impact ?? 'low', confidence: 'high',
  location: { kind: 'verified', path, line, quote: extra.quote ?? `${path}:${line}` },
  content: { title: extra.title ?? `${ruleId} 제목` },
})

test('조건은 한쪽에 값이 없으면 같다고도 다르다고도 하지 않는다', () => {
  const rows = compareConditions({ host: 'opencode', version: '1', head: 'abc' }, { host: 'claude-code', version: '1', head: 'abc', model: 'm' })
  const by = key => rows.find(row => row.key === key)
  assert.equal(by('host').same, false)
  assert.equal(by('version').same, true)
  assert.equal(by('model').same, null)
})

test('프롬프트는 실행 이름·실행 ID·경로 구분자가 달라도 같다고 본다', () => {
  const a = { text: 'run-1 의 C:\\Docs\\.timing\\run-1.diff\n- 실행 ID: `id-a`\n규칙', runName: 'run-1', runId: 'id-a' }
  const b = { text: 'run-1-2 의 C:/Docs/.timing/run-1-2.diff\r\n- 실행 ID: `id-b`\r\n규칙\r\n\r\n', runName: 'run-1-2', runId: 'id-b' }
  assert.equal(normalizePrompt(b.text, b).includes('run-1'), false)
  assert.equal(comparePrompt(a, b).status, 'same')
  assert.equal(comparePrompt(a, undefined).status, 'missing')
  assert.deepEqual(lineDiff('x\nx\ny', 'x\nz'), { onlyA: ['x', 'y'], onlyB: ['z'] })
})

test('모든 모듈에 똑같이 달랐던 줄은 따로 빼고, 그 모듈에만 달랐던 줄을 남긴다', () => {
  const row = (module, onlyA, onlyB) => ({ module, prompt: { status: 'differs', onlyA, onlyB } })
  const { common, rows } = splitCommonPromptLines([
    row('01', ['프로필 A'], ['프로필 B']),
    row('05', ['프로필 A', '검색 결과 A'], ['프로필 B']),
    { module: '99', prompt: { status: 'missing', onlyA: [], onlyB: [] } },
  ])
  assert.deepEqual(common, { a: ['프로필 A'], b: ['프로필 B'] })
  assert.equal(rows[0].prompt.status, 'common')
  assert.equal(rows[1].prompt.status, 'differs')
  assert.deepEqual(rows[1].prompt.ownA, ['검색 결과 A'])
  assert.equal(rows[2].prompt.status, 'missing')
})

test('같은 파일의 가까운 줄은 같은 자리로 묶고, 영향과 규칙이 갈렸는지 따로 낸다', () => {
  const a = [candidate('04-3', 'src/a.ts', 27, { impact: 'high' }), candidate('06-3', 'src/b.tsx', 100)].map(c => findingOf(c, 'a'))
  const b = [candidate('04-3', 'src/a.ts', 29), candidate('02-5', 'src/c.ts', 59, { impact: 'high' })].map(c => findingOf(c, 'b'))
  const match = matchFindings(a, b)
  assert.equal(match.shared.length, 1)
  assert.equal(match.shared[0].impactDiffers, true)
  assert.equal(match.shared[0].rulesDiffer, false)
  assert.deepEqual(match.onlyA.map(f => f.ruleId), ['06-3'])
  assert.deepEqual(match.onlyB.map(f => f.ruleId), ['02-5'])
})

test('다른 파일에 적힌 같은 규칙은 잇지 않고 옆에 적어 주기만 한다', () => {
  // 2026-12-16: 「프로필 조회 실패」를 한쪽은 use-db-profiles.ts:27에, 다른 쪽은 use-list-pins.ts:79에 적었다
  const a = [findingOf(candidate('04-3', 'src/use-db-profiles.ts', 27, { impact: 'high' }), 'a')]
  const b = [findingOf(candidate('04-3', 'src/use-list-pins.ts', 79), 'b')]
  const match = matchFindings(a, b)
  assert.equal(match.shared.length, 0)
  assert.deepEqual(match.onlyA[0].sameRuleElsewhere.map(f => f.path), ['src/use-list-pins.ts'])
})

test('commit이 다르면 줄 번호로 묶지 않고, 인용한 줄이 같을 때만 묶는다', () => {
  const a = [findingOf(candidate('04-3', 'src/a.ts', 27, { quote: 'const x = 1' }), 'a'), findingOf(candidate('05-1', 'src/a.ts', 80), 'a')]
  const b = [findingOf(candidate('04-3', 'src/a.ts', 300, { quote: '  const x  = 1' }), 'b'), findingOf(candidate('05-1', 'src/a.ts', 81), 'b')]
  const match = matchFindings(a, b, { byLine: false })
  assert.equal(match.shared.length, 1)
  assert.deepEqual(match.shared[0].a.map(f => f.ruleId), ['04-3'])
})

test('위치를 확인하지 못한 지적은 어느 자리와도 묶지 않는다', () => {
  const unlocated = { candidateId: 'x#1', ruleId: '01-1', source: 'm', impact: 'low', location: { kind: 'unverified' }, content: { title: 't' } }
  const match = matchFindings([findingOf(unlocated, 'a')], [findingOf(unlocated, 'b')])
  assert.equal(match.shared.length, 0)
  assert.equal(match.onlyA.length + match.onlyB.length, 2)
})

test('모듈 상태는 마지막으로 끝난 시도의 것을 쓴다', () => {
  const modules = modulesOf([
    { phase: 'module.done', module: '03', attempt: 1, status: 'failed', taskId: 't1' },
    { phase: 'module.done', module: '03', attempt: 2, status: 'ok', findings: 2, taskId: 't2' },
  ])
  assert.deepEqual(modules.get('03'), { status: 'ok', findings: 2, taskId: 't2', attempt: 2 })
})

const writeRun = (dir, name, { host, model, candidates, prompt }) => {
  const timing = join(dir, '.timing')
  mkdirSync(join(timing, `${name}.prompts`), { recursive: true })
  const events = [
    { phase: 'run.start', host, ...(model ? { model } : {}), rules: 'r', version: '9.9.9', branch: 'b', changedFiles: 1, runId: `id-${name}`, head: 'h'.repeat(40) },
    { phase: 'scope.done', files: 1, excluded: 0 },
    { phase: 'module.done', module: '03-react-rules', attempt: 1, status: 'ok', findings: candidates.length, taskId: `task-${name}` },
  ]
  writeFileSync(join(timing, `${name}.jsonl`), events.map(event => JSON.stringify(event)).join('\n') + '\n')
  writeFileSync(join(timing, `${name}.routed.json`), JSON.stringify({ candidates }))
  writeFileSync(join(timing, `${name}.diff`), 'diff --git a/x b/x\n')
  writeFileSync(join(timing, `${name}.prompts`, '03-react-rules.md'), prompt)
  writeFileSync(join(dir, `${name}.md`), '# 리포트\n')
}

test('compare-runs는 리포트 두 장의 경로만으로 대조를 내고, 지적이 달라도 0으로 끝난다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-diff-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeRun(dir, 'review-x', { host: 'opencode', candidates: [candidate('04-3', 'src/a.ts', 27, { impact: 'high', source: '03-react-rules' })], prompt: 'review-x\n규칙\n' })
  writeRun(dir, 'review-x-2', { host: 'claude-code', model: 'model-b', candidates: [candidate('04-3', 'src/a.ts', 28, { source: '03-react-rules' }), candidate('03-3', 'src/z.tsx', 5, { impact: 'high', source: '03-react-rules' })], prompt: 'review-x-2\n규칙\n' })
  const result = spawnSync(process.execPath, [SCRIPT, join(dir, 'review-x.md'), join(dir, 'review-x-2.md')], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /조건이 다른 항목: 호스트/)
  assert.match(result.stdout, /견주지 못한 항목: 오케스트레이터 모델/)
  assert.match(result.stdout, /리뷰어가 받은 diff 파일 \| .* \| 같음/)
  assert.match(result.stdout, /\| 03-react-rules \| 같음 \| 1 \| 2 \| task-review-x \| task-review-x-2 \|/)
  assert.match(result.stdout, /\| a\.ts:27 \| 04-3 높음 \| 04-3 낮음 \| \*\*영향\*\* \|/)
  assert.match(result.stdout, /## 5\. B만 낸 지적 \(1건\)/)
  assert.match(result.stdout, /\| 03-3 \| 높음 \| z\.tsx:5 \|/)
})

test('compare-runs는 기록이 없으면 2로 끝나고 무엇이 없는지 말한다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-diff-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [SCRIPT, join(dir, 'a.md'), join(dir, 'b.md')], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /타임라인이 없다/)
})
