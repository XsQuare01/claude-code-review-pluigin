import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { reportSections } from '../scripts/lib/report-sections.mjs'

// 리포트 조립을 고정한다. 2026-10-13 실행은 렌더러·스냅숏·타임라인 출력을 PowerShell 변수로 받아 틀의 자리표시자를
// 바꿨고, PowerShell 5.1이 node의 UTF-8 출력을 시스템 코드 페이지로 읽어 한글이 깨진 리포트를 저장했다. 조각은 각
// 스크립트가 `--out`으로 파일에 쓰고, 이 스크립트가 파일끼리 잇는다 — 글이 셸을 지나지 않는다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'assemble-report.mjs')
const TIMELINE = join(ROOT, 'scripts', 'review-timeline.mjs')
const RUN = 'code-review-full-feat-x-2026-10-13'
const RUN_ID = 'run-20261013-feat-x'

// 스냅숏 블록과 렌더러 출력은 실행 ID를 적는다 — 조립은 그것을 `run.start`의 runId와 대조한다.
const PLAN = `**검토 상태: 완료** — 적용 19개 중 수집 19\n\n검토 대상: HEAD \`5c68b45\` · 실행 ID \`${RUN_ID}\`\n\n출처: \`review-snapshot.mjs\` · \`.timing/${RUN}.snapshot.json\`\n`
const FINDINGS = `## 상세 지적\n\n### 04 상태 관리\n\n#### 🔴 \`04-3\` 입력 점군 조회 상태가 UI에 반영되지 않는다\n영향: 높음\n\n출처: \`render-findings.mjs\` · \`${RUN}.routed.json\` · 실행 ID \`${RUN_ID}\`\n`
const START = { host: 'test', rules: 'r', version: '2.26.2', branch: 'feat/x', changedFiles: 1, runId: RUN_ID }
// 오케스트레이터는 제목 · 리뷰 기준 · 타임라인 검사 결과만 쓴다. 판정 · 요약 · 도구 실행 결과 · 미해결은 조립이 쓴다.
const TEMPLATE = [
  '# `feat/x` 전체 코드 리뷰 리포트',
  '',
  '## 리뷰 기준',
  '',
  '> **기준**: 한글이 그대로 남아야 한다.',
  '',
  '## 판정',
  '',
  '{{verdict}}',
  '',
  '## 실행 계획',
  '',
  '{{plan}}',
  '',
  '{{findings}}',
  '',
  '## 요약',
  '',
  '{{summary}}',
  '',
  '## 도구 실행 결과',
  '',
  '{{tools}}',
  '',
  '## 실행 타임라인',
  '',
  '{{timeline}}',
  '',
  '## 미해결 / 후속 확인',
  '',
  '{{followups}}',
  '',
].join('\n')

// 렌더러가 상세 지적과 함께 쓰는 렌더 결과, 스냅숏 스크립트가 블록과 함께 쓰는 스냅숏 JSON — 네 섹션의 재료다
const sha256 = text => createHash('sha256').update(text).digest('hex')
const ENTRY = {
  candidateId: '04-3#1', label: '04-3', ruleId: '04-3', title: '입력 점군 조회 상태가 UI에 반영되지 않는다', impact: 'high', confidence: 'high',
  severity: '🔴', crossLabel: '유지', disposition: 'confirmed', anchor: '`src/a.ts:3`', locationCheck: 'ok', group: 'module',
}
const renderFacts = (findings, extra = {}) => ({
  schemaVersion: 1, kind: 'render-facts', runId: RUN_ID, workflow: 'default', findingsSha256: sha256(findings), verificationState: 'ran',
  blockingLine: '1건 — 교차검증 `유지` 1건', entries: [ENTRY], passStates: [], moved: [], removals: { high: [], lowCount: 0 },
  synthesis: { state: 'not-applicable', clusters: [], dropped: [] }, ...extra,
})
const SNAPSHOT = {
  schemaVersion: 1, run: { runId: RUN_ID, name: RUN, workflow: 'default' },
  target: { base: 'origin/main', mergeBase: 'a'.repeat(40), head: '5c68b45', baseAhead: 0, baseOverlapCount: 0, outside: { files: 0 } },
  drift: [], status: 'complete', dispatch: { halted: null }, reuse: null, openQuestions: [],
  scope: { modules: [{ name: '04-state', kind: 'module', state: 'ok' }], counts: { applied: 1, ok: 1, failed: 0, missing: 0, skipped: 0, unknown: 0 } },
}

