import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { STEP_IDS, decideStep, failedToolsNotCompared } from '../scripts/lib/flow-steps.mjs'
import { FULL_SKILL_FILE, stepFile } from '../scripts/lib/full-skill.mjs'
import { inspectParts } from '../scripts/lib/report-parts.mjs'
import { segmentOf } from '../scripts/lib/task-ledger.mjs'

// 오케스트레이터가 SKILL을 기억으로 따라가지 않고, 기록에서 정한 다음 단계만 받는다(review-flow.mjs).
// 실제 실행 기록(2026-11-30 두 full 실행, 경로·내용을 뺀 단계 줄)을 한 줄씩 늘려 가며 재생해 단계 판정을 고정한다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FLOW = join(ROOT, 'scripts', 'review-flow.mjs')
const TIMELINE = join(ROOT, 'scripts', 'review-timeline.mjs')
const fixture = name => readFileSync(join(ROOT, 'tests', 'fixtures', 'flow', name), 'utf8').trim().split('\n').map(line => JSON.parse(line))

const at = (sec = 0) => new Date(Date.UTC(2026, 10, 30, 0, 0, sec)).toISOString()
const start = (extra = {}) => ({ at: at(), phase: 'run.start', host: 'opencode', rules: '/p/review-rules', workflow: 'full', mergeBase: 'a'.repeat(40), ...extra })
const ev = (phase, extra = {}) => ({ at: at(), phase, ...extra })
const tools = () => ['lint', 'typecheck', 'test'].map(name => ev('tool.start', { name, callId: `c-${name}` }))
const toolsDone = () => ['lint', 'typecheck', 'test'].map(name => ev('tool.done', { name, callId: `c-${name}` }))
const ALL_PARTS_OK = { plan: { ok: true }, findings: { ok: true }, synthesis: { ok: true }, timeline: { ok: true } }
/** 기록의 도구 호출을 모두 받았다는 `--wait --out` 결과 */
const collectedAll = events => ({ done: (events ?? []).filter(event => event?.phase === 'tool.start' || event?.phase === 'tool.queued').map(event => ({ callId: event.callId ?? event.name })), lost: [], running: [] })
const decide = (events, { ledger = {}, intent = true, verifyTargets = null, parts = null, collected = true, scope = { packageRoots: ['apps/frontend'] } } = {}) => decideStep({
  dir: '/r', run: 'code-review-full-x-2026-11-30', events, segmentIndex: events ? segmentOf(events)?.index ?? 0 : 0, verifyTargets, parts,
  toolResults: collected ? collectedAll(events) : null,
  files: { intent }, scope,
  ledger: { perTaskNotification: false, halted: null, ...ledger },
})

/** 실제 기록을 앞에서부터 한 줄씩 늘려 단계를 낸다. 대장 상태는 그 접두에 마지막 module.done·verify.done이 들었는지로 본다.
 *  두 실행 모두 리포트를 조립했으므로 render.start 뒤 조각은 맞는 것으로 둔다(조각 판정은 따로 시험한다). */
const replay = events => {
  const lastModule = events.findLastIndex(event => event.phase === 'module.done')
  const lastVerify = events.findLastIndex(event => event.phase === 'verify.done')
  return events.map((_, index) => {
    const prefix = events.slice(0, index + 1)
    const collected = prefix.some(event => event.phase === 'render.start')
    return decide(prefix, { ledger: { module: { complete: index >= lastModule }, verify: { complete: lastVerify >= 0 && index >= lastVerify } }, parts: ALL_PARTS_OK, collected })
  })
}

test('실제 기록을 재생하면 단계는 뒤로 가지 않고, 기록이 끝난 자리마다 맞는 단계가 나온다 — joint-graph(2026-11-30)', () => {
  const events = fixture('joint-graph-2026-11-30.jsonl')
  const steps = replay(events)
  const order = steps.map(one => STEP_IDS.indexOf(one.step))
  for (let i = 1; i < order.length; i += 1) assert.ok(order[i] >= order[i - 1], `${events[i].seq}번 줄 ${events[i].phase}: ${steps[i - 1].step} → ${steps[i].step}`)
  const stepAt = phase => steps[events.findIndex(event => event.phase === phase)].step
  // 이 실행은 도구를 디스패치 뒤에 띄웠다 — 새 흐름에서는 도구 셋을 띄우기 전에 다음으로 가지 않는다
  assert.equal(stepAt('modules.planned'), 'tools')
  assert.equal(steps[events.findIndex(event => event.phase === 'tool.start' && event.name === 'test')].step, 'dispatch')
  assert.equal(stepAt('dispatch.end'), 'verify-prepare')
  assert.equal(stepAt('crossverify.start'), 'verify')
  assert.equal(stepAt('crossverify.end'), 'synthesis')
  // 도구는 이미 끝났지만 결과를 받은 기록이 없다 — 결과 읽기 단계를 거친다(PR #117 리뷰)
  assert.equal(stepAt('synthesis.end'), 'tools-wait')
  assert.ok(steps.some(one => one.step === 'tools-wait' && one.instructions?.endsWith('tool-results.md')))
  assert.equal(stepAt('render.start'), 'report')
  assert.equal(stepAt('render.wrote'), 'end')
  assert.equal(steps.at(-1).step, 'finished')
  // 모듈을 다 받았지만 dispatch.end가 아직 없을 때는 대장을 한 번 더 부르라고 한다
  const beforeEnd = steps[events.findIndex(event => event.phase === 'dispatch.end') - 1]
  assert.equal(beforeEnd.step, 'dispatch')
  assert.equal(beforeEnd.closing, true)
})