const timing = dir => join(dir, '.timing')
const part = (dir, name) => join(timing(dir), `${RUN}.${name}.md`)
const renderJson = dir => join(timing(dir), `${RUN}.render.json`)
const snapshotJson = dir => join(timing(dir), `${RUN}.snapshot.json`)
/** 렌더 결과와 스냅숏 JSON — 렌더 결과의 해시는 `findings`(상세 지적의 글 그대로)로 잡는다. */
const writeInputs = (dir, { findings = FINDINGS, snapshot = SNAPSHOT, render = {} } = {}) => {
  writeFileSync(renderJson(dir), JSON.stringify(renderFacts(findings, render)), 'utf8')
  writeFileSync(snapshotJson(dir), JSON.stringify(snapshot), 'utf8')
}

const log = (dir, phase, data, run = RUN) => {
  const out = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', run, '--phase', phase, '--data', JSON.stringify(data)], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
}

/** 실제 `--summary --out`으로 타임라인 표를 뽑는다. */
const summarize = (dir, out, run = RUN) => {
  const table = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', run, '--summary', '--out', out], { encoding: 'utf8' })
  assert.equal(table.status, 0, table.stderr)
}

const tempDir = (t, prefix = 'assemble-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** `render.start`까지 남긴 실행과 조각 셋, 그리고 네 섹션의 재료. */
const readyRun = (t, start = START) => {
  const dir = tempDir(t)
  log(dir, 'run.start', start)
  log(dir, 'render.start', { findings: 1 })
  writeFileSync(part(dir, 'plan'), PLAN, 'utf8')
  writeFileSync(part(dir, 'findings'), FINDINGS, 'utf8')
  writeInputs(dir)
  summarize(dir, part(dir, 'timeline'))
  const template = join(dir, 'template.md')
  writeFileSync(template, TEMPLATE, 'utf8')
  return { dir, template }
}

const assemble = (dir, template) => spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--template', template], { encoding: 'utf8' })
const reportOf = dir => join(dir, `${RUN}.md`)

test('틀의 자리에 조각 셋과 네 섹션을 끼워 <dir>/<run>.md에 쓰고, render.wrote에 남길 경로와 줄 수, run.end에 남길 판정을 낸다', t => {
  const { dir, template } = readyRun(t)
  const out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
  const report = readFileSync(reportOf(dir), 'utf8')
  const events = readFileSync(join(timing(dir), `${RUN}.jsonl`), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const sections = reportSections({ facts: renderFacts(FINDINGS), snapshot: SNAPSHOT, tools: null, events, run: RUN })
  const expected = `${TEMPLATE
    .replace('{{plan}}', PLAN.trimEnd())
    .replace('{{findings}}', FINDINGS.trimEnd())
    .replace('{{timeline}}', readFileSync(part(dir, 'timeline'), 'utf8').trimEnd())
    .replace('{{verdict}}', sections.verdict)
    .replace('{{summary}}', sections.summary)
    .replace('{{tools}}', sections.tools)
    .replace('{{followups}}', sections.followups)
    .trimEnd()}\n`
  assert.equal(report, expected)
  assert.match(report, /> \*\*기준\*\*: 한글이 그대로 남아야 한다\./)
  // 판정은 렌더 결과의 높은 영향 지적에서, 미해결은 스냅숏 · 도구 결과에서 쓴다 — 오케스트레이터가 쓰지 않았다
  assert.match(report, /## 판정\n\n높은 영향 지적 1건 — 머지 전에 고치거나 확인한다\.\n- 🔴 `04-3` 입력 점군 조회 상태가 UI에 반영되지 않는다 — 교차검증 `유지`\n/)
  assert.match(report, /\*\*높은 영향의 차단 후보\*\* — 1건 — 교차검증 `유지` 1건\./)
  assert.match(report, /## 미해결 \/ 후속 확인\n\n없음\n$/)
  const written = JSON.parse(out.stdout)
  assert.equal(written.path, reportOf(dir))
  assert.equal(written.lines, report.split('\n').length - 1)
  assert.match(written.sha256, /^[0-9a-f]{64}$/)
  assert.equal(written.verdict, 'blocking')
})

// 조립이 리포트를 쓴 기록(`render.wrote`)을 직접 남기고, 기록은 그 판정을 렌더 결과 · 스냅숏에서 다시 골라 맞춰 본다.
// 2.31.8까지는 오케스트레이터가 조립의 출력을 옮겨 적었다 — 조립은 `partial`을 냈는데 `render.wrote`와 `run.end`에 둘 다
// `blocking`을 적으면 검사를 지나갔다(PR #126 리뷰에서 재현).
const ASSEMBLING_START = { ...START, version: '2.31.9', workflow: 'fast' }
const eventsIn = dir => readFileSync(join(timing(dir), `${RUN}.jsonl`), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const tryLog = (dir, phase, data) => spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', RUN, '--phase', phase, '--data', JSON.stringify(data)], { encoding: 'utf8' })

test('조립이 render.wrote를 남기고, 틀만 고쳐 다시 조립해도 타임라인 표를 낡았다고 하지 않는다', t => {
  const { dir, template } = readyRun(t, ASSEMBLING_START)
  const first = assemble(dir, template)
  assert.equal(first.status, 0, first.stderr)
  const written = JSON.parse(first.stdout)
  assert.equal(written.recorded, 'render.wrote')
  const wrote = () => eventsIn(dir).filter(event => event.phase === 'render.wrote').map(({ path, lines, sha256, verdict }) => ({ path, lines, sha256, verdict }))
  assert.deepEqual(wrote(), [{ path: reportOf(dir), lines: written.lines, sha256: written.sha256, verdict: 'blocking' }])
  assert.equal(written.sha256, sha256(readFileSync(reportOf(dir))))
  // 조립이 남긴 `render.wrote` 한 줄로 표가 낡지 않는다 — 다시 뽑으면 리포트가 자기를 쓴 기록을 싣는다
  writeFileSync(template, TEMPLATE.replace('한글이 그대로 남아야 한다.', '고친 기준 줄.'), 'utf8')
  const second = assemble(dir, template)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(wrote().length, 2)
  assert.equal(wrote()[1].sha256, sha256(readFileSync(reportOf(dir))))
})

test('조립이 고른 판정과 다른 판정은 render.wrote도 run.end도 받지 않는다', t => {
  const { dir, template } = readyRun(t, ASSEMBLING_START)
  // 검토가 끝나지 않은 실행 — 높은 영향 지적이 있어도 판정은 `partial`이다
  writeInputs(dir, { snapshot: { ...SNAPSHOT, status: 'partial', scope: { ...SNAPSHOT.scope, counts: { ...SNAPSHOT.scope.counts, applied: 2, missing: 1 } } } })
  const out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
  const written = JSON.parse(out.stdout)
  assert.equal(written.verdict, 'partial')
  // 손으로 다른 판정을 적은 `render.wrote` — 해시가 맞아도 받지 않는다
  let line = tryLog(dir, 'render.wrote', { path: written.path, lines: written.lines, sha256: written.sha256, verdict: 'blocking' })
  assert.equal(line.status, 2)
  assert.match(line.stderr, /verdict "blocking"가 렌더 결과 · 스냅숏에서 다시 고른 판정 "partial"과 다르다/)
  line = tryLog(dir, 'render.wrote', { path: written.path, lines: written.lines, verdict: 'partial' })
  assert.equal(line.status, 2)
  assert.match(line.stderr, /sha256과 verdict가 없다/)
  line = tryLog(dir, 'run.end', { verdict: 'blocking' })
  assert.equal(line.status, 2)
  assert.match(line.stderr, /리포트를 조립한 판정\(render\.wrote의 "partial"\)과 다르다/)
  assert.equal(tryLog(dir, 'run.end', { verdict: 'partial' }).status, 0)
})

test('조립한 뒤에 리포트를 고치면 run.end를 받지 않고, 끝난 뒤에 고쳤으면 --check가 짚는다', t => {
  const { dir, template } = readyRun(t, ASSEMBLING_START)
  assert.equal(assemble(dir, template).status, 0)
  const original = readFileSync(reportOf(dir), 'utf8')
  writeFileSync(reportOf(dir), original.replace('높은 영향 지적 1건', '높은 영향 지적 0건'), 'utf8')
  const ended = tryLog(dir, 'run.end', { verdict: 'blocking' })
  assert.equal(ended.status, 2)
  assert.match(ended.stderr, /조립한 리포트와 다르다/)
  writeFileSync(reportOf(dir), original, 'utf8')
  assert.equal(tryLog(dir, 'run.end', { verdict: 'blocking' }).status, 0, '조립한 그대로면 받는다')
  writeFileSync(reportOf(dir), `${original}\n덧붙인 줄\n`, 'utf8')
  const check = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', RUN, '--check'], { encoding: 'utf8' })
  assert.match(check.stdout + check.stderr, /리포트가 조립한 것과 다르다/)
})

// 2.31.8의 fast는 `--wait`에 `--out`을 주라고 하지 않았다. 실패한 test가 기록에는 있는데 tools.json이 없어, 리포트는 fast
// 기본값 「실행하지 않음」을 실었다(PR #126 리뷰에서 재현). 기록의 도구 호출이 결과 파일에 없으면 조립하지 않는다.
test('기록에 띄운 도구 호출의 결과가 tools.json에 없으면 조립하지 않고, 받으면 그 결과를 쓴다', t => {
  const { dir, template } = readyRun(t, ASSEMBLING_START)
  const toolsJson = join(timing(dir), `${RUN}.tools.json`)
  appendFileSync(join(timing(dir), `${RUN}.jsonl`), `${[
    { at: new Date().toISOString(), seq: 90, phase: 'tool.start', name: 'test', callId: 'c1', command: 'npm run test' },
    { at: new Date().toISOString(), seq: 91, phase: 'tool.done', name: 'test', callId: 'c1', exit: 1, treeSha: 't' },
    { at: new Date().toISOString(), seq: 92, phase: 'tool.start', name: 'reuse-search', callId: 'r1' },
  ].map(line => JSON.stringify(line)).join('\n')}\n`, 'utf8')
  summarize(dir, part(dir, 'timeline'))
  let out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /도구 호출 test\(c1\)의 결과가 없다\(.*tools\.json이 없다\) — review-tool\.mjs .*--wait --out/)
  assert.equal(existsSync(reportOf(dir)), false)
  // 결과 파일이 다른 호출만 담았다 — 기존 구현 검색(reuse-search)은 도구가 아니라 묻지 않는다
  writeFileSync(toolsJson, JSON.stringify({ done: [{ name: 'lint', callId: 'c0', exit: 0 }], running: [], lost: [], timedOut: false }), 'utf8')
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /도구 호출 test\(c1\)의 결과가 .*tools\.json에 없다/)
  writeFileSync(toolsJson, JSON.stringify({ done: [{ name: 'test', callId: 'c1', command: 'npm run test', exit: 1, durationSec: 12, log: 'x.tool.test.c1.log', failures: { parsed: true, inChange: ['src/a.test.ts'], outsideChange: [], untracked: [], unlocated: [] } }], running: [], lost: [], timedOut: false }), 'utf8')
  out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
  const report = readFileSync(reportOf(dir), 'utf8')
  assert.doesNotMatch(report, /실행하지 않음 — fast 기본값/)
  assert.match(report, /\| `test` \| `npm run test` \|/)
})

test('자리표시자가 빠졌거나 두 번이거나 채우지 않은 칸이 남았으면 쓰지 않는다', t => {
  const { dir } = readyRun(t)
  const cases = [
    [TEMPLATE.replace('{{findings}}', ''), /\{\{findings\}\} 줄이 0개다/],
    [TEMPLATE.replace('{{plan}}', '{{plan}}\n\n{{plan}}'), /\{\{plan\}\} 줄이 2개다/],
    [TEMPLATE.replace('한글이 그대로 남아야 한다.', '{{VERDICT}}'), /채우지 않은 자리표시자가 있다: \{\{VERDICT\}\}/],
    // 줄 안에 섞인 자리표시자는 조각 자리가 아니다 — 조각은 Markdown 블록이라 줄 하나를 통째로 차지한다
    [TEMPLATE.replace('{{timeline}}', '표: {{timeline}}'), /\{\{timeline\}\} 줄이 0개다/],
    [TEMPLATE.replace('{{verdict}}', ''), /\{\{verdict\}\} 줄이 0개다/],
    // 스크립트가 쓰는 섹션에 오케스트레이터가 한 줄을 보탰다 — 2.31.7까지 실행마다 새로 틀린 문장이 이 자리에서 나왔다
    [TEMPLATE.replace('{{verdict}}', '{{verdict}}\n\n**머지 보류.** 판정을 손으로 보탠다.'), /`## 판정`은 스크립트가 쓰는 섹션이다/],
    [TEMPLATE.replace('{{findings}}', '{{findings}}\n\n리뷰어 하나(fast)가 압축 규칙을 봤다.'), /`## 실행 계획`은 스크립트가 쓰는 섹션이다/],
    [TEMPLATE.replace('{{followups}}', '{{followups}}\n- 중복 검색이 미완료다'), /`## 미해결 \/ 후속 확인`은 스크립트가 쓰는 섹션이다/],
    // 오케스트레이터가 쓰는 줄에 리포트 독자가 모르는 말이 섞였다(2026-12-21 두 리포트)
    [TEMPLATE.replace('한글이 그대로 남아야 한다.', '프로파일 contract-provider 미확정'), /프로파일 조건 이름 `contract-provider`/],
    [TEMPLATE.replace('한글이 그대로 남아야 한다.', 'rollout-shadow 정책상 관찰용'), /내부 단계 이름 `rollout-shadow`/],
    [TEMPLATE.replace('한글이 그대로 남아야 한다.', '`17-2#1`과 같은 원인'), /후보 ID `17-2#1`/],
    [TEMPLATE.replace('한글이 그대로 남아야 한다.', '반박 후 정책상 유지 1건'), /옛 표기 「반박 후 정책상 유지」/],
    [TEMPLATE.replace('한글이 그대로 남아야 한다.', '{preflight의 `base` 줄 그대로}'), /채우지 않은 칸/],
  ]
  for (const [text, pattern] of cases) {
    const template = join(dir, 'bad.md')
    writeFileSync(template, text, 'utf8')
    const out = assemble(dir, template)
    assert.equal(out.status, 2, text)
    assert.match(out.stderr, pattern)
    assert.equal(existsSync(reportOf(dir)), false)
  }
})

test('조각 파일이 없거나 다른 실행·다른 시점의 것이면 쓰지 않는다', t => {
  const { dir, template } = readyRun(t)
  const plan = readFileSync(part(dir, 'plan'), 'utf8')

  writeFileSync(part(dir, 'plan'), plan.replace(RUN, 'code-review-full-other-2026-10-13'), 'utf8')
  let out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /이 실행\(code-review-full-feat-x-2026-10-13, 실행 ID `run-20261013-feat-x`\)의 스냅숏 블록이 아니다/)
  writeFileSync(part(dir, 'plan'), plan, 'utf8')

  rmSync(part(dir, 'findings'))
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /findings\.md이 없다 — render-findings\.mjs --out/)
  writeFileSync(part(dir, 'findings'), FINDINGS, 'utf8')

  // 판정 · 요약의 재료 — 렌더 결과가 없거나, 지금의 상세 지적과 다른 렌더의 것이거나, 스냅숏 JSON이 다른 실행의 것이면
  // 쓰지 않는다. 상세 지적만 다시 쓰고 렌더 결과가 앞 렌더의 것으로 남으면 판정이 다른 지적 목록을 말한다
  rmSync(renderJson(dir))
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /render\.json이 없다 — render-findings\.mjs/)
  writeInputs(dir, { findings: FINDINGS.replace('입력', '출력') })
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /지금의 상세 지적\(\.timing\/code-review-full-feat-x-2026-10-13\.findings\.md\)과 다른 렌더의 결과다/)
  writeInputs(dir, { snapshot: { ...SNAPSHOT, run: { ...SNAPSHOT.run, runId: 'run-other' } } })
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /다른 실행\(run-other\)의 스냅숏이다/)
  writeInputs(dir)
  assert.equal(existsSync(reportOf(dir)), false)

  // 표를 뽑은 뒤 기록이 늘었다 — 중간에 뽑은 표를 그대로 싣지 않는다
  appendFileSync(join(timing(dir), `${RUN}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), seq: 3, phase: 'synthesis.end', clusters: 1 })}\n`)
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /이벤트 2개일 때 뽑은 표인데 지금 기록은 3개다/)
  assert.equal(existsSync(reportOf(dir)), false)
})