test('7axis(2026-11-30)는 마지막 묶음 뒤 대장을 부르지 않아 dispatch.end가 없었다 — 흐름은 거기서 다음으로 가지 않는다', () => {
  const events = fixture('7axis-2026-11-30.jsonl')
  const steps = replay(events)
  const lastModule = events.findLastIndex(event => event.phase === 'module.done')
  const prepare = events.findIndex(event => event.phase === 'script.start' && event.script === 'prepare-verification')
  assert.equal(steps[lastModule].step, 'dispatch')
  assert.equal(steps[lastModule].closing, true)
  assert.equal(steps[prepare].step, 'dispatch', '검증 준비를 돌렸어도 dispatch.end 없이는 모듈 단계를 닫지 않는다')
  assert.match(steps[lastModule].do[0].command, /review-tasks\.mjs" next --stage module|review-tasks\.mjs next --stage module/)
  assert.equal(steps.at(-1).step, 'finished')
})

test('기록이 없으면 preflight, 의도 파일이 없으면 의도 수집, 도구는 셋 다 시작이나 건너뜀 기록이 있어야 넘어간다', () => {
  assert.equal(decide(null).step, 'preflight')
  assert.equal(decide([start()], { intent: false }).step, 'intent')
  const first = decide([start()])
  assert.equal(first.step, 'tools')
  assert.deepEqual(first.missing, ['lint', 'typecheck', 'test'])
  assert.deepEqual(first.packageRoots, ['apps/frontend'])
  // scope.json의 packageRoots는 { root, files }다 — 안내문에 폴더 이름이 나가야 한다(2.31.0은 [object Object]였다)
  const objects = decide([start()], { scope: { packageRoots: [{ root: 'apps/frontend', files: 3 }, { root: 'apps/admin', files: 1 }] } })
  assert.doesNotMatch(JSON.stringify(objects.do), /object Object/)
  assert.ok(objects.do[0].argv.includes('--queue'), '도구는 차례로 돌도록 --queue로 띄운다')
  // 명령은 오케스트레이터가 짜지 않는다 — 패키지 루트마다 그대로 부를 줄이 나가고, 명령 자리(`--` 뒤)는 비어 있다.
  // 2026-12-09 OpenCode 실행은 오케스트레이터가 짠 `npm --prefix … exec -- vitest`가 저장소 루트에서 돌아 실패했다.
  const launches = objects.do.filter(one => one.argv.some(arg => arg.endsWith('review-tool.mjs')))
  assert.deepEqual(launches.map(one => [one.argv[one.argv.indexOf('--package-root') + 1], one.argv[one.argv.indexOf('--name') + 1]]), [
    ['apps/frontend', 'lint'], ['apps/frontend', 'typecheck'], ['apps/frontend', 'test'],
    ['apps/admin', 'lint'], ['apps/admin', 'typecheck'], ['apps/admin', 'test'],
  ])
  assert.ok(launches.every(one => !one.argv.includes('--') && !/<[^>]*명령>/.test(one.command)), '채워 넣을 명령 자리가 없어야 한다')
  // 문서만 바뀐 패키지 루트(모노레포 루트의 docs)에서는 돌리지 않는다
  const monorepo = { packageRoots: [{ root: 'apps/frontend', files: 2 }, { root: '.', files: 3 }], files: ['apps/frontend/src/a.ts', 'apps/frontend/README.md', 'docs/a.md', 'docs/b.md', 'README.md'] }
  assert.deepEqual(decide([start()], { scope: monorepo }).toolRoots, ['apps/frontend'])
  assert.deepEqual(decide([start()], { scope: { ...monorepo, files: [...monorepo.files, 'tools/build.mjs'] } }).toolRoots, ['apps/frontend', '.'])
  // 의존성이 없는 루트 package.json은 아래 패키지의 스크립트를 넘겨 부르기만 한다 — 아래 패키지도 돌 때는 뺀다(같은 검사를 두 번 돌린다)
  const forwarding = { ...monorepo, packageRoots: [{ root: 'apps/frontend', files: 2, dependencies: 40 }, { root: '.', files: 4, dependencies: 0 }], files: [...monorepo.files, 'tools/build.mjs'] }
  assert.deepEqual(decide([start()], { scope: forwarding }).toolRoots, ['apps/frontend'])
  // 혼자 남으면 그대로 둔다 — 의존성 없이 node --test를 돌리는 패키지일 수 있다
  assert.deepEqual(decide([start()], { scope: { ...forwarding, files: ['tools/build.mjs', 'docs/a.md'] } }).toolRoots, ['.'])
  // 돌릴 폴더가 없으면(문서만 바뀜 · package.json 없음) 저장소 루트로 채우지 않고, 건너뛴 이유를 남기는 줄만 준다
  for (const scope of [{ ...monorepo, files: ['apps/frontend/README.md', 'docs/a.md'] }, { packageRoots: [], files: ['src/a.ts'] }]) {
    const none = decide([start()], { scope })
    assert.equal(none.step, 'tools')
    assert.deepEqual(none.toolRoots, [])
    assert.ok(none.do.length === 3 && none.do.every(one => one.argv.includes('reasonCode=no-package-root') && !one.argv.some(arg => arg.endsWith('review-tool.mjs'))), JSON.stringify(none.do))
  }
  // 차례를 기다리는 도구(tool.queued)도 띄운 것이다 — 시작하기를 기다리지 않고 다음 단계로 간다
  assert.equal(decide([start(), ...['lint', 'typecheck', 'test'].map(name => ev('tool.queued', { name, callId: `q-${name}` }))]).step, 'plan-modules')
  const partial = decide([start(), ev('tool.start', { name: 'lint' }), ev('tool.skipped', { name: 'test', reasonCode: 'no-script' })])
  assert.deepEqual(partial.missing, ['typecheck'])
  assert.equal(decide([start(), ...tools()]).step, 'plan-modules')
})

test('검색 계획은 완료 알림이 없는 호스트에서 첫 디스패치 전에, 있는 호스트에서는 첫 묶음을 띄운 뒤에 낸다', () => {
  const head = [start({ reuseSearch: 'planned' }), ...tools(), ev('modules.planned')]
  assert.equal(decide(head).step, 'reuse-register')
  const registered = [...head, ev('reuse.planned', { searchId: 's1' })]
  const opencode = decide(registered)
  assert.equal(opencode.step, 'reuse-plan')
  assert.equal(opencode.searchId, 's1')
  // 검사와 띄우기를 한 명령으로 낸다. 2026-12-17 실행은 check와 검색 띄우기를 `;`로 이어 불러, check가 계획의 틀린 곳을
  // 짚었는데도 검색이 떠서 plan-invalid로 끝났다. launch는 검사를 통과해야만 띄운다
  const shells = opencode.do.filter(item => item.kind === 'shell')
  assert.equal(shells.length, 1, JSON.stringify(opencode.do))
  assert.ok(shells[0].argv.some(arg => arg.endsWith('review-reuse.mjs')) && shells[0].argv.includes('launch'), shells[0].command)
  assert.deepEqual(shells[0].argv.slice(shells[0].argv.indexOf('--search-id'), shells[0].argv.indexOf('--search-id') + 2), ['--search-id', 's1'])
  assert.ok(shells[0].argv.includes('--out'), shells[0].command)
  assert.ok(!opencode.do.some(item => item.argv?.some(arg => arg.endsWith('review-tool.mjs')) || item.argv?.includes('check')), '검사와 띄우기를 따로 내지 않는다')
  assert.equal(decide(registered, { ledger: { perTaskNotification: true } }).step, 'dispatch')
  assert.equal(decide([...registered, ev('dispatch.start')], { ledger: { perTaskNotification: true } }).step, 'reuse-plan')
  assert.equal(decide([...registered, ev('reuse.start', { searchId: 's1' })]).step, 'dispatch')
})

// PR #125 리뷰: review-tool은 검색 프로세스를 띄우기 전에 `tool.start`를 남긴다. 흐름이 `reuse.start`만 보면 launch가 띄운 직후의
// next가 다시 띄우라는 단계를 냈고, 띄우기에 실패한 뒤에는 launch("이미 띄웠다")와 흐름("띄워라")이 서로 다른 답을 내 실행이 멈췄다.
test('검색을 띄웠는지는 launch와 같은 기준으로 본다 — 띄운 직후는 다음으로, 띄우지 못했으면 다시 띄우게 한다', () => {
  const registered = [start({ reuseSearch: 'planned' }), ...tools(), ev('modules.planned'), ev('reuse.planned', { searchId: 's1' })]
  const launched = [...registered, ev('tool.start', { name: 'reuse-search', callId: 'c1', detached: true })]
  assert.equal(decide(launched).step, 'dispatch')
  const failed = [...launched, ev('tool.done', { name: 'reuse-search', exit: null, treeSha: 'x', callId: 'c1', launched: false })]
  assert.equal(decide(failed).step, 'reuse-plan')
  assert.equal(decide([...failed, ev('tool.start', { name: 'reuse-search', callId: 'c2', detached: true })]).step, 'dispatch')
})

test('검증 대상이 없어 crossverify.start가 없으면 검증·집계를 건너뛰고, 렌더는 검증 꺼짐으로 그린다', () => {
  const prepared = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done')]
  // 대상 수를 모르면 건너뛰지 않는다 — 준비 스크립트는 script.done 뒤에 crossverify.start를 남긴다
  const unknown = decide(prepared, { ledger: { module: { complete: true } } })
  assert.equal(unknown.step, 'verify-prepare')
  assert.match(unknown.note, /counts\.verify/)
  const synthesis = decide(prepared, { ledger: { module: { complete: true } }, verifyTargets: 0 })
  assert.equal(synthesis.step, 'synthesis')
  assert.ok(!synthesis.done.includes('verify'))
  const render = decide([...prepared, ev('synthesis.start'), ev('synthesis.end'), ...toolsDone()], { ledger: { module: { complete: true } }, verifyTargets: 0 })
  assert.equal(render.step, 'render')
  const renderer = render.do.find(one => one.argv?.some(arg => String(arg).endsWith('render-findings.mjs')))
  assert.ok(renderer.argv.includes('disabled'))
  assert.ok(!renderer.argv.includes('--verdicts'))
})

test('렌더 단계의 스냅숏 명령은 렌더러와 같은 규칙 경로·검증 상태를 준다', () => {
  const rendered = verified => {
    const events = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
      ev('script.start', { script: 'prepare-verification' }), ev('script.done'),
      ...(verified ? [ev('crossverify.start'), ev('crossverify.end')] : []), ev('synthesis.start'), ev('synthesis.end'), ...toolsDone()]
    const decision = decide(events, { ledger: { module: { complete: true }, verify: { complete: true } }, verifyTargets: verified ? 3 : 0 })
    assert.equal(decision.step, 'render')
    const of = name => decision.do.find(one => one.argv?.some(arg => String(arg).endsWith(name))).argv
    return { snapshot: of('review-snapshot.mjs'), renderer: of('render-findings.mjs') }
  }
  const valueOf = (argv, flag) => argv[argv.indexOf(flag) + 1]
  for (const verified of [true, false]) {
    const { snapshot, renderer } = rendered(verified)
    assert.equal(valueOf(snapshot, '--rules'), '/p/review-rules')
    assert.equal(valueOf(snapshot, '--verification-state'), verified ? 'ran' : 'disabled')
    assert.equal(valueOf(snapshot, '--verification-state'), valueOf(renderer, '--verification-state'))
    assert.equal(valueOf(snapshot, '--rules'), valueOf(renderer, '--rules'))
  }
})