test('이벤트 수가 같아도 다른 기록에서 뽑은 타임라인 표는 쓰지 않는다', t => {
  const { dir, template } = readyRun(t)
  const own = readFileSync(part(dir, 'timeline'), 'utf8')
  const other = tempDir(t, 'assemble-other-')
  // 다른 브랜치의 실행, 그리고 같은 이름으로 다른 디렉터리에 남은 실행(2026-10-12에는 같은 리뷰의 리포트가 저장소
  // 루트와 문서 폴더에 따로 생겼다). 둘 다 이벤트 2개·마지막 `render.start`라 개수만 보면 이 실행의 표와 같다.
  for (const run of ['code-review-full-feat-y-2026-10-13', RUN]) {
    log(other, 'run.start', { ...START, branch: 'feat/y', runId: `run-other-${run}` }, run)
    log(other, 'render.start', { findings: 1 }, run)
    const table = join(other, `${run}.table.md`)
    summarize(other, table, run)
    assert.match(readFileSync(table, 'utf8'), /이벤트 2개 · 마지막 `render\.start`/)
    writeFileSync(part(dir, 'timeline'), readFileSync(table, 'utf8'), 'utf8')
    const out = assemble(dir, template)
    assert.equal(out.status, 2, run)
    assert.match(out.stderr, /다른 기록에서 뽑은 표다/)
    assert.equal(existsSync(reportOf(dir)), false)
  }
  writeFileSync(part(dir, 'timeline'), own, 'utf8')
  const out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
})

test('스냅숏 블록과 상세 지적은 이 실행의 실행 ID를 적은 것만 받는다', t => {
  const { dir, template } = readyRun(t)
  // 같은 이름의 실행이 다른 디렉터리에 남긴 블록은 스냅숏 경로까지 같다 — 실행 ID만 다르다
  const cases = [
    ['plan', PLAN.replace(RUN_ID, 'run-20261012-feat-x'), /스냅숏 블록이 아니다/],
    ['findings', FINDINGS.replace(RUN_ID, 'run-20261012-feat-x'), /상세 지적이 아니다/],
    ['findings', FINDINGS.replace(/\n\n출처: [^\n]*\n$/, '\n'), /상세 지적이 아니다/],
  ]
  for (const [name, text, pattern] of cases) {
    writeFileSync(part(dir, name), text, 'utf8')
    const out = assemble(dir, template)
    assert.equal(out.status, 2, text)
    assert.match(out.stderr, pattern)
    assert.equal(existsSync(reportOf(dir)), false)
    writeFileSync(part(dir, name), name === 'plan' ? PLAN : FINDINGS, 'utf8')
  }
  const out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
})

test('부분 보고로 닫고 run.resume으로 이어 간 실행은 새 구간의 render.start 뒤에 조립한다', t => {
  // C-12: 한도에 닿아 디스패치를 멈추면 확보한 결과로 부분 보고를 쓰고 `run.end`를 남긴다. 그 실행은
  // `review-tasks.mjs resume`이 연 새 구간(`run.resume`)에서 이어 가고, 끝에서 리포트를 다시 조립한다.
  const dir = tempDir(t)
  const template = join(dir, 'template.md')
  writeFileSync(template, TEMPLATE, 'utf8')
  log(dir, 'run.start', START)
  log(dir, 'dispatch.halt', { reason: 'max-tasks' })
  log(dir, 'render.start', { findings: 1 })
  log(dir, 'render.wrote', { path: reportOf(dir), lines: 20 })
  log(dir, 'run.end', { verdict: 'FAILED orchestration' })
  log(dir, 'run.resume', { maxTasks: 60 })
  writeFileSync(part(dir, 'plan'), PLAN, 'utf8')
  writeFileSync(part(dir, 'findings'), FINDINGS, 'utf8')
  writeInputs(dir)

  // 새 구간에서는 아직 렌더를 시작하지 않았다 — 앞 구간의 `render.start`로 조립하지 않는다
  summarize(dir, part(dir, 'timeline'))
  let out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /이 구간에 render\.start가 없다/)

  log(dir, 'render.start', { findings: 1 })
  summarize(dir, part(dir, 'timeline'))
  out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
  assert.match(readFileSync(reportOf(dir), 'utf8'), /> \*\*기준\*\*: 한글이 그대로 남아야 한다\./)
  // 앞 구간의 `run.end`는 부분 보고의 끝이다 — 이 렌더를 고쳐 쓴 것으로 적지 않는다
  assert.doesNotMatch(readFileSync(part(dir, 'timeline'), 'utf8'), /이 렌더를 고쳐 쓴 것/)
})