test('render.start만 있고 조각이 없거나 틀리면 조립으로 가지 않고, 빠진 조각의 명령만 다시 낸다', () => {
  const events = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end'), ...toolsDone(), ev('render.start')]
  const opts = parts => ({ ledger: { module: { complete: true } }, verifyTargets: 0, parts })
  const scriptsOf = decision => decision.do.map(one => basename(String(one.argv?.[1] ?? '')))

  // 조각 정보가 없으면(스냅숏이 실패해 아무것도 안 썼다) 넷 다 다시 — render.start는 다시 남기지 않는다
  const none = decide(events, opts(null))
  assert.equal(none.step, 'render')
  assert.deepEqual(none.missing, ['plan', 'findings', 'synthesis', 'timeline'])
  assert.deepEqual(scriptsOf(none), ['review-snapshot.mjs', 'render-findings.mjs', 'review-timeline.mjs'])
  assert.ok(!none.do.some(one => one.argv?.includes('render.start')))

  // 스냅숏만 틀리면 스냅숏만, 공통 원인 묶음만 틀리면 그것을 쓰는 렌더러만
  const planOnly = decide(events, opts({ ...ALL_PARTS_OK, plan: { ok: false, problem: '이 실행의 스냅숏 블록이 아니다' } }))
  assert.deepEqual(scriptsOf(planOnly), ['review-snapshot.mjs'])
  assert.equal(planOnly.problems[0].problem, '이 실행의 스냅숏 블록이 아니다')
  const synthesisOnly = decide(events, opts({ ...ALL_PARTS_OK, synthesis: { ok: false } }))
  assert.deepEqual(scriptsOf(synthesisOnly), ['render-findings.mjs'])

  assert.equal(decide(events, opts(ALL_PARTS_OK)).step, 'report')
})

test('도구가 아직 돌고 있으면 렌더 전에 기다리게 한다 — 기존 구현 검색은 도구로 세지 않는다', () => {
  const events = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end'),
    ev('tool.start', { name: 'reuse-search', callId: 'r' })]
  const waiting = decide(events, { ledger: { module: { complete: true } }, verifyTargets: 0 })
  assert.equal(waiting.step, 'tools-wait')
  assert.deepEqual(waiting.running.sort(), ['lint', 'test', 'typecheck'])
  assert.equal(decide([...events, ...toolsDone()], { ledger: { module: { complete: true } }, verifyTargets: 0 }).step, 'render')
})

test('대장이 멈춘 실행(halted)은 남은 모듈을 기다리지 않고 받은 결과로 검증 준비로 간다', () => {
  const events = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start')]
  assert.equal(decide(events, { ledger: { halted: { reason: 'max-duration' } } }).step, 'verify-prepare')
})

test('CLI는 기록을 바꾸지 않는다 — 몇 번을 불러도 같은 답이고 사이드카가 그대로다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'review-flow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-x-2026-11-30'
  const none = spawnSync(process.execPath, [FLOW, 'next', '--dir', dir, '--run', run], { encoding: 'utf8' })
  assert.equal(none.status, 0, none.stderr)
  assert.equal(JSON.parse(none.stdout).step, 'preflight')

  const log = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', run, '--phase', 'run.start', '--data',
    JSON.stringify({ host: 'opencode', rules: join(ROOT, 'review-rules'), version: 't', branch: 'b', changedFiles: 1, workflow: 'full', runId: 'r-1', correctness: 'off' })], { encoding: 'utf8' })
  assert.equal(log.status, 0, log.stderr)
  writeFileSync(join(dir, '.timing', `${run}.intent.md`), '## 변경 의도\n없음\n', 'utf8')
  const sidecar = join(dir, '.timing', `${run}.jsonl`)
  const hash = () => createHash('sha256').update(readFileSync(sidecar)).digest('hex')
  const before = hash()
  const first = spawnSync(process.execPath, [FLOW, 'next', '--dir', dir, '--run', run], { encoding: 'utf8' })
  const second = spawnSync(process.execPath, [FLOW, 'next', '--dir', dir, '--run', run], { encoding: 'utf8' })
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stdout, second.stdout)
  assert.equal(JSON.parse(first.stdout).step, 'tools')
  assert.equal(hash(), before)

  const bad = spawnSync(process.execPath, [FLOW, 'next', '--dir', dir, '--run', `${run}.md`], { encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /확장자를 붙이지 않는다/)
})

test('조각 검사 — 없거나, 다른 실행의 것이거나, 이 구간의 render.start보다 먼저 쓴 조각은 맞지 않은 것으로 낸다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'review-flow-parts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-x-2026-11-30'
  mkdirSync(join(dir, '.timing'), { recursive: true })
  const sidecar = join(dir, '.timing', `${run}.jsonl`)
  const renderAt = new Date(Date.now() - 60_000)
  const events = [
    { phase: 'run.start', at: new Date(renderAt.getTime() - 60_000).toISOString(), workflow: 'full', runId: 'r-1' },
    { phase: 'render.start', at: renderAt.toISOString() },
  ]
  const part = name => join(dir, '.timing', `${run}.${name}.md`)
  const inspect = () => inspectParts({ dir, run, events, segmentIndex: 0, sidecar })

  assert.equal(inspectParts({ dir, run, events: events.slice(0, 1), segmentIndex: 0, sidecar }), null, 'render.start 전에는 판정하지 않는다')
  const none = inspect()
  assert.deepEqual(Object.keys(none), ['plan', 'findings', 'synthesis', 'timeline'])
  assert.ok(Object.values(none).every(one => one.ok === false && /없다/.test(one.problem)))

  const mark = '실행 ID `r-1`'
  const findingsText = `지적\n출처: ${mark}\n`
  writeFileSync(part('plan'), `블록\n출처: .timing/${run}.snapshot.json · ${mark}\n`, 'utf8')
  writeFileSync(part('findings'), findingsText, 'utf8')
  writeFileSync(part('synthesis'), `묶음\n출처: ${mark}\n`, 'utf8')
  writeFileSync(part('timeline'), `표\n> 출처: \`${sidecar}\` · 이벤트 ${events.length}개 · 마지막 \`render.start\`\n`, 'utf8')
  // 판정 · 요약의 재료가 같은 조각에 딸려 있다 — 렌더 결과 · 스냅숏 JSON이 없으면 조각이 맞아도 맞지 않은 것이다
  assert.match(inspect().findings.problem, /render\.json이 없다/)
  assert.match(inspect().plan.problem, /snapshot\.json이 없다/)
  const renderJson = join(dir, '.timing', `${run}.render.json`)
  const renderFacts = text => JSON.stringify({ runId: 'r-1', findingsSha256: createHash('sha256').update(text).digest('hex'), entries: [] })
  writeFileSync(renderJson, renderFacts(findingsText), 'utf8')
  writeFileSync(join(dir, '.timing', `${run}.snapshot.json`), JSON.stringify({ run: { runId: 'r-1' }, status: 'complete', scope: { modules: [] } }), 'utf8')
  assert.ok(Object.values(inspect()).every(one => one.ok === true), JSON.stringify(inspect()))
  // 상세 지적만 다시 썼다 — 렌더 결과는 앞 렌더의 것이다
  writeFileSync(renderJson, renderFacts('앞 렌더의 지적\n'), 'utf8')
  assert.match(inspect().findings.problem, /다른 렌더의 결과다/)
  writeFileSync(renderJson, renderFacts(findingsText), 'utf8')

  // 앞 구간(부분 보고)의 조각 — 실행 ID는 같지만 이 구간의 render.start보다 먼저 썼다
  const before = new Date(renderAt.getTime() - 30_000)
  utimesSync(part('plan'), before, before)
  assert.match(inspect().plan.problem, /먼저 쓴 조각/)
  writeFileSync(part('plan'), `블록\n출처: .timing/${run}.snapshot.json · ${mark}\n`, 'utf8')

  writeFileSync(part('findings'), '지적\n출처: 실행 ID `r-2`\n', 'utf8')
  assert.match(inspect().findings.problem, /이 실행.*상세 지적이 아니다/)
  // 기록이 늘면 타임라인 표는 낡는다
  const later = inspectParts({ dir, run, events: [...events, { phase: 'tool.done', at: new Date().toISOString() }], segmentIndex: 0, sidecar })
  assert.match(later.timeline.problem, /이벤트 2개일 때 뽑은 표/)
})