test('깨진 글자(U+FFFD)가 섞이면 쓰지 않는다', t => {
  const { dir, template } = readyRun(t)
  writeFileSync(part(dir, 'findings'), FINDINGS.replace('입력', '��'), 'utf8')
  writeInputs(dir, { findings: FINDINGS.replace('입력', '��') })
  const out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /U\+FFFD/)
  assert.equal(existsSync(reportOf(dir)), false)
})

test('render.start 전이나 run.end 뒤에는 조립하지 않는다', t => {
  const dir = tempDir(t)
  mkdirSync(timing(dir), { recursive: true })
  const template = join(dir, 'template.md')
  writeFileSync(template, TEMPLATE, 'utf8')
  log(dir, 'run.start', START)
  let out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /render\.start가 없다/)
  log(dir, 'render.start', { findings: 1 })
  log(dir, 'run.end', { verdict: 'WARN' })
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /이미 끝난 실행이다/)
  assert.equal(existsSync(reportOf(dir)), false)
})

test('run.start에 실행 ID가 없으면 조각을 대조할 수 없으므로 조립하지 않는다', t => {
  const dir = tempDir(t)
  const { runId, ...withoutId } = START
  assert.ok(runId)
  log(dir, 'run.start', withoutId)
  log(dir, 'render.start', { findings: 1 })
  writeFileSync(part(dir, 'plan'), PLAN, 'utf8')
  writeFileSync(part(dir, 'findings'), FINDINGS, 'utf8')
  summarize(dir, part(dir, 'timeline'))
  const template = join(dir, 'template.md')
  writeFileSync(template, TEMPLATE, 'utf8')
  const out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /run\.start에 runId가 없다/)
  assert.equal(existsSync(reportOf(dir)), false)
})