test('렌더 단계가 내는 스냅숏 명령은 인자 검사를 지나간다 — 규칙 경로·검증 상태 누락으로 멈추지 않는다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'review-flow-snapshot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-x-2026-11-30'
  const log = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', run, '--phase', 'run.start', '--data',
    JSON.stringify({ host: 'opencode', rules: join(ROOT, 'review-rules'), version: 't', branch: 'b', changedFiles: 1, workflow: 'full', runId: 'r-1', correctness: 'off' })], { encoding: 'utf8' })
  assert.equal(log.status, 0, log.stderr)
  const events = readFileSync(join(dir, '.timing', `${run}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const tail = [...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end'), ...toolsDone()]
  const decision = decideStep({ dir, run, events: [...events, ...tail], segmentIndex: 0, verifyTargets: 0, files: { intent: true }, scope: null, toolResults: collectedAll([...events, ...tail]),
    ledger: { perTaskNotification: false, halted: null, module: { complete: true } }, parts: null })
  assert.equal(decision.step, 'render')
  const argv = decision.do.find(one => one.argv?.some(arg => String(arg).endsWith('review-snapshot.mjs'))).argv
  const ran = spawnSync(process.execPath, argv.slice(1), { encoding: 'utf8' })
  // routed 출력이 없는 임시 실행이라 그 자리에서 멈춘다 — 그 앞의 인자 검사는 모두 지나갔다
  assert.doesNotMatch(ran.stderr, /--rules|--verification-state|unknown flag|needs a value/)
  assert.match(ran.stderr, /routed 출력이 없다/)
})

test('단계마다 지시 파일이 있고, SKILL은 역할과 반복만 남겨 15KB 아래다', () => {
  for (const step of STEP_IDS.filter(id => id !== 'finished')) {
    const path = stepFile(step)
    assert.ok(path && existsSync(path), `${step}의 지시 파일이 없다`)
  }
  assert.equal(stepFile('finished'), null)
  assert.ok(statSync(FULL_SKILL_FILE).size < 15 * 1024, `SKILL.md가 ${statSync(FULL_SKILL_FILE).size}바이트다`)
  // 모듈 리뷰어 지시는 오케스트레이터의 SKILL에 싣지 않는다 — 대장이 module-prompt.md에서 읽는다
  assert.doesNotMatch(readFileSync(FULL_SKILL_FILE, 'utf8'), /MODULE_PROMPT:BEGIN/)
  // 결정마다 그 단계의 지시 파일 경로가 붙는다
  assert.equal(decide(null).instructions, stepFile('preflight'))
  assert.equal(decide([start()]).instructions, stepFile('tools'))
})

test('resume으로 연 구간의 검증 준비는 앞 구간 판정을 버리고, 근거·재확인 파일이 있으면 렌더러에 넘긴다', () => {
  const first = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'), ev('run.end'), ev('run.resume')]
  const resumed = [...first, ev('dispatch.start'), ev('dispatch.end')]
  const prepare = decideStep({ dir: '/r', run: 'code-review-full-x-2026-11-30', events: resumed, segmentIndex: segmentOf(resumed).index,
    files: { intent: true }, scope: null, ledger: { perTaskNotification: false, halted: null, module: { complete: true } } })
  assert.equal(prepare.step, 'verify-prepare')
  assert.ok(prepare.do[0].argv.includes('--discard-verdicts'))
  const fresh = decide([start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end')], { ledger: { module: { complete: true } } })
  assert.ok(!fresh.do[0].argv.includes('--discard-verdicts'))

  const ready = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end'), ...toolsDone()]
  const render = decideStep({ dir: '/r', run: 'code-review-full-x-2026-11-30', events: ready, segmentIndex: 0, verifyTargets: 0, toolResults: collectedAll(ready),
    files: { intent: true, evidence: true, rechecks: true }, scope: null, ledger: { perTaskNotification: false, halted: null, module: { complete: true } } })
  const renderer = render.do.find(one => one.argv?.some(arg => String(arg).endsWith('render-findings.mjs'))).argv
  assert.ok(renderer.includes('--evidence') && renderer.includes('--rechecks'))
})

test('도구가 일찍 끝났어도 결과를 받기 전에는 렌더로 가지 않는다 — 다시 돌린 도구는 다시 받는다', () => {
  const events = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end'), ...toolsDone()]
  const opts = { ledger: { module: { complete: true } }, verifyTargets: 0 }
  const waiting = decide(events, { ...opts, collected: false })
  assert.equal(waiting.step, 'tools-wait')
  assert.deepEqual(waiting.running, [])
  assert.deepEqual(waiting.uncollected.sort(), ['c-lint', 'c-test', 'c-typecheck'])
  assert.ok(waiting.do[0].argv.includes('--out'))
  assert.equal(decide(events, opts).step, 'render')
  // 받은 뒤 test를 다시 돌렸으면 그 호출은 아직 받지 않았다
  const rerun = [...events, ev('tool.start', { name: 'test', callId: 'c-test-2' }), ev('tool.done', { name: 'test', callId: 'c-test-2' })]
  const stale = decideStep({ dir: '/r', run: 'code-review-full-x-2026-11-30', events: rerun, segmentIndex: 0, verifyTargets: 0, files: { intent: true }, scope: null,
    ledger: { perTaskNotification: false, halted: null, module: { complete: true } }, toolResults: collectedAll(events) })
  assert.deepEqual(stale.uncollected, ['c-test-2'])
})

test('검증을 끈 실행(run.start.verify: off)은 대상이 있어도 준비 뒤 검증 없이 종합으로 간다', () => {
  const prepared = [start({ verify: 'off' }), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done')]
  assert.equal(decide(prepared, { ledger: { module: { complete: true } }, verifyTargets: 1 }).step, 'synthesis')
  // 끄지 않은 실행은 대상이 있는데 crossverify.start가 없으면 준비에 머문다
  const on = [start({ verify: 'selective' }), ...prepared.slice(1)]
  assert.equal(decide(on, { ledger: { module: { complete: true } }, verifyTargets: 1 }).step, 'verify-prepare')
})

// 2026-12-02 실행(2.30.0, michelo.studio PR #642)에서 본 것 넷.

// 실패 비교 판정. 기록은 review-tool.mjs가 남기는 모양 그대로 만든다: tool.start(name · callId · command · compares · tree),
// tool.done(exit · treeSha).
const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)
const MB_SHA = 'c'.repeat(40)
const ran = (name, callId, exit, extra = {}) => {
  const { treeSha = HEAD_SHA, command = `npm --prefix apps/frontend run ${name}`, compares, tree, noResult = false, done = {} } = extra
  return [
    ev('tool.start', { name, callId, command, ...(compares ? { compares, tree } : {}) }),
    ev('tool.done', { name, callId, ...(noResult ? {} : { exit, treeSha }), ...(compares ? { compares, tree } : {}), ...done }),
  ]
}
const untilTools = () => [start(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
  ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end')]
const afterTools = (...calls) => {
  const events = [...untilTools(), ...calls.flat()]
  return decideStep({ dir: '/r', run: 'code-review-full-x-2026-11-30', events, segmentIndex: 0, verifyTargets: 0, files: { intent: true }, scope: null,
    ledger: { perTaskNotification: false, halted: null, module: { complete: true } }, toolResults: collectedAll(events) })
}
const passing = () => [ran('lint', 'c-lint', 0), ran('typecheck', 'c-type', 0)]

test('실패한 도구 호출은 그 호출을 가리키는 비교나 이유가 있어야 렌더로 간다', () => {
  // test만 실패했다 — 받았어도 넘어가지 않고, 실패한 호출과 할 일 셋(판단 · 비교 실행 · 이유 기록)을 낸다
  const failed = afterTools(...passing(), ran('test', 'c-test', 1))
  assert.equal(failed.step, 'tools-wait')
  assert.deepEqual(failed.failed.map(one => [one.name, one.callId, one.exit, one.need]), [['test', 'c-test', 1, 'compare']])
  assert.deepEqual(failed.do.map(one => one.kind), ['judge', 'shell', 'shell'])
  const compare = failed.do[1].argv
  assert.equal(compare[compare.indexOf('--compares') + 1], 'c-test')
  assert.ok(compare.includes('--tree') && compare.includes('--repo'))
  assert.ok(failed.do[2].argv.includes('tool.uncompared') && failed.do[2].argv.includes('callId=c-test'))
  assert.ok(failed.do[0].materials.some(file => file.includes('.tool.test.c-test.log')))
  // 시간 초과처럼 종료 코드가 없는 끝도 실패다
  assert.equal(afterTools(...passing(), ran('test', 'c-test', null)).step, 'tools-wait')
  // 다 통과했으면 그대로 렌더
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 0)).step, 'render')
  // 같은 명령을 다시 돌려 통과했으면 실패가 아니다
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-test-2', 0)).step, 'render')
  // merge-base에서 돌린 비교가 있으면 넘어간다 — 그 결과가 실패여도 답은 나온 것이다(원래 있던 실패)
  const onMergeBase = exit => ran('test', 'c-mb', exit, { treeSha: MB_SHA, compares: 'c-test', tree: 'merge-base' })
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), onMergeBase(1)).step, 'render')
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), onMergeBase(0)).step, 'render')
  // --compares 없이 다른 트리에서 돌린 것은 비교로 세지 않는다 — 어느 실패의 비교인지 기록에 없다
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-other', 0, { treeSha: MB_SHA, command: 'npx vitest run a.test.ts' })).step, 'tools-wait')
  // 같은 명령이어도 마찬가지다 — baseline의 통과가 리뷰한 트리의 실패를 지우지 않고, baseline의 실패가 새 실패로 늘지도 않는다
  for (const exit of [0, 1]) {
    const unlinked = afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-base', exit, { treeSha: MB_SHA }))
    assert.deepEqual(unlinked.failed.map(one => [one.callId, one.unlinked]), [['c-test', ['c-base']]])
    assert.match(unlinked.do.at(-1).what, /--compares c-test/)
  }
  // test-rerun처럼 이름이 다른 호출은 도구로 세지 않는다
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 0), ran('test-rerun', 'c-r', 1)).step, 'render')
})

// PR #118 리뷰가 재현한 셋. 처음 판정은 셋 모두 render를 냈다.
test('한 패키지의 test 통과가 다른 패키지의 test 실패를 가리지 않는다', () => {
  const frontend = ran('test', 'c-fe', 1, { command: 'npm --prefix apps/frontend test' })
  const backend = ran('test', 'c-be', 0, { command: 'npm --prefix apps/desktop test' })
  const out = afterTools(...passing(), frontend, backend)
  assert.equal(out.step, 'tools-wait')
  assert.deepEqual(out.failed.map(one => [one.callId, one.command]), [['c-fe', 'npm --prefix apps/frontend test']])
  // 두 패키지가 다 실패했으면 둘 다 따로 풀어야 한다 — 하나의 비교가 다른 하나를 풀지 않는다
  const both = afterTools(...passing(), frontend, ran('test', 'c-be', 1, { command: 'npm --prefix apps/desktop test' }),
    ran('test', 'c-mb', 1, { treeSha: MB_SHA, compares: 'c-fe', tree: 'merge-base' }))
  assert.deepEqual(both.failed.map(one => one.callId), ['c-be'])
})

test('base에 합친 트리에서도 실패하면 base 끝 결과나 이유가 더 있어야 한다(C-6)', () => {
  const merged = exit => ran('test', 'c-merged', exit, { treeSha: BASE_SHA, compares: 'c-test', tree: 'merged' })
  // 합친 트리에서 통과 — base를 따라잡지 않아 난 실패다. 풀린다
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), merged(0)).step, 'render')
  // 합친 트리에서도 실패 — 이 변경이 만든 것인지 아직 모른다
  const still = afterTools(...passing(), ran('test', 'c-test', 1), merged(1))
  assert.equal(still.step, 'tools-wait')
  assert.equal(still.failed[0].need, 'base-tip')
  assert.deepEqual(still.failed[0].comparisons, [{ callId: 'c-merged', tree: 'merged', exit: 1 }])
  const again = still.do[1].argv
  assert.equal(again[again.indexOf('--tree') + 1], 'base-tip')
  assert.match(still.do[0].what ?? JSON.stringify(still.do[0]), /base 끝/)
  // base 끝은 합친 트리와 sha가 같다 — tree로 가른다. 결과가 있으면 풀린다
  const tip = ran('test', 'c-tip', 0, { treeSha: BASE_SHA, compares: 'c-test', tree: 'base-tip' })
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), merged(1), tip).step, 'render')
  // 또는 base 끝을 재지 못한 이유
  const excuse = ev('tool.uncompared', { name: 'test', callId: 'c-test', reasonCode: 'no-comparison-tree', reason: 'base 끝 worktree에서 npm ci가 EPERM으로 실패했다' })
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), merged(1), [excuse]).step, 'render')
})

// PR #127 리뷰 1: 리포트의 도구 표는 도는 동안 대상이 바뀐 호출을 리뷰 대상의 결과로 세지 않는데, 이 판정은 커밋만 견줘
// 같은 명령을 다시 돌린 호출이 도는 동안 바뀐 파일로 통과하자 앞선 실패를 지웠다. 비교 트리가 도는 동안 바뀐 비교도 답으로 셌다.
test('도는 동안 대상이 바뀐 호출과 끝난 뒤 대상을 재지 못한 호출은 실패를 지우지도, 비교로 세지도 않는다', () => {
  const changed = { changedDuringRun: { head: HEAD_SHA, worktree: `sha256:${'d'.repeat(64)}` } }
  const rerun = afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-again', 0, { done: changed }))
  assert.equal(rerun.step, 'tools-wait')
  assert.deepEqual(rerun.failed.map(one => [one.callId, one.unsettled]), [['c-test', ['c-again']]])
  assert.match(JSON.stringify(rerun.do), /c-again[^"]*도는 동안 대상이 바뀌었거나 끝난 뒤 대상을 재지 못해/)
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-again', 0, { done: { remeasureFailed: true } })).step, 'tools-wait')
  // 비교 트리가 도는 동안 바뀐 비교는 답이 아니다
  const shaky = afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-mb', 0, { treeSha: MB_SHA, compares: 'c-test', tree: 'merge-base', done: changed }))
  assert.equal(shaky.step, 'tools-wait')
  assert.deepEqual([shaky.failed[0].unsettled, shaky.failed[0].comparisons], [['c-mb'], undefined])
  // 바뀌지 않은 재실행의 통과는 앞선 실패를 지운다(같은 범위의 마지막 결과)
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-again', 0)).step, 'render')
  // 리뷰 대상은 run.start의 head · worktree다 — 커밋하지 않은 파일이 다른 트리에서 시작한 호출의 통과는 실패를 지우지 않는다
  const decideFrom = (...calls) => {
    const events = [start({ head: HEAD_SHA, worktree: 'clean' }), ...untilTools().slice(1), ...calls.flat()]
    return decideStep({ dir: '/r', run: 'code-review-full-x-2026-11-30', events, segmentIndex: 0, verifyTargets: 0, files: { intent: true }, scope: null,
      ledger: { perTaskNotification: false, halted: null, module: { complete: true } }, toolResults: collectedAll(events) })
  }
  const elsewhere = decideFrom(...passing(), ran('test', 'c-test', 1), ran('test', 'c-dirty', 0, { done: { worktree: `sha256:${'e'.repeat(64)}` } }))
  assert.deepEqual(elsewhere.failed.map(one => [one.callId, one.unlinked]), [['c-test', ['c-dirty']]])
})

test('결과를 읽지 못한 비교 호출은 비교로 세지 않는다', () => {
  // 종료 기록은 있지만 어느 트리에서 어떤 코드로 끝났는지 없다(--wait가 「결과 파일이 없다」만 돌려준 경우)
  const lostResult = ran('test', 'c-mb', undefined, { compares: 'c-test', tree: 'merge-base', noResult: true })
  const out = afterTools(...passing(), ran('test', 'c-test', 1), lostResult)
  assert.equal(out.step, 'tools-wait')
  assert.deepEqual(out.failed[0].unreadable, ['c-mb'])
  assert.equal(out.do.at(-1).kind, 'judge')
  assert.ok(out.do.at(-1).materials.some(file => file.includes('.tool.test.c-mb.log')))
  // 시간 초과로 끊긴 비교(코드 없음)도 답이 아니다
  assert.equal(afterTools(...passing(), ran('test', 'c-test', 1), ran('test', 'c-mb', null, { treeSha: MB_SHA, compares: 'c-test', tree: 'merge-base' })).step, 'tools-wait')
  // 실패한 호출 자신의 결과 파일이 유실돼도 종료 기록의 코드로 실패를 안다
  const events = [...untilTools(), ...passing().flat(), ...ran('test', 'c-test', 1)]
  const noFile = { done: [{ callId: 'c-lint' }, { callId: 'c-type' }, { name: 'test', callId: 'c-test', note: '결과 파일이 없다 — 로그를 본다' }], lost: [], running: [] }
  assert.deepEqual(failedToolsNotCompared(events, noFile).map(one => one.callId), ['c-test'])
})

test('비교하지 않은 이유는 실패한 호출을 가리키고 확인한 내용이 있어야 받는다', () => {
  const failing = ran('test', 'c-test', 1)
  const excuse = extra => [ev('tool.uncompared', { name: 'test', reasonCode: 'no-comparison-tree', ...extra })]
  // 이름과 코드만으로는 넘어가지 않는다 — 처음 판정은 이것을 받았다
  assert.equal(afterTools(...passing(), failing, excuse({})).step, 'tools-wait')
  assert.equal(afterTools(...passing(), failing, excuse({ callId: 'c-test' })).step, 'tools-wait')
  assert.equal(afterTools(...passing(), failing, excuse({ callId: 'c-test', reason: '   ' })).step, 'tools-wait')
  assert.equal(afterTools(...passing(), failing, excuse({ reason: 'merge-base worktree에서 npm ci가 실패했다' })).step, 'tools-wait')
  // 다른 호출을 가리키는 이유는 이 실패를 풀지 않는다
  assert.equal(afterTools(...passing(), failing, excuse({ callId: 'c-lint', reason: 'merge-base worktree에서 npm ci가 실패했다' })).step, 'tools-wait')
  // 목록에 없는 코드는 받지 않는다
  assert.equal(afterTools(...passing(), failing, [ev('tool.uncompared', { name: 'test', callId: 'c-test', reasonCode: 'slow', reason: '20분이 걸린다' })]).step, 'tools-wait')
  assert.equal(afterTools(...passing(), failing, excuse({ callId: 'c-test', reason: 'merge-base worktree에서 npm ci가 ERESOLVE로 실패했다' })).step, 'render')
})

test('tool.uncompared는 표에 있고 reasonCode는 닫힌 목록이다 — 빠진 필드와 목록 밖 값을 알린다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'review-flow-uncompared-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-x-2026-12-02'
  mkdirSync(join(dir, '.timing'), { recursive: true })
  writeFileSync(join(dir, '.timing', `${run}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), seq: 1, phase: 'run.start', host: 'opencode', rules: '/p/review-rules', version: 't', branch: 'b', changedFiles: 1 })}\n`, 'utf8')
  const log = (...sets) => spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', run, '--phase', 'tool.uncompared', ...sets.flatMap(set => ['--set', set])], { encoding: 'utf8' })
  const ok = log('name=test', 'callId=e559c9fd', 'reasonCode=no-comparison-tree', 'reason=merge-base worktree에 의존성을 설치하지 못했다')
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stderr.trim(), '')
  // 목록 밖 값과 빠진 필드는 기록 스크립트가 경고한다(줄은 남는다) — 흐름은 그런 줄을 이유로 치지 않는다(위 테스트)
  assert.match(log('name=test', 'callId=e559c9fd', 'reasonCode=slow', 'reason=오래 걸린다').stderr, /no-comparison-tree/)
  assert.match(log('name=test', 'reasonCode=no-comparison-tree').stderr, /callId|reason/)
})

test('리포트를 조립한 뒤에는 조각이 낡았다고 render로 돌아가지 않는다', () => {
  const events = [start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('synthesis.start'), ev('synthesis.end'), ...toolsDone(), ev('render.start')]
  const opts = { ledger: { module: { complete: true } }, verifyTargets: 0 }
  // render.wrote를 남기면 타임라인 조각은 기록보다 한 줄 낡는다(조각 검사가 그렇게 본다)
  const staleTimeline = { ...ALL_PARTS_OK, timeline: { ok: false, problem: '타임라인 조각이 기록보다 낡았다' } }
  assert.equal(decide(events, { ...opts, parts: staleTimeline }).step, 'render')
  assert.equal(decide([...events, ev('render.wrote')], { ...opts, parts: staleTimeline }).step, 'end')
})

test('디스패치와 검증 단계는 묶음을 받는 명령 하나(collect)를 낸다 — bind · done을 따로 내지 않는다', () => {
  const dispatching = decide([start(), ...tools(), ev('modules.planned')], { ledger: { module: { complete: false } } })
  assert.equal(dispatching.step, 'dispatch')
  assert.deepEqual(dispatching.do.map(one => one.argv[2]), ['next', 'collect'])
  assert.ok(dispatching.do[1].argv.includes('--items') && dispatching.do[1].argv.includes('module'))
  const verifying = decide([start(), ...tools(), ev('modules.planned'), ev('dispatch.start'), ev('dispatch.end'),
    ev('script.start', { script: 'prepare-verification' }), ev('script.done'), ev('crossverify.start')], { ledger: { module: { complete: true }, verify: { complete: false } }, verifyTargets: 2 })
  assert.equal(verifying.step, 'verify')
  assert.deepEqual(verifying.do.map(one => one.argv[2]), ['next', 'collect'])
  assert.ok(verifying.do[1].argv.includes('verify'))
})

test('SKILL은 계약 문서를 읽으라고 하지 않는다', () => {
  const skill = readFileSync(FULL_SKILL_FILE, 'utf8')
  assert.match(skill, /오케스트레이터는 이 문서를 읽지 않는다/)
  assert.doesNotMatch(skill, /workflow-contract\.md`\*\* 를 따른다/)
})