test('시작되지 않은 실행과 모르는 플래그는 거부한다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'assemble-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(assemble(dir, join(dir, 'template.md')).status, 2)
  const unknown = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--template', 'x', '--force'], { encoding: 'utf8' })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown flag --force/)
})

// 2026-11-30: SKILL은 종합 결과를 따로 보이라고 했지만 틀에 자리가 없어, 한 실행은 한 문장으로 옮기고 다른 실행은 빠뜨렸다.
test('full은 요약의 {{synthesis}} 자리에 이 실행의 공통 원인 묶음을 끼우고, 자리나 조각이 없거나 다른 실행의 것이면 쓰지 않는다', t => {
  const dir = tempDir(t)
  log(dir, 'run.start', { ...START, workflow: 'full' })
  log(dir, 'render.start', { findings: 1 })
  writeFileSync(part(dir, 'plan'), PLAN, 'utf8')
  writeFileSync(part(dir, 'findings'), FINDINGS, 'utf8')
  writeInputs(dir, { render: { workflow: 'full', synthesis: { state: 'ok', clusters: [{ title: '경계 미분리', labels: ['04-3', '13-1'] }], dropped: [] } } })
  summarize(dir, part(dir, 'timeline'))
  const SYNTHESIS = `**공통 원인 묶음** — \`10-principles\` 종합이 지적 2건을 근본 원인 가설 1개로 묶었다.\n\n- **경계 미분리** — \`04-3\` · \`13-1\`\n\n출처: \`render-findings.mjs\` · 공통 원인 묶음 · 실행 ID \`${RUN_ID}\`\n`
  const withSlot = TEMPLATE.replace('{{summary}}', '{{summary}}\n\n{{synthesis}}')
  const template = join(dir, 'template.md')

  writeFileSync(template, TEMPLATE, 'utf8')
  let out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /\{\{synthesis\}\} 줄이 0개다/)

  writeFileSync(template, withSlot, 'utf8')
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /synthesis\.md이 없다/)

  writeFileSync(part(dir, 'synthesis'), SYNTHESIS.replace(RUN_ID, 'run-other'), 'utf8')
  out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /공통 원인 묶음이 아니다/)
  assert.equal(existsSync(reportOf(dir)), false)

  writeFileSync(part(dir, 'synthesis'), SYNTHESIS, 'utf8')
  out = assemble(dir, template)
  assert.equal(out.status, 0, out.stderr)
  assert.match(readFileSync(reportOf(dir), 'utf8'), /## 요약\n\n- 🔴 `04-3`[^\n]*\n[\s\S]*\n\n\*\*공통 원인 묶음\*\*[^\n]*\n\n- \*\*경계 미분리\*\* — `04-3` · `13-1`\n[\s\S]*\n## 도구 실행 결과\n/)
})

test('full이 아닌 실행의 틀에 {{synthesis}}가 있으면 채우지 않은 칸으로 거부한다', t => {
  const { dir } = readyRun(t)
  const template = join(dir, 'fast.md')
  writeFileSync(template, TEMPLATE.replace('## 실행 타임라인', '{{synthesis}}\n\n## 실행 타임라인'), 'utf8')
  const out = assemble(dir, template)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /채우지 않은 자리표시자가 있다: \{\{synthesis\}\}.*full만 쓴다/)
})