// PR #119 리뷰: 사라진 호출을 다시 돌리면 새 callId가 붙는다. 원래 callId의 끝만 기다리면 다시 돌려 성공해도 tools-wait가
// 끝나지 않았다. 반대로 다시 돌리지 않았으면 그 도구의 결과 없이 넘어가면 안 된다.
test('사라진 도구는 다시 돌리거나 돌리지 않는 이유를 남겨야 넘어가고, 다시 돌렸으면 원래 호출을 기다리지 않는다', () => {
  const command = 'npm --prefix apps/frontend run test'
  const queued = ev('tool.queued', { name: 'test', callId: 'q-test', command })
  const at = (calls, toolResults) => {
    const events = [...untilTools(), ...passing().flat(), ...calls.flat()]
    return decideStep({ dir: '/r', run: 'code-review-full-x-2026-11-30', events, segmentIndex: 0, verifyTargets: 0, files: { intent: true }, scope: null,
      ledger: { perTaskNotification: false, halted: null, module: { complete: true } }, toolResults })
  }
  const collected = extra => ({ done: [{ callId: 'c-lint' }, { callId: 'c-type' }, ...extra], lost: [{ name: 'test', callId: 'q-test', reason: '사라졌다' }], running: [] })
  const lost = at([queued], collected([]))
  assert.equal(lost.step, 'tools-wait')
  assert.deepEqual(lost.lost.map(one => [one.name, one.callId, one.command]), [['test', 'q-test', command]])
  assert.equal(lost.running, undefined, '사라진 호출은 도는 것으로 세지 않는다')
  assert.ok(lost.do[0].argv.includes(command) && !lost.do[0].argv.includes('--detach'))

  const rerun = at([queued, ran('test', 'c-test2', 0, { command })], collected([{ callId: 'c-test2', exit: 0 }]))
  assert.notEqual(rerun.step, 'tools-wait', JSON.stringify(rerun))
  // 다른 패키지의 test를 돌린 것은 대신한 것이 아니다
  const other = at([queued, ran('test', 'c-other', 0, { command: 'npm --prefix apps/admin run test' })], collected([{ callId: 'c-other', exit: 0 }]))
  assert.equal(other.step, 'tools-wait')
  assert.deepEqual(other.lost.map(one => one.callId), ['q-test'])
  const skipped = at([queued, ev('tool.skipped', { name: 'test', reasonCode: 'deps-missing' })], collected([]))
  assert.notEqual(skipped.step, 'tools-wait')
})
