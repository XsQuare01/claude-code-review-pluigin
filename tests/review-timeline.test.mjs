import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 리뷰가 스스로 남기는 실행 타임라인(C-9)을 고정한다.
//
// 왜 있는가: 2026-06부터 3개월간 "30분 걸리고 파일이 생성되지 않음"이 반복됐는데,
// 어느 단계에서 멈췄는지가 아무 데도 남지 않아 매번 처음부터 추측했다. 리포트
// 안에 타임라인을 적으면 렌더가 죽는 순간 함께 사라지므로, 사이드카에 한 줄씩
// append한다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'review-timeline.mjs')
const RUN = 'code-review-full-feat-x-2026-09-01'

const freshDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'timeline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const log = (dir, phase, data) => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', RUN, '--phase', phase,
  ...(data ? ['--data', JSON.stringify(data)] : []),
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const summary = dir => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', RUN, '--summary',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const linesOf = dir => readFileSync(join(dir, '.timing', `${RUN}.jsonl`), 'utf8')
  .split('\n').filter(Boolean).map(line => JSON.parse(line))

test('에이전트 부재로 검토하지 않고 끝낸 실행은 디스패치·검색 미실행을 오류로 읽지 않는다', t => {
  for (const plannedSearch of [false, true]) {
    const dir = freshDir(t)
    log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1, candidates: 20, reuseSearch: 'planned' })
    if (plannedSearch) log(dir, 'reuse.planned', { searchId: 'search-1', plan: 'plan.json', scopeSha256: 'a'.repeat(64) })
    log(dir, 'dispatch.halt', { reason: 'agent-unavailable', stage: 'module', queuedTasks: [], running: 0 })
    const before = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--check', '--before-end'], { encoding: 'utf8' })
    assert.equal(before.status, 0, before.stdout + before.stderr)
    log(dir, 'run.end', { verdict: 'not-reviewed' })
    const checked = check(dir)
    assert.equal(checked.status, 0, checked.stdout + checked.stderr)
    assert.match(checked.stdout, /검색도 실행하지 않았다/)
    // 이어 간 구간에서도 다시 에이전트가 없으면 미검토다. 앞 구간의 halt를 재사용하지 않는다.
    log(dir, 'run.resume', {})
    log(dir, 'dispatch.halt', { reason: 'agent-unavailable', stage: 'module', queuedTasks: [], running: 0 })
    log(dir, 'run.end', { verdict: 'not-reviewed' })
    const resumed = check(dir)
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  }
})

test('성공 결과나 리포트가 있는 실행을 not-reviewed로 숨기지 못한다', t => {
  for (const event of [
    ['module.done', { module: '01-fsd', attempt: 1, status: 'ok' }],
    ['render.start', { findings: 0 }],
  ]) {
    const dir = freshDir(t)
    log(dir, 'run.start', { candidates: 20, reuseSearch: 'planned' })
    log(dir, ...event)
    log(dir, 'dispatch.halt', { reason: 'agent-unavailable', stage: 'module', queuedTasks: [], running: 0 })
    log(dir, 'run.end', { verdict: 'not-reviewed' })
    const checked = check(dir)
    assert.equal(checked.status, 1)
    assert.match(checked.stdout, /not-reviewed는/)
    assert.match(checked.stdout, /reuse.planned/)
  }
})

// 미리 만든 타임라인을 심는다. 경과 시간을 재려면 실제로 기다릴 수 없다.
const plant = (dir, events) => {
  mkdirSync(join(dir, '.timing'), { recursive: true })
  writeFileSync(join(dir, '.timing', `${RUN}.jsonl`), events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8')
}

test('단계마다 한 줄씩 append하고 순번을 매긴다', t => {
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'opencode' }).status, 0)
  assert.equal(log(dir, 'dispatch.start', { modules: 21 }).status, 0)
  assert.equal(log(dir, 'render.start', { findings: 47 }).status, 0)

  const events = linesOf(dir)
  assert.deepEqual(events.map(e => e.phase), ['run.start', 'dispatch.start', 'render.start'])
  assert.deepEqual(events.map(e => e.seq), [1, 2, 3])
  assert.equal(events[0].host, 'opencode')
  assert.equal(events[2].findings, 47)
})

test('시각과 경과는 스크립트가 만든다 — 호출자가 넘긴 값은 버린다', t => {
  // 모델에게는 시계가 없다. 타임스탬프를 문장으로 적게 하면 그것은 측정이
  // 아니라 기억이고, 측정값과 주장값이 같은 자리에 있으면 나중에 읽는 사람이
  // 둘을 구분할 방법이 없다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  assert.equal(log(dir, 'render.start', { at: '거짓말', seq: 999, sinceStartSec: 99999, phase: 'render.end', findings: 3 }).status, 0)

  const last = linesOf(dir).at(-1)
  assert.equal(last.phase, 'render.start')
  assert.equal(last.seq, 2)
  assert.notEqual(last.at, '거짓말')
  assert.ok(Number.isFinite(Date.parse(last.at)))
  assert.ok(last.sinceStartSec < 60)
  // 측정값이 아닌 것은 그대로 남는다.
  assert.equal(last.findings, 3)
})

test('경과 시간을 첫 줄 기준으로 센다', t => {
  const dir = freshDir(t)
  const base = new Date('2026-09-01T00:00:00.000Z')
  plant(dir, [{ at: base.toISOString(), seq: 1, sinceStartSec: 0, phase: 'run.start' }])
  log(dir, 'synthesis.start')
  const last = linesOf(dir).at(-1)
  // 지금과 2026-09-01 사이만큼 벌어져야 한다 — 0이면 첫 줄을 안 읽은 것이다.
  assert.ok(last.sinceStartSec > 1000, `sinceStartSec=${last.sinceStartSec}`)
})

// ── --summary ──────────────────────────────────────────────────────────────

// 2026-11-10 full 리포트의 타임라인 표는 117행으로 리포트에서 가장 길었다. 그중 99행이 모듈·검증의 시작·끝과 작업 연결
// 줄이었다. 이어진 디스패치 줄은 한 행으로 접고, 줄마다의 값은 사이드카에 맡긴다. 긴 구간은 접힌 행 안에 묻지 않는다.
test('이어진 디스패치 줄은 한 행으로 접는다 — 긴 구간에서 끊고, 최장 표시는 접힌 행에 남는다', t => {
  const dir = freshDir(t)
  const base = Date.parse('2026-11-10T00:00:00.000Z')
  const at = sec => new Date(base + sec * 1000).toISOString()
  const modules = ['01-fsd', '02-type', '03-react-rules', '04-state']
  const events = [
    { at: at(0), phase: 'run.start' },
    { at: at(10), phase: 'dispatch.start', modules: 4, inflight: 4 },
    ...modules.map(module => ({ at: at(10), phase: 'module.start', module, attempt: 1 })),
    ...modules.flatMap((module, index) => [
      { at: at(310 + index), phase: 'task.bind', stage: 'module', task: module, attempt: 1, taskId: `ses-${index}` },
      { at: at(310 + index), phase: 'module.done', module, attempt: 1, status: 'ok', findings: index },
    ]),
    { at: at(320), phase: 'render.start', findings: 6 },
  ].map((event, index) => ({ ...event, seq: index + 1 }))
  plant(dir, events)
  const out = summary(dir).stdout
  assert.match(out, /\| `module\.start` ×4 \| 10s \| 0s \| 01-fsd#1 · 02-type#1 · 03-react-rules#1 · 04-state#1 \|/)
  assert.match(out, /\| `task\.bind` ×4 · `module\.done` ×4 \*\*←최장\*\* \| 310–313s \| 300s \| 01-fsd#1 ok 0건 · 02-type#1 ok 1건 · 03-react-rules#1 ok 2건 · 04-state#1 ok 3건 \|/)
  assert.doesNotMatch(out, /\| `module\.done` \| /)
  assert.match(out, /> 디스패치 줄 12개를 2행으로 접었다 — 줄마다의 값\(작업 ID·해시\)은 사이드카에 있다/)
  // 접어도 최장 구간의 설명은 그대로다
  assert.match(out, /`←최장`은 `module\.start`와 `task\.bind` \*\*사이\*\*의 300s다 — 그동안 모듈 4개가 돌고 있었다/)
})

test('웨이브의 끝과 다음 웨이브의 시작이 한 묶음이면 끝난 시도와 새 시도를 →로 가른다', t => {
  const dir = freshDir(t)
  const at = sec => new Date(Date.parse('2026-11-10T00:00:00.000Z') + sec * 1000).toISOString()
  plant(dir, [
    { at: at(0), phase: 'run.start' },
    { at: at(1), phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: at(200), phase: 'task.bind', stage: 'module', task: '01-fsd', attempt: 1, taskId: 's1' },
    { at: at(200), phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'inactivity-timeout' },
    { at: at(201), phase: 'module.start', module: '01-fsd', attempt: 2 },
    { at: at(201), phase: 'module.start', module: '02-type', attempt: 1 },
  ].map((event, index) => ({ ...event, seq: index + 1 })))
  assert.match(summary(dir).stdout, /\| `task\.bind` ×1 · `module\.done` ×1 · `module\.start` ×2 \*\*←최장\*\* \| 200–201s \| 199s \| 01-fsd#1 failed inactivity-timeout → 01-fsd#2 · 02-type#1 \|/)
})

test('디스패치 줄이 둘 이하로 이어지면 접지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-11-10T00:00:00.000Z', seq: 1, phase: 'run.start' },
    { at: '2026-11-10T00:00:01.000Z', seq: 2, phase: 'module.start', module: 'fast', attempt: 1 },
    { at: '2026-11-10T00:03:47.000Z', seq: 3, phase: 'task.bind', stage: 'module', task: 'fast', attempt: 1, taskId: 's' },
    { at: '2026-11-10T00:03:47.000Z', seq: 4, phase: 'module.done', module: 'fast', attempt: 1, status: 'ok', findings: 1 },
  ])
  const out = summary(dir).stdout
  assert.match(out, /\| `module\.start` \| 1s \| 1s \|/)
  assert.match(out, /\| `module\.done` \| 227s \| 0s \|/)
  assert.doesNotMatch(out, /접었다/)
})

test('요약 표를 스크립트가 만든다', t => {
  const dir = freshDir(t)
  const base = Date.parse('2026-09-01T00:00:00.000Z')
  plant(dir, [
    { at: new Date(base).toISOString(), seq: 1, sinceStartSec: 0, phase: 'run.start' },
    { at: new Date(base + 60_000).toISOString(), seq: 2, sinceStartSec: 60, phase: 'dispatch.end', ok: 19 },
    { at: new Date(base + 1_860_000).toISOString(), seq: 3, sinceStartSec: 1860, phase: 'render.start', findings: 47 },
  ])
  const out = summary(dir)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /\| 단계 \| 경과 \| 구간 \| 상세 \|/)
  assert.match(out.stdout, /`render.start`/)
  // 30분짜리 구간이 최장으로 표시된다 — 어디가 느렸는지를 눈으로 찾게 하지 않는다.
  assert.match(out.stdout, /`render\.start` \*\*←최장\*\* \| 1860s \| 1800s/)
})

test('run.start 행은 실행을 알아볼 필드만 싣고 나머지는 사이드카에 둔다', t => {
  // 2026-11-10 fast 리포트의 첫 행에 run.start 기록 전체(약 1,100자)가 한 칸에 들어가 표를 읽기 어려웠다
  const dir = freshDir(t)
  const base = Date.parse('2026-09-01T00:00:00.000Z')
  plant(dir, [
    { at: new Date(base).toISOString(), seq: 1, sinceStartSec: 0, phase: 'run.start', workflow: 'fast', host: 'opencode', version: '2.28.1', branch: 'feat/x', base: 'origin/main', changedFiles: 80, candidates: 1, runId: 'r-1', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40), rulesDigest: `sha256:${'c'.repeat(64)}`, baseOverlap: ['x.py', 'y.md'] },
    { at: new Date(base + 1_000).toISOString(), seq: 2, sinceStartSec: 1, phase: 'render.start', findings: 1 },
  ])
  const row = summary(dir).stdout.split('\n').find(line => line.startsWith('| `run.start`'))
  assert.match(row, /"workflow":"fast"/)
  assert.match(row, /"branch":"feat\/x"/)
  assert.doesNotMatch(row, /rulesDigest|mergeBase|baseOverlap/)
  assert.match(row, /외 5개 필드는 사이드카/)
})

test('최장 구간 동안 모듈이 돌고 있었으면 표 밑에 그렇게 적는다 — 그 줄의 단계가 걸린 시간으로 읽히지 않게', t => {
  // 2026-11-10 fast 실행: 리뷰어가 돈 226초가 `task.bind ←최장`으로 찍혔다. 리뷰어가 돌아온 뒤에 작업 ID를 묶는 호스트라서다
  const dir = freshDir(t)
  const base = Date.parse('2026-09-01T00:00:00.000Z')
  plant(dir, [
    { at: new Date(base).toISOString(), seq: 1, sinceStartSec: 0, phase: 'run.start', workflow: 'fast' },
    { at: new Date(base + 1_000).toISOString(), seq: 2, sinceStartSec: 1, phase: 'module.start', module: 'fast', attempt: 1 },
    { at: new Date(base + 227_000).toISOString(), seq: 3, sinceStartSec: 227, phase: 'task.bind', stage: 'module', task: 'fast', attempt: 1, taskId: 't' },
    { at: new Date(base + 228_000).toISOString(), seq: 4, sinceStartSec: 228, phase: 'module.done', module: 'fast', attempt: 1, status: 'ok', findings: 1 },
    { at: new Date(base + 230_000).toISOString(), seq: 5, sinceStartSec: 230, phase: 'render.start', findings: 1 },
  ])
  const out = summary(dir).stdout
  assert.match(out, /`task\.bind` \*\*←최장\*\* \| 227s \| 226s/)
  assert.match(out, /`←최장`은 `module\.start`와 `task\.bind` \*\*사이\*\*의 226s다 — 그동안 모듈 1개가 돌고 있었다\. `task\.bind`가 그만큼 걸렸다는 뜻이 아니다/)
})

test('run.end가 없으면 그 사실을 적는다', t => {
  // 마지막 단계가 성공했다는 뜻이 아니다. 없는 것과 0은 다르다.
  //
  // 끊긴 자리로 `render.start`를 쓰지 않는다 — 거기는 C-7이 이 표를 만들라고
  // 지정한 자리라서 종료 줄이 없는 것이 정상이고, 그 구분은 아래 렌더 시점
  // 요약 테스트가 따로 고정한다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'synthesis.end', { clusters: 9 })
  const out = summary(dir)
  assert.match(out.stdout, /`run\.end`가 없다/)
  assert.match(out.stdout, /마지막으로 남은 단계는 `synthesis\.end`/)
})

test('run.end가 있으면 없다고 하지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'run.end', { verdict: 'PASS' })
  assert.doesNotMatch(summary(dir).stdout, /없다/)
})

test('깨진 줄은 세되 조용히 버리지 않는다', t => {
  const dir = freshDir(t)
  mkdirSync(join(dir, '.timing'), { recursive: true })
  writeFileSync(join(dir, '.timing', `${RUN}.jsonl`),
    `{"at":"2026-09-01T00:00:00.000Z","seq":1,"phase":"run.start"}\n{"at":"쓰다 만\n`, 'utf8')
  const out = summary(dir)
  assert.match(out.stdout, /읽지 못한 줄 1개/)
})

test('타임라인이 없으면 빈 표를 내지 않고 사유를 낸다', t => {
  const dir = freshDir(t)
  const out = summary(dir)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /타임라인이 비었다/)
})

// ── 셸을 통과하지 않는 값 전달 ─────────────────────────────────────────────
//
// `--data`만 있던 때 실제 실행에서 두 번 연속 깨졌다. Windows 경로의 백슬래시와
// 한글이 섞인 JSON이 PowerShell 명령줄을 지나면서 따옴표가 사라졌고, 기록을
// 남기라고 만든 도구가 기록을 못 남겼다. 그 사이 다음 단계가 먼저 기록돼
// 이벤트 순서까지 뒤집혔다.

test('--set은 따옴표 없이 값을 싣는다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'run.end',
    '--set', 'lines=694', '--set', 'verdict=MERGE_BLOCKED',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  assert.equal(out.status, 0, out.stderr)
  const last = linesOf(dir).at(-1)
  assert.equal(last.lines, 694)
  assert.equal(last.verdict, 'MERGE_BLOCKED')
})

test('--set의 숫자와 참거짓은 문자열로 남지 않는다', t => {
  // "694"와 694가 섞이면 나중에 세는 쪽이 형을 맞추느라 또 틀린다.
  const dir = freshDir(t)
  spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start',
    '--set', 'n=41', '--set', 'ok=true', '--set', 'missing=null', '--set', 'name=17-3',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const last = linesOf(dir).at(-1)
  assert.strictEqual(last.n, 41)
  assert.strictEqual(last.ok, true)
  assert.strictEqual(last.missing, null)
  // 규칙 ID처럼 숫자로 안 읽히는 값은 문자열 그대로여야 한다.
  assert.strictEqual(last.name, '17-3')
})

test('--set은 등호 없는 값을 거부한다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--set', 'lines694'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--set must be key=value/)
})

test('--data-file은 중첩 값을 싣는다', t => {
  // failureClasses처럼 중첩이 필요한 값은 --set으로 못 쓴다.
  const dir = freshDir(t)
  const payload = join(dir, 'payload.json')
  writeFileSync(payload, JSON.stringify({ failureClasses: { 'task-not-found': 5 }, ok: 18 }), 'utf8')

  spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'dispatch.end', '--data-file', payload],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const last = linesOf(dir).at(-1)
  assert.deepEqual(last.failureClasses, { 'task-not-found': 5 })
  assert.equal(last.ok, 18)
})

test('--data-file이 없으면 조용히 빈 값으로 기록하지 않는다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--data-file', join(dir, 'nope.json')],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--data-file not found/)
})

test('셋을 함께 주면 --set이 마지막으로 이긴다', t => {
  // 급히 한 값만 바꿔 다시 돌리는 쪽이 파일을 고치는 쪽보다 흔하다.
  const dir = freshDir(t)
  const payload = join(dir, 'payload.json')
  writeFileSync(payload, JSON.stringify({ lines: 2, from: 'file' }), 'utf8')

  spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start',
    '--data', '{"lines":1,"from":"data"}', '--data-file', payload, '--set', 'lines=3',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const last = linesOf(dir).at(-1)
  assert.equal(last.lines, 3)
  assert.equal(last.from, 'file')
})

test('--set으로도 측정값은 덮어쓸 수 없다', t => {
  const dir = freshDir(t)
  spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--set', 'phase=거짓', '--set', 'seq=99'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const last = linesOf(dir).at(-1)
  assert.equal(last.phase, 'synthesis.start')
  assert.equal(last.seq, 1)
})

// ── 총량을 어디서 읽는가 ───────────────────────────────────────────────────

test('run.end가 두 번이면 나중 것을 총량으로 쓴다', t => {
  // 계약은 기록이 밀렸을 때 run.end를 다시 적도록 허용한다. 앞의 것을 집으면
  // 오래된 값이 전체 총량으로 나간다.
  const dir = freshDir(t)
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 10, tokensOut: 1 })
  log(dir, 'render.wrote', {})
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 20, tokensOut: 2 })

  const out = summary(dir).stdout
  assert.match(out, /입력 20/)
  assert.doesNotMatch(out, /입력 10/)
})

test('run.end가 마지막이 아니면 총량을 최종으로 내세우지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 10, tokensOut: 1 })
  log(dir, 'render.wrote', {})

  assert.match(summary(dir).stdout, /이 총량은 최종이 아닐 수 있다/)
})

test('측정된 0을 미측정과 구분한다', t => {
  // truthy로 거르면 실제로 0을 쓴 실행이 재지 못한 실행과 같은 모습이 된다.
  const dir = freshDir(t)
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 0, tokensOut: 0, usageSource: 'envelope' })

  const out = summary(dir).stdout
  assert.match(out, /입력 0 · 출력 0/)
  assert.doesNotMatch(out, /재지 못했다/)
})

test('한쪽만 측정된 값을 0으로 채우지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 500 })

  assert.match(summary(dir).stdout, /입력 500 · 출력 미측정/)
})

test('음수나 소수 토큰은 값으로 보지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'module.done', { tokensIn: -5, tokensOut: 1.5 })
  log(dir, 'run.end', { verdict: 'WARN' })

  assert.doesNotMatch(summary(dir).stdout, /토큰/)
})

// ── 부분 합계를 전체로 내세우지 않는다 ─────────────────────────────────────

test('일부 단계만 보고하면 부분 합계라고 부른다', t => {
  // 덜 보고한 실행이 더 싸 보이면, 그 값으로 무엇을 덜어낼지 정할 수 없다.
  const dir = freshDir(t)
  log(dir, 'module.done', { module: '03-react-rules', tokensIn: 100, tokensOut: 10 })
  log(dir, 'module.done', { module: '20-deletion-regression' })
  log(dir, 'run.end', { verdict: 'WARN' })

  const out = summary(dir).stdout
  assert.match(out, /토큰\(부분 합계\)/)
  assert.match(out, /전체 총량이 아니다/)
  assert.match(out, /1개 단계만/)
  assert.match(out, /비교하지 않는다/)
})

test('모듈 밖의 단계도 사용량을 낸다', t => {
  // 교차검증이 값을 하는지 물으려면 그 단계의 몫이 따로 있어야 한다.
  const dir = freshDir(t)
  log(dir, 'crossverify.end', { upheld: 1, tokensIn: 700, tokensOut: 40 })
  log(dir, 'synthesis.end', { clusters: 1, tokensIn: 200, tokensOut: 20 })
  log(dir, 'run.end', { verdict: 'WARN' })

  assert.match(summary(dir).stdout, /토큰\(부분 합계\)\*\* 입력 900 · 출력 60/)
})

test('총량이 있으면 단계 합계와 귀속되지 않은 몫을 함께 낸다', t => {
  // 차이가 크면 단계별 값만 보고 판단하면 안 된다는 뜻이다.
  const dir = freshDir(t)
  log(dir, 'crossverify.end', { tokensIn: 700, tokensOut: 40 })
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 1000, tokensOut: 60, usageSource: 'envelope' })

  const out = summary(dir).stdout
  assert.match(out, /입력 1,000/)
  assert.match(out, /단계별 입력 합계 700/)
  assert.match(out, /귀속되지 않은 300/)
})

// ── 두 실행이 한 파일에 섞이지 않는다 ──────────────────────────────────────

test('끝난 타임라인에 새 실행을 이어붙이지 않는다', t => {
  // 파일 이름이 날짜까지만 담으므로, 같은 날 같은 브랜치를 두 번 리뷰하면
  // 두 실행이 한 파일에 섞인다. 반복 측정이 필요한 용도에서 가장 먼저 깨진다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'run.end', { verdict: 'WARN' })

  const again = log(dir, 'run.start')
  assert.equal(again.status, 2)
  assert.match(again.stderr, /이미 끝난 타임라인이다/)
  assert.equal(linesOf(dir).length, 2)
})

test('끝나지 않은 타임라인에는 이어 쓴다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'module.done', {})
  assert.equal(log(dir, 'render.wrote', {}).status, 0)
})

// ── 타입이 섞인 필드 ───────────────────────────────────────────────────────
//
// `--set`은 원문으로 되돌아오는 값만 숫자로 둔다. 그래서 `module=01`은 문자열,
// `module=11`은 숫자가 된다 — 실제 실행이 01~09를 문자열로, 11~20을 숫자로
// 기록했다. 계약은 번호가 아니라 이름을 적으라고 하지만 지시는 지켜지지 않을 수
// 있어서, 섞인 결과를 요약에서 보이게 한다.

test('같은 필드가 줄마다 다른 타입이면 짚는다', t => {
  const dir = freshDir(t)
  log(dir, 'module.start', { module: '01' })
  log(dir, 'module.start', { module: 11 })
  log(dir, 'run.end', { verdict: 'WARN' })

  const out = summary(dir).stdout
  assert.match(out, /타입이 섞인 필드가 있다/)
  assert.match(out, /\`module\`\(string\/number\)/)
})

test('타입이 일관되면 짚지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'module.start', { module: '01-fsd' })
  log(dir, 'module.start', { module: '11-styling' })
  log(dir, 'run.end', { verdict: 'WARN' })

  assert.doesNotMatch(summary(dir).stdout, /타입이 섞인/)
})

// 2026-11-10 full 실행의 요약은 `targets`(object/number)를 섞였다고 짚었다. `reuse.done`의 targets는 상태별 대상 수
// (중첩 값)이고 `crossverify.start`의 targets는 검증 대상 수다 — 계약이 단계마다 다르게 정한 다른 필드다.
test('한 단계가 중첩 값으로 정한 필드는 다른 단계의 같은 이름 필드와 견주지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'reuse.done', { searchId: 's1', status: 'complete', targets: { complete: 12 } })
  log(dir, 'crossverify.start', { targets: 13 })
  log(dir, 'run.end', { verdict: 'WARN' })
  assert.doesNotMatch(summary(dir).stdout, /타입이 섞인/)
})

test('null은 타입 판정에서 빼고 센다', t => {
  // 값이 없는 것은 다른 형이 아니다. 그것까지 섞였다고 하면 경고가 흔해져
  // 진짜 섞임이 묻힌다.
  const dir = freshDir(t)
  log(dir, 'module.done', { findings: 3 })
  log(dir, 'module.done', { findings: null })
  log(dir, 'run.end', { verdict: 'WARN' })

  assert.doesNotMatch(summary(dir).stdout, /타입이 섞인/)
})

test('섞인 필드를 여러 개면 여러 개 다 짚는다', t => {
  const dir = freshDir(t)
  log(dir, 'synthesis.start', { module: '01', clusters: 'pending' })
  log(dir, 'synthesis.end', { module: 11, clusters: 1 })
  log(dir, 'run.end', { verdict: 'WARN' })

  const out = summary(dir).stdout
  assert.match(out, /\`module\`/)
  assert.match(out, /\`clusters\`/)
})

// ── 사용량 ─────────────────────────────────────────────────────────────────
//
// 시간은 남는데 무엇을 얼마나 썼는지가 남지 않았다. "이 패스가 값을 하는가"를
// 시간이라는 대리 지표로만 판단해야 했다. 표 상세 칸에만 두면 긴 JSON 사이에
// 묻히므로 따로 한 줄로 낸다.

test('run.end의 총량을 표 아래 한 줄로 낸다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 1840000, tokensOut: 96000, tokensCacheRead: 1520000, usageSource: 'envelope' })

  const out = summary(dir).stdout
  assert.match(out, /\*\*토큰\*\* 입력 1,840,000/)
  assert.match(out, /출력 96,000/)
  assert.match(out, /캐시 읽기 1,520,000/)
  assert.match(out, /출처: envelope/)
})

test('총량이 없으면 모듈별 값을 합산한다', t => {
  const dir = freshDir(t)
  log(dir, 'module.done', { tokensIn: 100, tokensOut: 10 })
  log(dir, 'module.done', { tokensIn: 250, tokensOut: 30 })
  log(dir, 'run.end', { verdict: 'WARN' })

  const out = summary(dir).stdout
  assert.match(out, /입력 350/)
  assert.match(out, /출력 40/)
})

test('재지 못한 것과 0을 구분한다', t => {
  // 필드를 통째로 빼면 "0이었다"와 "재지 못했다"가 같은 모습이 된다.
  const dir = freshDir(t)
  log(dir, 'run.end', { verdict: 'WARN', usageSource: 'unavailable' })

  const out = summary(dir).stdout
  assert.match(out, /사용량을 재지 못했다/)
  assert.doesNotMatch(out, /\*\*토큰\*\*/)
})

test('사용량이 없으면 토큰 줄을 만들지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'run.end', { verdict: 'PASS' })

  const out = summary(dir).stdout
  assert.doesNotMatch(out, /\*\*토큰\*\*/)
  assert.doesNotMatch(out, /재지 못했다/)
})

test('금액은 정가 환산이라고 적는다', t => {
  // 구독 실행에서 이 값은 청구액이 아니다. "비용"으로 읽히면 안 된다.
  const dir = freshDir(t)
  log(dir, 'run.end', { verdict: 'WARN', tokensIn: 100, tokensOut: 10, costUsd: 12.4, usageSource: 'envelope' })

  assert.match(summary(dir).stdout, /정가 환산 \$12\.4/)
})

// ── PowerShell이 만든 파일을 읽는다 ────────────────────────────────────────
//
// 이 경로는 PowerShell의 JSON 인용 문제를 피하려고 만든 것이다. 그런데 정작
// PowerShell 5.1이 만드는 파일을 못 읽었다 — `Set-Content -Encoding UTF8`은 BOM을
// 붙이고 기본 `Out-File`은 UTF-16LE로 쓴다. 우회로가 우회하려던 것에 걸렸다.

const writeBytes = (path, ...chunks) => writeFileSync(path, Buffer.concat(chunks))

test('UTF-8 BOM이 붙은 --data-file을 읽는다', t => {
  const dir = freshDir(t)
  const payload = join(dir, 'bom8.json')
  writeBytes(payload, Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ note: '한글' }), 'utf8'))

  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--data-file', payload],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).at(-1).note, '한글')
})

test('UTF-16LE로 쓴 --data-file을 읽는다', t => {
  const dir = freshDir(t)
  const payload = join(dir, 'bom16.json')
  writeBytes(payload, Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify({ note: '한글' }), 'utf16le'))

  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--data-file', payload],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).at(-1).note, '한글')
})

test('UTF-16BE로 쓴 --data-file을 읽는다', t => {
  const dir = freshDir(t)
  const payload = join(dir, 'bom16be.json')
  const body = Buffer.from(JSON.stringify({ note: '한글' }), 'utf16le')
  body.swap16()
  writeBytes(payload, Buffer.from([0xfe, 0xff]), body)

  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--data-file', payload],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).at(-1).note, '한글')
})

// ── 식별자를 숫자로 바꾸지 않는다 ──────────────────────────────────────────

test('앞에 0이 붙은 값은 문자열로 남는다', t => {
  // 모듈 번호와 task ID는 세는 값이 아니라 가리키는 값이다. 앞의 0이 사라지면
  // 무엇을 가리키는지가 사라진다.
  const dir = freshDir(t)
  spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'module.start',
    '--set', 'module=01', '--set', 'taskId=001'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const last = linesOf(dir).at(-1)
  assert.strictEqual(last.module, '01')
  assert.strictEqual(last.taskId, '001')
})

test('원문과 다르게 되돌아오는 값은 숫자로 바꾸지 않는다', t => {
  const dir = freshDir(t)
  spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start',
    '--set', 'a=1e3', '--set', 'b=0x10', '--set', 'c=+5', '--set', 'd=1.50'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const last = linesOf(dir).at(-1)
  for (const [key, expected] of [['a', '1e3'], ['b', '0x10'], ['c', '+5'], ['d', '1.50']]) {
    assert.strictEqual(last[key], expected, key)
  }
})

test('세는 값은 여전히 숫자다', t => {
  const dir = freshDir(t)
  spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start',
    '--set', 'lines=694', '--set', 'ratio=1.5', '--set', 'zero=0'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const last = linesOf(dir).at(-1)
  assert.strictEqual(last.lines, 694)
  assert.strictEqual(last.ratio, 1.5)
  assert.strictEqual(last.zero, 0)
})

// ── 잘린 인자를 조용히 넘기지 않는다 ───────────────────────────────────────

test('공백으로 쪼개진 인자를 거부한다', t => {
  // PowerShell에서 --set note=검토 완료 는 세 토큰이 된다. 남은 토큰을 무시하면
  // 잘린 값이 기록되고 아무도 모른다.
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--set', 'note=검토', '완료'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /unexpected argument/)
  assert.match(out.stderr, /따옴표/)
  assert.ok(!existsSync(join(dir, '.timing')))
})

test('모르는 플래그를 무시하지 않는다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--sset', 'a=1'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /unknown flag --sset/)
})

// ── 종료 줄은 마지막 자리에 있어야 한다 ────────────────────────────────────

test('run.end 뒤에 줄이 더 있으면 정상 종료로 보지 않는다', t => {
  // 기록 실패로 순서가 밀리면 실제로 이런 타임라인이 만들어진다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  log(dir, 'run.end', { verdict: 'WARN' })
  log(dir, 'module.done')

  const out = summary(dir)
  assert.match(out.stdout, /\`run\.end\` 뒤에 줄이 더 있다/)
  assert.match(out.stdout, /마지막 줄은 \`module\.done\`/)
})

test('run.end에 verdict가 없으면 남기지 않는다 — 그 뒤에는 고칠 줄을 덧붙일 수 없다', t => {
  // 2026-10-12 실행은 verdict 없이 남긴 뒤 두 번째 run.end로 정정해 기록의 끝이 둘이 됐다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  const refused = log(dir, 'run.end', { status: 'blocked' })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /verdict가 없다 — 남기지 않았다/)
  assert.deepEqual(linesOf(dir).map(line => line.phase), ['run.start'])
  const ended = log(dir, 'run.end', { verdict: 'MERGE_BLOCKED' })
  assert.equal(ended.status, 0, ended.stderr)
  assert.equal(linesOf(dir).at(-1).verdict, 'MERGE_BLOCKED')
})

const plantRouted = (dir, total) => {
  mkdirSync(join(dir, '.timing'), { recursive: true })
  writeFileSync(join(dir, '.timing', `${RUN}.routed.json`), JSON.stringify({ candidates: [], counts: { total } }), 'utf8')
}

test('render.start의 지적 수는 routed 출력에서 센다 — 넘기지 않아도 빠지지 않는다', t => {
  // 2026-11-10 full 실행은 render.start를 findings 없이 남겼고(full SKILL이 무엇을 넘길지 말하지 않았다),
  // 경고만 받고 지나가 `--check`가 FAIL이 됐다. 렌더 뒤에는 그 줄을 다시 남길 수 없다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  plantRouted(dir, 24)
  const out = log(dir, 'render.start')
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).at(-1).findings, 24)
  assert.doesNotMatch(out.stderr, /findings가 없다/)
})

test('render.start에 넘긴 지적 수가 routed 출력과 다르면 routed 출력의 수를 남기고 알린다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start')
  plantRouted(dir, 24)
  const out = log(dir, 'render.start', { findings: 21 })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).at(-1).findings, 24)
  assert.match(out.stderr, /findings 21 → routed 출력의 counts\.total 24/)
})

test('render.start에 지적 수가 없고 routed 출력도 없으면 남기지 않는다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start')
  const refused = log(dir, 'render.start')
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /render\.start.*findings가 없다 — 남기지 않았다/)
  assert.deepEqual(linesOf(dir).map(line => line.phase), ['run.start'])
  const given = log(dir, 'render.start', { findings: 3 })
  assert.equal(given.status, 0, given.stderr)
  assert.equal(linesOf(dir).at(-1).findings, 3)
})

test('modules.planned의 applied가 후보 수보다 크면 남기지 않는다 — 번호 모듈만 센다', t => {
  // 2026-10-12 실행은 특수 패스까지 22로 적어(후보 20) --check가 "22인데 19개"라는 거짓 경고를 냈다.
  const dir = freshDir(t)
  log(dir, 'run.start')
  const refused = log(dir, 'modules.planned', { candidates: 20, applied: 22 })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /applied는 적용한 번호 모듈만 센다/)
  assert.equal(linesOf(dir).length, 1)
  assert.equal(log(dir, 'modules.planned', { candidates: 20, applied: 19 }).status, 0)
})

// ── 인자 검증 ──────────────────────────────────────────────────────────────

test('run에 경로 구분자가 들어오면 거부한다', t => {
  // 통과시키면 파일이 리포트 디렉터리 밖에 생긴다.
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', '../escape', '--phase', 'run.start'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /bare basename/)
  assert.ok(!existsSync(join(dir, '.timing')))
})

test('run이 .md로 끝나면 리포트 파일 이름을 준 것으로 보고 거부한다', t => {
  // 2026-09-30의 한 실행은 `--run`에 리포트 파일 이름을 줘서, 기록이 전부
  // `….md.jsonl`·`….md.routed.json`으로 남았다. 리포트만 가진 사람은 그 기록을 찾지 못한다.
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', `${RUN}.md`, '--phase', 'run.start'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /\.md/)
  assert.ok(out.stderr.includes(`"${RUN}"`), out.stderr)
  assert.ok(!existsSync(join(dir, '.timing')))
})

test('data가 JSON이 아니거나 객체가 아니면 거부한다', t => {
  const dir = freshDir(t)
  const bad = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--data', 'findings=3'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /must be JSON/)

  const array = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'synthesis.start', '--data', '[1,2]'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(array.status, 2)
  assert.match(array.stderr, /JSON object/)
})

test('phase 없이 부르면 조용히 빈 줄을 쓰지 않는다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--phase is required/)
})

// ── 닫힌 단계 목록과 payload 계약 ─────────────────────────────────────────
//
// 한 실행이 `verification.prepared`·`final.audit`·`report.saved`를 자체로 지어
// 쓰고 `render.start`·`render.wrote`를 남기지 않았다. 완주해서 드러나지 않았지만
// 문서를 쓰다 죽었다면 마지막 줄이 `synthesis.end`로 남아 "synthesis에서 멈췄다"로
// 오독됐을 것이다. 그래서 이름을 스크립트가 검사한다.

const check = dir => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', RUN, '--check',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

test('표에 없는 단계 이름은 거부한다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'final.audit', { status: 'verification-unavailable' })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /닫힌 목록에 없다/)
  assert.match(out.stderr, /run\.start/)
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.jsonl`)), false)
})

test('중첩이어야 하는 값을 --set으로 밀어 넣으면 거부한다', t => {
  // `--set`은 첫 =에서만 자른다. `counts=total=5,verify=2`는 값 전체가 문자열
  // 하나로 남아 다섯 수치를 다시 꺼낼 수 없다 — 실제로 그렇게 기록된 실행이 있다.
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'script.done',
    '--set', 'ran=true', '--set', 'counts=total=5,verify=2,skipVerify=3',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--data-file/)
})

test('중첩 값을 --data-file로 넘기면 통과한다', t => {
  const dir = freshDir(t)
  const payload = join(dir, 'counts.json')
  writeFileSync(payload, JSON.stringify({ ran: true, counts: { total: 5, verify: 2 } }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'script.done', '--data-file', payload,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).at(-1).counts.verify, 2)
})

test('필수 필드가 빠지면 경고하되 줄은 남긴다', t => {
  // 줄을 거부하면 그 단계의 기록이 통째로 사라진다. 필드 하나 빠진 기록이
  // 없는 기록보다 낫고, 빠진 사실은 --check가 종료 전에 다시 짚는다.
  const dir = freshDir(t)
  const out = log(dir, 'run.start', { host: 'win32', version: '2.11.0' })
  assert.equal(out.status, 0)
  assert.match(out.stderr, /rules/)
  assert.equal(linesOf(dir).length, 1)
})

test('--check는 run.end가 마지막이면 통과한다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'win32', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.match(out.stdout, /^OK/)
})

test('--check는 run.end가 없으면 실패한다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'win32', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:10:00.000Z', seq: 2, phase: 'synthesis.end', clusters: 1 },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /run\.end`가 없다/)
})

test('--check는 첫 줄이 run.start가 아니면 짚는다', t => {
  // 첫 줄이 run.start가 아니면 어느 버전·어느 규칙으로 돌았는지가 기록에 없다.
  // 실제로 그런 사이드카가 남아, 죽은 실행의 규칙 버전을 끝내 알 수 없었다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-08T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /run\.start`가 아니라/)
})

test('--check는 표에 없는 이름과 빠진 필수 필드를 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'win32', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:05:00.000Z', seq: 2, phase: 'final.audit', attempts: 3 },
    { at: '2026-09-08T00:06:00.000Z', seq: 3, phase: 'render.wrote', lines: 694 },
    { at: '2026-09-08T00:10:00.000Z', seq: 4, phase: 'run.end', verdict: 'MERGE_BLOCKED' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /final\.audit/)
  assert.match(out.stdout, /path/)
})

test('--check는 후보 수가 두 자리에서 어긋나면 짚는다', t => {
  // 한 리포트가 후보를 20개가 아니라 21개로 적었다 — synthesis 전용 모듈을
  // 후보로 세면서. 산술을 모델이 눈으로 세지 않는다는 원칙이 여기서도 같다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'win32', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 357, candidates: 20 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'modules.planned', candidates: 21, applied: 19 },
    { at: '2026-09-08T00:10:00.000Z', seq: 3, phase: 'run.end', verdict: 'MERGE_BLOCKED' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /후보 수가 어긋난다/)
})

test('--check는 applied와 module.done 수가 어긋나면 경고로만 짚는다', t => {
  // fan-out 증거는 자동으로 남길 수 없다. 사후에 짚는 것까지가 전부이고,
  // 이것만으로 실행을 실패로 부를 수는 없다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'win32', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 3 },
    { at: '2026-09-08T00:01:30.000Z', seq: 3, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-08T00:02:00.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-08T00:02:10.000Z', seq: 5, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 1, attemptsFailed: 0 },
    { at: '2026-09-08T00:10:00.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.match(out.stdout, /module\.done`이 남은 모듈은 1개/)
})

test('--check는 applied를 번호 모듈의 module.done과만 맞춘다', t => {
  // applied는 번호 모듈만 센다. 특수 패스까지 세면 정상 실행마다 "18인데 21개"가
  // 나온다 — 2026-09-30의 `fix/anchor-vector-direction` 실행이 그랬고, 리포트는 그
  // 문장을 미해결 항목으로 옮겨 적었다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.15.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-30T00:01:00.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 1 },
    { at: '2026-09-30T00:01:30.000Z', seq: 3, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-30T00:02:00.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-30T00:02:10.000Z', seq: 5, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 1, attemptsFailed: 0 },
    { at: '2026-09-30T00:02:20.000Z', seq: 6, phase: 'module.start', module: 'props', attempt: 1 },
    { at: '2026-09-30T00:03:00.000Z', seq: 7, phase: 'module.done', module: 'props', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-30T00:10:00.000Z', seq: 8, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.doesNotMatch(out.stdout, /modules\.planned\.applied/)
})

test('--check는 사이드카가 없으면 실패하고 어디를 봐야 하는지 말한다', t => {
  const dir = freshDir(t)
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stderr, /사이드카가 없다/)
  assert.match(out.stderr, /실행 타임라인/)
})

// ── 세는 단위·재시도·실패 클래스 정규형 ───────────────────────────────────
//
// 한 실행이 `ok:18, failed:0, failureClasses:{task-not-found:1, …}`을 남겼다.
// 실패가 0인데 실패 클래스가 3건이라, 세는 단위가 계약에 없으면 기록을 기계적으로
// 신뢰할 수 없다는 것이 드러났다.

test('dispatch.end는 최종 모듈 단위와 시도 단위를 따로 받는다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'dispatch.end',
    '--set', 'terminalOk=18', '--set', 'terminalFailed=0',
    '--set', 'attemptsTotal=21', '--set', 'attemptsFailed=3',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stderr, '')
  const last = linesOf(dir).at(-1)
  assert.equal(last.terminalFailed, 0)
  assert.equal(last.attemptsFailed, 3)
})

test('attemptFailureClasses를 --set 한 값으로 밀어 넣으면 거부한다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'dispatch.end',
    '--set', 'terminalOk=18', '--set', 'terminalFailed=0',
    '--set', 'attemptsTotal=21', '--set', 'attemptsFailed=3',
    '--set', 'attemptFailureClasses=task-not-found:1,poll-timeout:2',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--data-file/)
})

test('modules.planned의 skipped는 문자열로 받지 않는다', t => {
  // `"17,18,21"`로 남기면 왜 건너뛰었는지가 사라진다 — 트리거 부재인지 오류인지
  // 구분할 수 없다. 그 구분이 C-8이 요구하는 SKIPPED/FAILED/UNKNOWN이다.
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'modules.planned',
    '--set', 'candidates=20', '--set', 'applied=17', '--set', 'skipped=17,18,21',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--data-file/)
})

test('tool.done은 트리와 baseline을 함께 받는다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'tool.done',
    '--set', 'name=npm test', '--set', 'exit=1', '--set', 'treeSha=a6f9531',
    '--set', 'failedNow=140', '--set', 'failedBaseline=140',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  const last = linesOf(dir).at(-1)
  assert.equal(last.name, 'npm test')
  assert.equal(last.failedNow, last.failedBaseline)
})

test('표에 없는 failureClass는 경고하되 줄은 남긴다', t => {
  // 실패를 기록하려는 줄을 실패 이름 때문에 버리는 것은 앞뒤가 맞지 않는다.
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--phase', 'module.done',
    '--set', 'module=01-fsd', '--set', 'attempt=1', '--set', 'status=failed',
    '--set', 'failureClass=explore-provider-model-not-found',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0)
  assert.match(out.stderr, /닫힌 목록에 없다/)
  assert.equal(linesOf(dir).length, 1)
})

test('--check는 표에 없는 failureClass를 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'final-audit-weird' },
    { at: '2026-09-08T00:02:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /표에 없는 failureClass: final-audit-weird/)
})

test('--check는 같은 모듈·시도가 두 번 끝난 것을 짚는다', t => {
  // 한 실행이 모듈 01–04를 task-not-found로 찍고 같은 이름으로 다시 ok를 찍었다.
  // 재시도인지 늦게 돌아온 결과인지 구분할 수 없었다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'task-not-found' },
    { at: '2026-09-08T00:02:00.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-08T00:03:00.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /같은 모듈·시도가 두 번 끝났다/)
})

test('--check는 attempt를 올린 재시도는 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 1 },
    { at: '2026-09-08T00:01:30.000Z', seq: 3, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-08T00:02:00.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'task-not-found' },
    { at: '2026-09-08T00:02:30.000Z', seq: 5, phase: 'module.start', module: '01-fsd', attempt: 2 },
    { at: '2026-09-08T00:03:00.000Z', seq: 6, phase: 'module.done', module: '01-fsd', attempt: 2, status: 'ok', failureClass: 'none' },
    { at: '2026-09-08T00:03:10.000Z', seq: 7, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 1 },
    { at: '2026-09-08T00:04:00.000Z', seq: 8, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

// --------------------------------------------------------------- 렌더 시점 요약
//
// C-7은 이 표를 `render.start` **직후**, `render.wrote`와 `run.end`를 적기 전에
// 만들라고 한다. 그 자리에서 종료 줄이 없는 것은 사고가 아니라 순서다. 그런데도
// "run.end가 없다"를 찍어, 계약을 지킨 2026-09-11 실행이 그 경보를 리포트에
// 싣고 **모델이 그 밑에 정상이라는 문단을 손으로 붙였다.** 늘 울리는 경보는
// 신호가 아니다.

test('--summary는 render.start에서 끝난 표를 사고가 아니라 순서로 적는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-11T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.12.1', branch: 'b', changedFiles: 68 },
    { at: '2026-09-11T00:10:00.000Z', seq: 2, phase: 'render.start', findings: 47 },
  ])
  const out = summary(dir)
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stdout, /실행은 거기서 끝나지 않았다/)
  assert.match(out.stdout, /아직 일어나지 않은 것/)
})

test('--summary는 render.start가 아닌 자리에서 끊긴 실행에는 경보를 유지한다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-11T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.12.1', branch: 'b', changedFiles: 68 },
    { at: '2026-09-11T00:10:00.000Z', seq: 2, phase: 'synthesis.end', clusters: 9 },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /`run.end`가 없다/)
  assert.match(out.stdout, /실행은 거기서 끝나지 않았다/)
})

test('--summary는 재렌더의 render.start도 순서로 읽는다', t => {
  // 렌더를 고쳐 다시 쓰면 run.end 뒤에 render.start가 온다. 계약은 그때
  // run.end를 다시 적어 마지막 자리를 되찾으라고 한다 — 이 표는 그 사이에서
  // 만들어지므로, "종료 뒤에 줄이 더 있다"도 같은 거짓 경보가 된다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-11T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.12.1', branch: 'b', changedFiles: 68 },
    { at: '2026-09-11T00:10:00.000Z', seq: 2, phase: 'render.wrote', path: 'r.md', lines: 1524 },
    { at: '2026-09-11T00:11:00.000Z', seq: 3, phase: 'run.end', verdict: 'merge-blocked' },
    { at: '2026-09-11T00:13:00.000Z', seq: 4, phase: 'render.start', findings: 47, note: '고쳐 다시 쓴다' },
  ])
  const out = summary(dir)
  assert.doesNotMatch(out.stdout, /종료가 마지막 자리에 있지 않으므로/)
  assert.match(out.stdout, /아직 일어나지 않은 것/)
  assert.match(out.stdout, /다시 적어/)
})

// ------------------------------------------------------- script.start 와 필드 이름

test('script.start는 닫힌 목록에 있다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'script.start')
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir)[0].phase, 'script.start')
})

test('표에 없는 필드는 경고하되 줄은 남긴다', t => {
  // 2026-09-11 실행이 `crossverify.end`에 `malformedCorrected`를 지어 넣었다.
  // 계약 어디에도 없는 이름이고 단위도 없어서, 그것이 verdict 수인지 task 수인지
  // 리포트 본문을 읽어야 알 수 있었다. phase 이름만 닫아 두면 필드가 샌다.
  const dir = freshDir(t)
  const out = log(dir, 'crossverify.end', { upheld: 12, rejected: 4, malformedCorrected: 3 })
  assert.equal(out.status, 0)
  assert.match(out.stderr, /malformedCorrected/)
  assert.match(out.stderr, /닫힌 목록에 없다/)
  assert.equal(linesOf(dir).length, 1)
})

test('선언된 필드와 note는 경고하지 않는다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'crossverify.end', { upheld: 12, rejected: 4, needsContext: 0, malformedTasksCorrected: 3, note: '다시 셌다' })
  assert.equal(out.status, 0)
  assert.doesNotMatch(out.stderr, /닫힌 목록에 없다/)
})

test('--check는 review-tool이 쓰는 packageRoot · folderReason을 표에 없는 필드로 짚지 않는다', t => {
  // 2.31.2~2.31.4: review-tool이 tool.queued · tool.start · tool.done에 packageRoot를 적는데 표에 없어,
  // --package-root를 쓰는 모든 실행의 --check가 실패했다(2026-12-16 실행 9줄).
  const dir = freshDir(t)
  const tool = { name: 'lint', callId: '1b8f71b1', packageRoot: 'apps/frontend', folderReason: 'AGENTS.md: lint는 저장소 루트에서' }
  plant(dir, [
    { at: '2026-12-16T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.31.5', branch: 'b', changedFiles: 9 },
    { at: '2026-12-16T00:00:01.000Z', seq: 2, phase: 'tool.queued', command: 'npm run lint', ...tool },
    { at: '2026-12-16T00:00:02.000Z', seq: 3, phase: 'tool.start', detached: true, queued: true, command: 'npm run lint', ...tool },
    { at: '2026-12-16T00:00:03.000Z', seq: 4, phase: 'tool.done', exit: 0, treeSha: 'a'.repeat(40), ...tool },
    { at: '2026-12-16T00:00:04.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  assert.doesNotMatch(check(dir).stdout, /표에 없는 필드/)
})

test('--check는 표에 없는 필드 이름을 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.12.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'crossverify.end', upheld: 12, rejected: 4, malformedCorrected: 3 },
    { at: '2026-09-08T00:02:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /crossverify\.end.*malformedCorrected/)
})

// ── 기록이 통째로 빠진 실행·디스패치의 모양 ────────────────────────────────
//
// 2026-09-18 실행이 `run.start` 다음에 곧장 `script.start`를 찍고 그 사이 1863초를
// 비운 채 `--check`를 통과했다. `modules.planned`까지 없으면 기존의 "applied와
// module.done 수가 어긋난다" 경고가 아예 돌지 않기 때문이다 — **하나도 안 남긴
// 실행이 몇 개 빠뜨린 실행보다 조용했다.**

test('tool.start는 닫힌 목록에 있다', t => {
  // 도구 넷을 돌리고 끝만 넷 찍으면 442초가 이름 없는 덩어리 하나로 남는다.
  const dir = freshDir(t)
  const out = log(dir, 'tool.start', { name: 'typecheck' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir)[0].name, 'typecheck')
})

test('tool.start에 name이 없으면 경고하되 줄은 남긴다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'tool.start', {})
  assert.equal(out.status, 0)
  assert.match(out.stderr, /name/)
  assert.equal(linesOf(dir).length, 1)
})

test('--check는 디스패치 기록이 한 줄도 없으면 실패한다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T02:21:46.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 12, candidates: 20 },
    { at: '2026-09-18T02:52:49.000Z', seq: 2, phase: 'script.start', script: 'prepare-verification' },
    { at: '2026-09-18T03:03:58.000Z', seq: 3, phase: 'run.end', verdict: 'CHANGES_REQUIRED' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /디스패치 기록이 한 줄도 없다/)
  assert.match(out.stdout, /script\.start/)
})

test('--check는 모듈이 한 줄이라도 남았으면 디스패치를 없다고 하지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 12, candidates: 20 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'dispatch.start', modules: 19, inflight: 4 },
    { at: '2026-09-18T00:30:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /디스패치 기록이 한 줄도 없다/)
})

test('--check는 fan-out을 예정하지 않은 기록을 디스패치 누락으로 부르지 않는다', t => {
  // 후보가 0이면 띄울 모듈이 없다. 없는 것을 빠뜨렸다고 하면 경보가 늘 울린다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 0, candidates: 0 },
    { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 가장 긴 구간을 수치로 내고 그 사이 돌던 모듈 수를 함께 적는다', t => {
  // 모듈 넷이 나란히 도는 동안 줄이 안 남는 것은 정상이다. 그 구간을 "기록이
  // 비었다"로만 부르면 진짜 빈 구간과 구분되지 않는다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-17T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 13, candidates: 20 },
    { at: '2026-09-17T00:00:10.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-17T00:00:11.000Z', seq: 3, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-17T00:11:00.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:11:01.000Z', seq: 5, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:12:00.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.match(out.stdout, /가장 긴 무기록 구간 649s/)
  assert.match(out.stdout, /모듈 2개가 그 사이 돌고 있었다/)
})

test('--check는 아무것도 돌지 않은 빈 구간을 그렇게 부른다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T02:21:46.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 12, candidates: 20 },
    { at: '2026-09-18T02:52:49.000Z', seq: 2, phase: 'script.start', script: 'prepare-verification' },
    { at: '2026-09-18T02:52:50.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.match(out.stdout, /돌고 있던 것이 기록에 없다/)
})

test('--summary는 디스패치의 합계와 벽시계를 따로 낸다', t => {
  // 합계만 있으면 "느렸다"와 "놀았다"가 갈리지 않는다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-17T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 13 },
    { at: '2026-09-17T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-17T00:00:00.000Z', seq: 3, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-17T00:01:40.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:01:40.000Z', seq: 5, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:01:40.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /\*\*디스패치\*\* 모듈 2개 · 시도 2개\(완료 2 · 미완료 0\) · 합 200s · 벽시계 100s · 실효 동시 2\.00 · 최대 동시 2 · 슬롯 유휴 0s/)
  assert.doesNotMatch(out.stdout, /0으로 떨어졌다/)
})

// 2026-11-30 full 실행: 넷을 띄운 묶음마다 module.done 넷이 1초 안에 찍혔다. 리뷰어 실제 합 4041초가 7944초로,
// 실효 동시 1.85가 3.64로 찍혔다 — 끝 시각이 수집 시각이었다.
const waveOf = (seq, startAt, doneAt, names) => [
  ...names.map((module, i) => ({ at: startAt, seq: seq + i, phase: 'module.start', module, attempt: 1 })),
  ...names.map((module, i) => ({ at: doneAt, seq: seq + names.length + i, phase: 'module.done', module, attempt: 1, status: 'ok', failureClass: 'none' })),
]

test('--summary는 묶음마다 끝이 한꺼번에 찍힌 기록에서 모듈별 소요·합·실효 동시·유휴를 내지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-11-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.29.2', branch: 'b', changedFiles: 13 },
    ...waveOf(2, '2026-11-30T00:00:00.000Z', '2026-11-30T00:05:50.000Z', ['01-fsd', '02-type', '03-react-rules', '04-state']),
    ...waveOf(10, '2026-11-30T00:05:57.000Z', '2026-11-30T00:10:19.000Z', ['05-structure', '06-jsx', '07-naming', '08-constants']),
    { at: '2026-11-30T00:10:20.000Z', seq: 18, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /\*\*디스패치\*\* 모듈 8개 · 시도 8개\(완료 8 · 미완료 0\) · 벽시계 619s · 최대 동시 4 · \*\*모듈별 소요 미측정\*\*/)
  assert.match(out.stdout, /끝이 묶음마다 한꺼번에 기록됐다\*\* — 3개 이상을 띄운 묶음 2개 모두/)
  assert.doesNotMatch(out.stdout, /실효 동시 \d|슬롯 유휴 \d|합 \d+s/)
  assert.match(out.stdout, /기록상 묶음 사이가 빈 시간은 7s다 — 묶음 안에서 먼저 끝난 리뷰어가 기다린 시간은 여기 들어 있지 않다/)
})

test('--summary는 일부 묶음만 끝이 몰렸으면 숫자를 내되 어느 쪽으로 틀리는지 적는다', t => {
  const dir = freshDir(t)
  const spread = ['01-fsd', '02-type', '03-react-rules'].flatMap((module, i) => [
    { at: '2026-11-30T00:05:57.000Z', seq: 20 + i, phase: 'module.start', module, attempt: 1 },
  ]).concat(['01-fsd', '02-type', '03-react-rules'].map((module, i) => ({
    at: `2026-11-30T00:0${7 + i}:00.000Z`, seq: 30 + i, phase: 'module.done', module, attempt: 1, status: 'ok', failureClass: 'none',
  })))
  plant(dir, [
    { at: '2026-11-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.29.2', branch: 'b', changedFiles: 13 },
    ...waveOf(2, '2026-11-30T00:00:00.000Z', '2026-11-30T00:05:50.000Z', ['04-state', '05-structure', '06-jsx']),
    ...spread,
    { at: '2026-11-30T00:09:01.000Z', seq: 40, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /· 합 \d+s · 벽시계 \d+s · 실효 동시 /)
  assert.match(out.stdout, /묶음 2개 중 1개는 끝이 한꺼번에 기록됐다\*\*.*합과 실효 동시는 실제보다 크고 슬롯 유휴는 실제보다 작다/)
})

test('--summary는 인플라이트가 0으로 떨어진 횟수를 센다', t => {
  // 4개를 띄우고 4개가 모두 끝나기를 기다린 실행이 있다. 스킬은 정확히 그것을
  // 하지 말라고 적어 두었고, 지시는 세어 보기 전까지 지켜지지 않았다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-17T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 13 },
    { at: '2026-09-17T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-17T00:01:00.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:02:00.000Z', seq: 4, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-17T00:03:00.000Z', seq: 5, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:03:00.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /인플라이트가 1번 0으로 떨어졌다/)
  assert.match(out.stdout, /비어 있는 동안 60s가 쌓였다/)
})

// 작업별 완료 알림이 없는 호스트(OpenCode)는 묶음을 한 번에 띄우고 모두 돌아온 뒤 다음 묶음을 띄우게 되어 있다
// (steps/dispatch.md). 2026-12-17 실행의 요약은 그 호스트에도 "규칙대로면 구간은 하나다"라고 적어 설계대로 돈 실행을
// 규칙 위반처럼 읽히게 했다. 빈 시간은 그대로 센다.
test('--summary는 작업별 완료 알림이 없는 호스트의 구간을 규칙 위반으로 적지 않는다', t => {
  const events = host => [
    { at: '2026-12-17T00:00:00.000Z', seq: 1, phase: 'run.start', host, rules: 'r', version: '2.31.5', branch: 'b', changedFiles: 9 },
    { at: '2026-12-17T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-12-17T00:01:00.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-12-17T00:01:20.000Z', seq: 4, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-12-17T00:02:00.000Z', seq: 5, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-12-17T00:02:01.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ]
  const batchHost = freshDir(t)
  plant(batchHost, events('opencode'))
  const opencode = summary(batchHost).stdout
  assert.match(opencode, /인플라이트가 1번 0으로 떨어졌다/)
  assert.doesNotMatch(opencode, /규칙대로면 구간은 하나다/)
  assert.match(opencode, /이 호스트\(`opencode`\)는 작업 하나가 끝나도 오케스트레이터를 깨우지 않아 묶음을 한 번에 띄우고 모두 돌아온 뒤 다음 묶음을 띄운다 — 구간이 여럿인 것은 그 방식대로다/)
  assert.match(opencode, /비어 있는 동안 20s가 쌓였다/)

  const notifyHost = freshDir(t)
  plant(notifyHost, events('claude-code'))
  assert.match(summary(notifyHost).stdout, /한 모듈이 끝나면 즉시 다음을 넣으라는 규칙대로면 구간은 하나다/)
})

test('--summary는 끝나지 않은 시도를 최소 관측 시간으로 세고 그 사실을 적는다', t => {
  // 끝난 시도만 세면 `module.start`만 남기고 죽은 실행에서 디스패치 요약이
  // 통째로 사라진다 — 계측이 가장 필요한 순간에 가장 조용해진다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-17T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 13 },
    { at: '2026-09-17T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-17T00:00:00.000Z', seq: 3, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-17T00:01:40.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-17T00:01:40.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /모듈 2개 · 시도 2개\(완료 1 · 미완료 1\) · 합 200s/)
  assert.match(out.stdout, /끝을 남기지 않은 시도가 1개다/)
  assert.match(out.stdout, /\*\*최소\*\* 관측 시간/)
})

test('--summary는 module.done이 하나도 없는 실행에서도 디스패치를 낸다', t => {
  // 리뷰 지적: 첫 wave가 전부 미완료로 죽으면 블록 자체가 사라졌다. 죽은 실행의
  // 병목을 설명하려는 계측에서 가장 중요한 실패 경로다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9, candidates: 20 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:00.000Z', seq: 3, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-18T00:30:00.000Z', seq: 4, phase: 'module.start', module: '03-react-rules', attempt: 1 },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /모듈 3개 · 시도 3개\(완료 0 · 미완료 3\)/)
  assert.match(out.stdout, /끝을 남기지 않은 시도가 3개다/)
})

test('--check는 시작만 남은 모듈도 인플라이트로 센다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9, candidates: 20 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:01.000Z', seq: 3, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-18T00:30:01.000Z', seq: 4, phase: 'module.start', module: '03-react-rules', attempt: 1 },
  ])
  const out = check(dir)
  assert.match(out.stdout, /모듈 2개가 그 사이 돌고 있었다/)
  assert.doesNotMatch(out.stdout, /돌고 있던 것이 기록에 없다/)
})

test('--summary는 재시도를 모듈이 아니라 시도로 센다', t => {
  // 구간의 단위는 module#attempt인데 출력이 "모듈 N개"였다. 재시도한 모듈
  // 하나가 둘로 세어져, C-9가 나눠 둔 모듈 단위와 시도 단위가 다시 섞였다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:30.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'task-not-found' },
    { at: '2026-09-18T00:00:30.000Z', seq: 4, phase: 'module.start', module: '01-fsd', attempt: 2, retryOf: 'bg_a' },
    { at: '2026-09-18T00:01:40.000Z', seq: 5, phase: 'module.done', module: '01-fsd', attempt: 2, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:41.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /모듈 1개 · 시도 2개\(완료 2 · 미완료 0\)/)
})

test('--summary는 같은 시각에 인계된 시도를 배리어로 세지 않는다', t => {
  // 앞 시도 종료와 다음 시도 시작의 타임스탬프가 같으면 슬롯이 빈 것이 아니다.
  // `>=`로 두었더니 "인플라이트가 1번 0으로 떨어졌다, 유휴 0s"라는 자기모순적인
  // 경고가 나왔다 — 배리어가 아닌 것을 배리어로 세면 이 수치를 못 믿는다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:30.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:00:30.000Z', seq: 4, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-18T00:01:40.000Z', seq: 5, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:41.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.doesNotMatch(out.stdout, /0으로 떨어졌다/)
})

test('--summary는 진짜로 빈 구간은 배리어로 센다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:30.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:30.000Z', seq: 4, phase: 'module.start', module: '02-type', attempt: 1 },
    { at: '2026-09-18T00:02:00.000Z', seq: 5, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:02:01.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /인플라이트가 1번 0으로 떨어졌다/)
  assert.match(out.stdout, /비어 있는 동안 60s가 쌓였다/)
})

// ── 도구 실행의 시작·끝 짝 ────────────────────────────────────────────────
//
// `tool.start`를 닫힌 목록에 넣는 것만으로는 아무것도 강제되지 않는다. 끝만 넷
// 남긴 기록이 그대로 통과하면, 442초를 귀속할 수 없던 상태가 그대로 재발한다.

test('--check는 tool.start 없이 끝난 도구를 실패로 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'tool.done', name: 'lint', exit: 0, treeSha: 't' },
    { at: '2026-09-18T00:10:00.000Z', seq: 3, phase: 'tool.done', name: 'typecheck', exit: 2, treeSha: 't' },
    { at: '2026-09-18T00:10:01.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`tool\.start` 없이 끝난 도구/)
  assert.match(out.stdout, /lint.*typecheck/)
})

test('--check는 끝을 남기지 않은 도구를 경고로만 짚는다', t => {
  // 시작만 있고 끝이 없는 것은 "돌렸고 끝내지 못했다"는 유효한 기록이다 —
  // `script.start`에 대해 계약이 이미 그렇게 정했다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'tool.start', name: 'test' },
    { at: '2026-09-18T00:10:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.match(out.stdout, /끝을 남기지 않은 도구 1개.*test/)
})

test('--check는 시작과 끝의 이름이 다르면 양쪽 다 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'tool.start', name: 'typecheck' },
    { at: '2026-09-18T00:02:00.000Z', seq: 3, phase: 'tool.done', name: 'lint', exit: 0, treeSha: 't' },
    { at: '2026-09-18T00:02:01.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`tool\.start` 없이 끝난 도구.*lint/)
  assert.match(out.stdout, /끝을 남기지 않은 도구 1개.*typecheck/)
})

test('--check는 같은 도구가 중복 시작되면 끝나지 않은 쪽을 남긴다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'tool.start', name: 'test' },
    { at: '2026-09-18T00:01:30.000Z', seq: 3, phase: 'tool.start', name: 'test' },
    { at: '2026-09-18T00:02:00.000Z', seq: 4, phase: 'tool.done', name: 'test', exit: 0, treeSha: 't' },
    { at: '2026-09-18T00:02:01.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.match(out.stdout, /끝을 남기지 않은 도구 1개/)
})

test('--check는 같은 도구를 여러 번 정상 실행한 기록을 통과시킨다', t => {
  // C-6은 baseline과 현재를 각각 재라고 한다. 같은 `lint`가 두 트리에서 두 번
  // 도는 것이 정상이므로, 이름 유일성으로 짝지으면 정상 실행을 중복으로 부른다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'tool.start', name: 'lint' },
    { at: '2026-09-18T00:01:30.000Z', seq: 3, phase: 'tool.done', name: 'lint', exit: 0, treeSha: 'base' },
    { at: '2026-09-18T00:02:00.000Z', seq: 4, phase: 'tool.start', name: 'lint' },
    { at: '2026-09-18T00:03:00.000Z', seq: 5, phase: 'tool.done', name: 'lint', exit: 1, treeSha: 'head' },
    { at: '2026-09-18T00:03:01.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.doesNotMatch(out.stdout, /없이 끝난 도구|끝을 남기지 않은 도구/)
  assert.match(summary(dir).stdout, /\*\*도구\*\* `lint` 30s\(exit 0\) · `lint` 60s\(exit 1\)/)
})

test('--summary는 도구 이벤트가 없으면 도구 줄을 만들지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  assert.doesNotMatch(summary(dir).stdout, /\*\*도구\*\*/)
})

test('--check는 applied가 0이면 디스패치 누락으로 부르지 않는다', t => {
  // 적용할 모듈이 하나도 없다고 스스로 적은 정상 실행이다. 없는 것을
  // 빠뜨렸다고 하면 경보가 늘 울리고, 늘 울리는 경보는 신호가 아니다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 1, candidates: 20 },
    { at: '2026-09-18T00:00:10.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 0 },
    { at: '2026-09-18T00:01:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 applied가 0보다 크면 디스패치 누락을 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 9, candidates: 20 },
    { at: '2026-09-18T00:00:10.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 19 },
    { at: '2026-09-18T00:31:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /디스패치 기록이 한 줄도 없다/)
})

test('--check는 1위에 가린 2위 구간도 낸다', t => {
  // 09-18 실행에서 1위는 1863초, 2위는 442초(전체의 17%)였는데 1위만 내면
  // 2위가 그 뒤에 가린다. 실제로 그 리포트는 442초를 한 번도 언급하지 않았다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 12, candidates: 20 },
    { at: '2026-09-18T00:31:03.000Z', seq: 2, phase: 'dispatch.start', modules: 19, inflight: 4 },
    { at: '2026-09-18T00:34:49.000Z', seq: 3, phase: 'crossverify.end', upheld: 3, rejected: 0 },
    { at: '2026-09-18T00:42:11.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.match(out.stdout, /가장 긴 무기록 구간 1863s \(전체의 74%\)/)
  assert.match(out.stdout, /그 다음 2위 442s \(전체의 17%\)/)
})

test('--check는 짧은 잔구간까지 줄줄이 내지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.1', branch: 'b', changedFiles: 12 },
    { at: '2026-09-18T00:30:00.000Z', seq: 2, phase: 'crossverify.end', upheld: 3, rejected: 0 },
    { at: '2026-09-18T00:30:20.000Z', seq: 3, phase: 'synthesis.end', clusters: 2 },
    { at: '2026-09-18T00:30:40.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.match(out.stdout, /가장 긴 무기록 구간 1800s/)
  assert.doesNotMatch(out.stdout, /그 다음/)
})

test('--summary는 모듈 기록이 없으면 디스패치 줄을 만들지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 12 },
    { at: '2026-09-18T00:30:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.doesNotMatch(out.stdout, /\*\*디스패치\*\*/)
})

test('--summary는 최장 구간이 시작 표시에 붙으면 그 단계의 소요가 아니라고 적는다', t => {
  // 한 리포트가 `script.start`에 1863초가 찍힌 표를 그대로 싣고 본문에서 그
  // 시간을 언급하지 않았다. script.start 자체는 0초이고, 1863초는 그 앞의
  // 아무 기록도 없는 구간이었다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T02:21:46.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 12 },
    { at: '2026-09-18T02:52:49.000Z', seq: 2, phase: 'script.start', script: 'prepare-verification' },
    { at: '2026-09-18T02:52:49.000Z', seq: 3, phase: 'script.done', ran: true, counts: { total: 17 } },
    { at: '2026-09-18T02:53:00.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /사이\*\*의 1863s이고/)
})

test('--summary는 최장 구간이 끝 표시에 붙으면 그 문장을 붙이지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.0', branch: 'b', changedFiles: 12 },
    { at: '2026-09-18T00:30:00.000Z', seq: 2, phase: 'crossverify.end', upheld: 3, rejected: 0 },
    { at: '2026-09-18T00:30:10.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.doesNotMatch(out.stdout, /사이\*\*의/)
})

// ── 검증 대상과 판정 수 ────────────────────────────────────────────────────
//
// 2026-09-18 실행이 대상 16건을 잡고 판정 13건을 남겼다. 3건은 verifier
// 타임아웃으로 판정이 없었고, 그 사실은 리포트 산문에만 있었다. 사이드카만
// 읽으면 "검증하고 통과했다"인지 "검증하지 못했다"인지 갈리지 않는다.

const withVerify = (verify, verdicts) => ([
  { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.3', branch: 'b', changedFiles: 22 },
  { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'script.done', ran: true, counts: { total: 35, verify } },
  // 교차검증은 시작과 끝이 짝이다(아래 `crossverify.start` 없이 끝난 교차검증 참고).
  { at: '2026-09-18T00:02:00.000Z', seq: 3, phase: 'crossverify.start', targets: verify },
  { at: '2026-09-18T01:00:00.000Z', seq: 4, phase: 'crossverify.end', ...verdicts },
  { at: '2026-09-18T01:01:00.000Z', seq: 5, phase: 'run.end', verdict: 'MERGE_BLOCKED' },
])

test('noVerdict는 닫힌 목록에 있다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'crossverify.end', { upheld: 13, rejected: 0, needsContext: 0, noVerdict: 3 })
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stderr, /닫힌 목록에 없다/)
  assert.equal(linesOf(dir)[0].noVerdict, 3)
})

test('--check는 대상보다 판정이 적으면 실패한다', t => {
  const dir = freshDir(t)
  plant(dir, withVerify(16, { upheld: 13, rejected: 0, needsContext: 0 }))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /검증 대상과 판정 수가 맞지 않는다/)
  assert.match(out.stdout, /16건을 대상으로 적었는데.*13건/)
})

test('--check는 noVerdict로 채워진 차이는 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, withVerify(16, { upheld: 13, rejected: 0, needsContext: 0, noVerdict: 3 }))
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 대상보다 판정이 많아도 짚는다', t => {
  // 후보별 마지막 판정만 세야 하는데 재판정을 두 번 세면 이렇게 된다.
  const dir = freshDir(t)
  plant(dir, withVerify(10, { upheld: 9, rejected: 3, needsContext: 0 }))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /검증 대상과 판정 수가 맞지 않는다/)
})

test('--check는 대상 수가 없으면 대조하지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.3', branch: 'b', changedFiles: 22 },
    { at: '2026-09-18T00:02:00.000Z', seq: 2, phase: 'crossverify.start', targets: 13 },
    { at: '2026-09-18T01:00:00.000Z', seq: 3, phase: 'crossverify.end', upheld: 13, rejected: 0 },
    { at: '2026-09-18T01:01:00.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 교차검증을 돌리지 않은 실행을 불일치로 부르지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.3', branch: 'b', changedFiles: 22 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'script.done', ran: true, counts: { total: 35, verify: 16 } },
    { at: '2026-09-18T01:01:00.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 나중에 적힌 crossverify.end를 정본으로 쓴다', t => {
  // append-only 기록에서 정정은 앞 줄을 고치는 대신 새 줄로 온다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.3', branch: 'b', changedFiles: 22 },
    { at: '2026-09-18T00:01:00.000Z', seq: 2, phase: 'script.done', ran: true, counts: { total: 35, verify: 16 } },
    { at: '2026-09-18T00:02:00.000Z', seq: 3, phase: 'crossverify.start', targets: 16 },
    { at: '2026-09-18T01:00:00.000Z', seq: 4, phase: 'crossverify.end', upheld: 13, rejected: 0, needsContext: 0 },
    { at: '2026-09-18T01:00:44.000Z', seq: 5, phase: 'crossverify.end', upheld: 13, rejected: 0, needsContext: 0, noVerdict: 3, note: '다시 셌다' },
    { at: '2026-09-18T01:01:00.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

// ── 시작 없는 끝·열린 도구·재시도 짝 ───────────────────────────────────────
//
// `tool.done`만 남은 기록을 막았더니 `module.done`만 남은 기록이 같은 자리에
// 그대로 있었다. 검사에는 정상이고 요약에는 없는 상태가 되는데, 그것이 이
// 변경이 없애려는 "시간 귀속이 조용히 비는" 상태 그 자체다.

test('--check는 module.start 없이 끝난 시도를 실패로 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9, candidates: 20 },
    { at: '2026-09-18T00:00:10.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 1 },
    { at: '2026-09-18T00:30:00.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', findings: 2 },
    { at: '2026-09-18T00:30:01.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`module\.start` 없이 끝난 시도.*01-fsd/)
})

test('--summary는 시작 기록이 없어도 완료를 내고 소요를 미측정이라고 적는다', t => {
  // 블록이 없으면 "모듈이 안 돌았다"로 읽히는데, 끝은 남아 있으므로 돌기는 했다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:30:00.000Z', seq: 2, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', findings: 2 },
    { at: '2026-09-18T00:30:01.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /\*\*디스패치\*\* 모듈 1개 · 완료 1개 · \*\*소요 미측정\*\*/)
})

test('--summary는 짝이 있는 시도와 시작 없는 완료를 함께 낸다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:01:40.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:40.000Z', seq: 4, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:41.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /모듈 1개 · 시도 1개\(완료 1 · 미완료 0\)/)
  assert.match(out.stdout, /시작 기록 없는 완료 1개\(소요 미측정\)/)
})

test('--check는 같은 모듈·시도가 두 번 시작되면 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:30.000Z', seq: 3, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:01:40.000Z', seq: 4, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:41.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /같은 모듈·시도가 두 번 시작됐다/)
})

test('--check는 attempt를 올린 재시도의 시작은 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-18T00:00:30.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'task-not-found' },
    { at: '2026-09-18T00:00:31.000Z', seq: 4, phase: 'module.start', module: '01-fsd', attempt: 2 },
    { at: '2026-09-18T00:01:40.000Z', seq: 5, phase: 'module.done', module: '01-fsd', attempt: 2, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:01:45.000Z', seq: 6, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 1 },
    { at: '2026-09-18T00:01:46.000Z', seq: 7, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 끝나지 않은 도구도 그 구간에 돌던 것으로 센다', t => {
  // 도구 요약은 "끝 기록 없음"이라고 하는데 구간은 비었다고 하면 같은 기록이
  // 두 말을 한다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:10.000Z', seq: 2, phase: 'tool.start', name: 'test' },
    { at: '2026-09-18T00:30:10.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.match(out.stdout, /도구 1개가 그 사이 돌고 있었다/)
})

test('--summary는 타임아웃 뒤 재시작한 도구의 끝을 마지막 시작에 붙인다', t => {
  // 먼저 열린 것부터 닫았더니 5분짜리 재실행이 25분으로 기록됐다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'tool.start', name: 'test' },
    { at: '2026-09-18T00:20:00.000Z', seq: 3, phase: 'tool.start', name: 'test' },
    { at: '2026-09-18T00:25:00.000Z', seq: 4, phase: 'tool.done', name: 'test', exit: 0, treeSha: 't' },
    { at: '2026-09-18T00:25:01.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /`test` 300s\(exit 0\) · `test` 끝 기록 없음/)
})

test('--summary는 attempt가 있으면 그것으로 도구의 짝을 맞춘다', t => {
  // 추측할 것이 없어진다. 끝이 1차 시도의 것이라고 기록이 말하면 그대로 붙인다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.4', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:00:00.000Z', seq: 2, phase: 'tool.start', name: 'test', attempt: 1 },
    { at: '2026-09-18T00:20:00.000Z', seq: 3, phase: 'tool.start', name: 'test', attempt: 2 },
    { at: '2026-09-18T00:25:00.000Z', seq: 4, phase: 'tool.done', name: 'test', attempt: 1, exit: 0, treeSha: 't' },
    { at: '2026-09-18T00:25:01.000Z', seq: 5, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.match(out.stdout, /`test` 1500s\(exit 0\)/)
})

test('--summary는 callId가 있으면 그것으로 도구의 짝을 맞춘다 — baseline과 현재를 함께 돌린 경우', t => {
  // 가장 최근에 열린 시작부터 닫으면, 함께 돈 두 `lint` 중 먼저 끝난 baseline의 끝이 현재 쪽 시작에 붙어
  // 시간과 종료 코드가 서로 바뀐다. `review-tool.mjs`는 호출마다 callId를 시작과 끝 양쪽에 적는다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-10-12T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.25.1', branch: 'b', changedFiles: 9 },
    { at: '2026-10-12T00:01:00.000Z', seq: 2, phase: 'tool.start', name: 'lint', callId: 'aaaa0001' },
    { at: '2026-10-12T00:01:10.000Z', seq: 3, phase: 'tool.start', name: 'lint', callId: 'bbbb0002' },
    { at: '2026-10-12T00:01:30.000Z', seq: 4, phase: 'tool.done', name: 'lint', callId: 'aaaa0001', exit: 0, treeSha: 'base' },
    { at: '2026-10-12T00:03:00.000Z', seq: 5, phase: 'tool.done', name: 'lint', callId: 'bbbb0002', exit: 1, treeSha: 'head' },
    { at: '2026-10-12T00:03:01.000Z', seq: 6, phase: 'run.end', verdict: 'WARN' },
  ])
  assert.match(summary(dir).stdout, /`lint` 30s\(exit 0\) · `lint` 110s\(exit 1\)/)
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('도구의 callId는 닫힌 목록에 있다', t => {
  const dir = freshDir(t)
  for (const [phase, data] of [['tool.start', { name: 'lint', callId: 'aaaa0001' }], ['tool.done', { name: 'lint', exit: 0, treeSha: 't', callId: 'aaaa0001' }]]) {
    const out = log(dir, phase, data)
    assert.equal(out.status, 0, out.stderr)
    assert.doesNotMatch(out.stderr, /닫힌 목록에 없다/)
  }
})

test('도구의 attempt는 닫힌 목록에 있다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'tool.start', { name: 'test', attempt: 2 })
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stderr, /닫힌 목록에 없다/)
})

// ── 디스패치의 끝·사이드카와 리포트의 짝·표의 출처 ─────────────────────────
//
// 2026-09-18 실행이 `dispatch.start`만 남기고 끝냈는데 리포트에는 "초기 실패
// 4건 · malformed 1건 · 최종 미회수 0건"이 적혀 있었다. 그 셋이 정확히
// `dispatch.end`가 담는 값이므로 손으로 옮긴 수치다.

const dispatched = (extra = []) => ([
  { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.5', branch: 'b', changedFiles: 73, candidates: 20 },
  { at: '2026-09-18T00:00:10.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 1 },
  { at: '2026-09-18T00:00:20.000Z', seq: 3, phase: 'dispatch.start', modules: 1, inflight: 4 },
  { at: '2026-09-18T00:00:21.000Z', seq: 4, phase: 'module.start', module: '01-fsd', attempt: 1 },
  { at: '2026-09-18T00:01:00.000Z', seq: 5, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'skill-injection-invalid' },
  { at: '2026-09-18T00:01:10.000Z', seq: 6, phase: 'module.start', module: '01-fsd', attempt: 2 },
  { at: '2026-09-18T00:02:00.000Z', seq: 7, phase: 'module.done', module: '01-fsd', attempt: 2, status: 'ok', failureClass: 'none' },
  ...extra,
  { at: '2026-09-18T00:10:00.000Z', seq: 90, phase: 'run.end', verdict: 'WARN' },
])

test('--check는 dispatch.end가 없으면 실패한다', t => {
  const dir = freshDir(t)
  plant(dir, dispatched())
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`dispatch\.end`가 없다/)
  assert.match(out.stdout, /기억에서 온 것/)
})

test('--check는 dispatch.end의 수치를 module.done으로 다시 센다', t => {
  const dir = freshDir(t)
  plant(dir, dispatched([
    { at: '2026-09-18T00:03:00.000Z', seq: 8, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 1, attemptsFailed: 0 },
  ]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /attemptsTotal 1 → 기록으로 세면 2/)
  assert.match(out.stdout, /attemptsFailed 0 → 기록으로 세면 1/)
})

test('--check는 맞는 dispatch.end는 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, dispatched([
    { at: '2026-09-18T00:03:00.000Z', seq: 8, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 1 },
  ]))
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /`dispatch\.end`가 없다|`dispatch\.end`의 수치/)
})

test('--check는 특수 패스를 dispatch.end 집계에 넣지 않는다', t => {
  // numbered 모듈만 센다. 두 단위가 한 필드에서 섞이면 `ok:18`과 `module.done`
  // 20건이 어긋나던 그 문제로 돌아간다.
  const dir = freshDir(t)
  plant(dir, dispatched([
    { at: '2026-09-18T00:02:30.000Z', seq: 8, phase: 'module.start', module: 'exception', attempt: 1 },
    { at: '2026-09-18T00:02:50.000Z', seq: 9, phase: 'module.done', module: 'exception', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: '2026-09-18T00:03:00.000Z', seq: 10, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 1 },
  ]))
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /dispatch\.end`의 수치/)
})

test('--check는 앞 시도를 나중에 바로잡은 줄로 최종 상태를 정하지 않는다', t => {
  // 최종은 가장 큰 시도다. 시도 1의 목록 밖 status를 시도 2가 성공한 뒤에 바로잡으면, 마지막 줄로
  // 센 집계는 멀쩡한 dispatch.end(성공 1)를 틀렸다고 짚었다(PR #87 리뷰에서 재현).
  const dir = freshDir(t)
  const events = dispatched([
    { at: '2026-09-18T00:02:10.000Z', seq: 8, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'skill-injection-invalid', note: '시도 1의 status를 바로잡는다' },
    { at: '2026-09-18T00:03:00.000Z', seq: 9, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 1 },
  ])
  events[4] = { ...events[4], status: 'ERROR' }
  plant(dir, events)
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /dispatch\.end`의 수치/)
})

test('--check는 디스패치가 없던 실행에 dispatch.end를 요구하지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.5', branch: 'b', changedFiles: 1, candidates: 0 },
    { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

// 사이드카는 `<리포트 디렉터리>/.timing/<리포트 basename>.jsonl`이다. 한 실행이
// 리포트를 Docs에 쓰고 사이드카는 워크트리에 남겼다 — 이름도 디렉터리도 달랐다.

const wroteTo = path => ([
  { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.5', branch: 'b', changedFiles: 9 },
  { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'render.wrote', path, lines: 681 },
  { at: '2026-09-18T00:10:01.000Z', seq: 3, phase: 'run.end', verdict: 'WARN' },
])

test('--check는 사이드카와 리포트의 이름이 다르면 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, wroteTo(join(dir, 'code-review-full-refactor-3d-scan-ux-2026-09-18.md')))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /사이드카와 리포트의 이름이 다르다/)
})

test('--check는 사이드카와 리포트가 다른 디렉터리면 짚는다', t => {
  const dir = freshDir(t)
  const elsewhere = mkdtempSync(join(tmpdir(), 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  plant(dir, wroteTo(join(elsewhere, `${RUN}.md`)))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /다른 디렉터리에 있다/)
})

test('--check는 짝이 맞으면 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, wroteTo(join(dir, `${RUN}.md`)))
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--check는 render.wrote가 없으면 짝을 따지지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.5', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

test('--summary는 표의 출처와 이벤트 수를 함께 낸다', t => {
  // 한 리포트가 71행짜리 표를 실었는데 그중 4행이 사이드카와 달랐다. 위조를
  // 막을 수는 없지만 대조할 수 있게는 만든다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-18T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.13.5', branch: 'b', changedFiles: 9 },
    { at: '2026-09-18T00:10:00.000Z', seq: 2, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /> 출처: `.*code-review-full-feat-x-2026-09-01\.jsonl` · 이벤트 2개 · 마지막 `run\.end`/)
  assert.match(out.stdout, /손으로 고치면 대조가 깨진다/)
})

// ── module.done의 status 어휘 ─────────────────────────────────────────────
//
// 2026-09-30 실행(2.14.0)이 `module.done` 22줄 전부에 `status: "COMPLETED"`를 적었다.
// SKILL의 모듈 상태 이름(`PENDING → DISPATCHED → COMPLETED`)이고, 이 기록의 값은
// `ok`/`failed`다. append는 아무 말 없이 받았고, `--check`는 그것을 "terminalOk 22 →
// 기록으로 세면 0 / terminalFailed 0 → 19"로 보고했다 — 전부 성공한 실행을 전부
// 실패한 것처럼 읽는 수치다. 원인은 수가 아니라 어휘였는데 기록은 그 말을 하지 않았다.

test('module.done의 status가 ok/failed가 아니면 줄은 남기되 경고한다', t => {
  const dir = freshDir(t)
  const out = log(dir, 'module.done', { module: '01-fsd', attempt: 1, status: 'COMPLETED' })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, /status "COMPLETED"/)
  assert.match(out.stderr, /ok, failed/)
  assert.equal(linesOf(dir)[0].status, 'COMPLETED')
})

test('--check는 닫힌 목록 밖 status를 어휘 문제로 짚고 수치 불일치로 둔갑시키지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.14.0', branch: 'b', changedFiles: 52, candidates: 20 },
    { at: '2026-09-30T00:00:10.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 1 },
    { at: '2026-09-30T00:00:20.000Z', seq: 3, phase: 'dispatch.start', modules: 1, inflight: 4 },
    { at: '2026-09-30T00:00:21.000Z', seq: 4, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: '2026-09-30T00:05:00.000Z', seq: 5, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'COMPLETED', findings: 3 },
    { at: '2026-09-30T00:05:01.000Z', seq: 6, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 1, attemptsFailed: 0 },
    { at: '2026-09-30T00:10:00.000Z', seq: 7, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`module\.done`의 status가 닫힌 목록 밖이다: COMPLETED/)
  assert.doesNotMatch(out.stdout, /기록으로 세면/)
})

// 기록은 고치지 않고 덧붙인다. 목록 밖 status를 적은 줄은 같은 모듈·시도의 `module.done`을
// `note`와 함께 한 줄 더 남겨 바로잡는다 — `crossverify.end`의 정정 줄과 같은 규칙이다.
// `prepare-verification.mjs --collect`가 목록 밖 status를 거부하므로, 바로잡은 기록이
// `--check`를 통과하지 못하면 바로잡을 길이 없는 것과 같다.
const miscounted = extra => [
  { at: '2026-09-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.15.0', branch: 'b', changedFiles: 52, candidates: 20 },
  { at: '2026-09-30T00:00:10.000Z', seq: 2, phase: 'modules.planned', candidates: 20, applied: 1 },
  { at: '2026-09-30T00:00:20.000Z', seq: 3, phase: 'dispatch.start', modules: 1, inflight: 4 },
  { at: '2026-09-30T00:00:21.000Z', seq: 4, phase: 'module.start', module: '01-fsd', attempt: 1 },
  { at: '2026-09-30T00:05:00.000Z', seq: 5, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'COMPLETED', findings: 3 },
  ...extra,
  { at: '2026-09-30T00:40:00.000Z', seq: 9, phase: 'dispatch.end', terminalOk: 1, terminalFailed: 0, attemptsTotal: 1, attemptsFailed: 0 },
  { at: '2026-09-30T00:50:00.000Z', seq: 10, phase: 'run.end', verdict: 'WARN' },
]

test('--check는 note를 단 같은 시도의 module.done을 목록 밖 status의 정정으로 받는다', t => {
  const dir = freshDir(t)
  plant(dir, miscounted([
    { at: '2026-09-30T00:30:00.000Z', seq: 6, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', findings: 3, note: 'status COMPLETED를 ok로 바로잡는다' },
  ]))
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.doesNotMatch(out.stdout, /닫힌 목록 밖/)
  assert.doesNotMatch(out.stdout, /두 번 끝났다/)
  assert.doesNotMatch(out.stdout, /module\.start` 없이/)
  assert.match(out.stdout, /정정/)
})

test('--check는 note 없이 다시 온 module.done을 정정으로 받지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, miscounted([
    { at: '2026-09-30T00:30:00.000Z', seq: 6, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', findings: 3 },
  ]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /두 번 끝났다/)
})

test('--check는 목록 안 status를 바꾼 줄은 note가 있어도 정정이 아니라 재시도로 본다', t => {
  // failed → ok는 어휘를 바로잡은 것이 아니라 다른 사건이다. 재시도는 attempt를 올린다.
  const dir = freshDir(t)
  plant(dir, [
    { at: '2026-09-08T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: '2.11.0', branch: 'b', changedFiles: 9 },
    { at: '2026-09-08T00:01:00.000Z', seq: 2, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'task-not-found' },
    { at: '2026-09-08T00:02:00.000Z', seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none', note: '늦게 돌아왔다' },
    { at: '2026-09-08T00:03:00.000Z', seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /두 번 끝났다/)
})

// ── 교차검증 시작·끝의 짝과 순서 ──────────────────────────────────────────
//
// 같은 실행이 `crossverify.start` 하나에 `crossverify.end` 둘을 남겼고, 두 번째
// 끝은 `render.start` 뒤에 있었다 — 리포트를 조립하다가 판정 하나를 다시 받아
// 집계를 바꾼 것이다. `--check`는 둘 다 짚지 않았다.

const verified = middle => ([
  { at: '2026-09-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.14.0', branch: 'b', changedFiles: 52 },
  { at: '2026-09-30T00:01:00.000Z', seq: 2, phase: 'script.done', ran: true, counts: { total: 3, verify: 2 } },
  ...middle,
  { at: '2026-09-30T02:00:00.000Z', seq: 90, phase: 'run.end', verdict: 'MERGE_BLOCKED' },
])
const cvStart = (seq, minute) => ({ at: `2026-09-30T00:${String(minute).padStart(2, '0')}:00.000Z`, seq, phase: 'crossverify.start', targets: 2 })
const cvEnd = (seq, minute) => ({ at: `2026-09-30T00:${String(minute).padStart(2, '0')}:00.000Z`, seq, phase: 'crossverify.end', upheld: 2, rejected: 0, needsContext: 0, noVerdict: 0 })
const renderStart = (seq, minute) => ({ at: `2026-09-30T00:${String(minute).padStart(2, '0')}:00.000Z`, seq, phase: 'render.start', findings: 3 })

test('--check는 시작 없이 남은 crossverify.end를 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), cvEnd(5, 40)]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`crossverify\.start` 없이 끝난 교차검증: seq 5/)
})

test('--check는 끝을 남기지 않은 crossverify.start를 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2)]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /끝을 남기지 않은 교차검증: seq 3/)
})

test('--check는 render.start 뒤에 온 교차검증 기록을 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), renderStart(5, 30), cvStart(6, 40), cvEnd(7, 50)]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`render\.start`\(seq 5\) 뒤에 교차검증 기록이 있다: seq 6, 7/)
})

test('--check는 짝이 맞고 렌더 앞에서 끝난 교차검증은 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), renderStart(5, 30)]))
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
})

// ── 모듈 결과 파일 ────────────────────────────────────────────────────────
//
// 2026-09-30 실행은 producer 결과를 대화에만 들고 있다가 context 압축으로 잃었고,
// 서브에이전트가 세션 기록을 긁어 다시 조립하다 인용 하나를 망가뜨렸다. full
// 워크플로우는 결과를 받는 즉시 `<run>.<모듈>.json`으로 남기고, 그 파일에서
// `prepare-verification.mjs --collect`가 입력을 모은다. `module.done`은 모델이
// 반드시 남기는 줄이므로, 파일이 없다는 사실을 **그 자리에서** 알린다 — 압축 뒤에
// 알게 되면 되찾을 방법이 없다.

const startFull = (dir, workflow = 'full') => log(dir, 'run.start', { host: 'h', rules: 'r', version: 'v', branch: 'b', changedFiles: 1, workflow })

test('full 실행에서 결과 파일 없이 module.done ok를 남기면 경고한다', t => {
  const dir = freshDir(t)
  startFull(dir)
  const out = log(dir, 'module.done', { module: '01-fsd', attempt: 1, status: 'ok' })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, new RegExp(`${RUN}\\.01-fsd\\.json`))
  assert.equal(linesOf(dir).at(-1).phase, 'module.done')
})

test('결과 파일이 먼저 있으면 module.done에 경고하지 않는다', t => {
  const dir = freshDir(t)
  startFull(dir)
  writeFileSync(join(dir, '.timing', `${RUN}.01-fsd.json`), '{"schemaVersion":1,"findings":[],"openQuestions":[]}', 'utf8')
  const out = log(dir, 'module.done', { module: '01-fsd', attempt: 1, status: 'ok' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stderr, '')
})

test('실패로 끝난 모듈에는 결과 파일을 요구하지 않는다', t => {
  const dir = freshDir(t)
  startFull(dir)
  const out = log(dir, 'module.done', { module: '01-fsd', attempt: 1, status: 'failed', failureClass: 'malformed-output' })
  assert.equal(out.stderr, '')
})

test('full이 아닌 워크플로우에는 결과 파일을 요구하지 않는다', t => {
  const dir = freshDir(t)
  startFull(dir, 'default')
  const out = log(dir, 'module.done', { module: '01-fsd', attempt: 1, status: 'ok' })
  assert.equal(out.stderr, '')
})

// `feat/scene-graph-undo-redo` 실행(2026-09-30)은 synthesis를 시작한 뒤 판정 하나를
// 다시 받아 유지를 반박으로 바꿨다. synthesis는 반박된 지적을 입력에서 빼므로(C-6B),
// 시작한 뒤에 판정이 바뀌면 synthesis의 입력과 최종 판정이 어긋난다.
test('--check는 synthesis.start 뒤에 온 교차검증 기록을 짚는다', t => {
  const dir = freshDir(t)
  const synthesisStart = { at: '2026-09-30T00:30:00.000Z', seq: 5, phase: 'synthesis.start', findings: 3 }
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), synthesisStart, cvStart(6, 40), cvEnd(7, 50)]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`synthesis\.start`\(seq 5\) 뒤에 교차검증 기록이 있다: seq 6, 7/)
})

// ── dispatch.end 수치는 스크립트가 센다 ────────────────────────────────────
//
// 2026-09-30의 두 실행이 모두 `dispatch.end`에 특수 패스까지 넣어 셌다(22, 21 —
// 계약은 numbered 모듈만 센다). 규칙을 두 번 어긴 것은 규칙이 직관과 반대이기
// 때문이고, 세는 재료(`module.done`)는 이미 기록에 다 있다. `seq`·`at`처럼 이
// 스크립트가 센다.

const doneLine = (seq, module, attempt, status) => ({ at: `2026-09-30T00:0${seq}:00.000Z`, seq, phase: 'module.done', module, attempt, status })
const dispatchedRecord = () => [
  { at: '2026-09-30T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'h', rules: 'r', version: 'v', branch: 'b', changedFiles: 1 },
  doneLine(2, '01-fsd', 1, 'failed'),
  doneLine(3, '01-fsd', 2, 'ok'),
  doneLine(4, '02-type', 1, 'ok'),
  doneLine(5, 'props', 1, 'ok'),
]

test('dispatch.end를 수치 없이 남기면 module.done에서 numbered 모듈만 센다', t => {
  const dir = freshDir(t)
  plant(dir, dispatchedRecord())
  const out = log(dir, 'dispatch.end', {})
  assert.equal(out.status, 0, out.stderr)
  const ended = linesOf(dir).at(-1)
  assert.deepEqual(
    [ended.terminalOk, ended.terminalFailed, ended.attemptsTotal, ended.attemptsFailed],
    [2, 0, 3, 1],
  )
})

test('dispatch.end에 넘긴 수치가 기록과 다르면 경고하고 기록으로 센 값을 남긴다', t => {
  const dir = freshDir(t)
  plant(dir, dispatchedRecord())
  const out = log(dir, 'dispatch.end', { terminalOk: 3, terminalFailed: 0, attemptsTotal: 4, attemptsFailed: 1 })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, /terminalOk 3 → 기록으로 세면 2/)
  assert.equal(linesOf(dir).at(-1).terminalOk, 2)
})

// ── 작업 대장(C-12)의 기록 ────────────────────────────────────────────
//
// 대장을 거치면 한도를 넘겨 띄울 수 없다. 오케스트레이터가 대장 없이 module.start를 직접 남기면 한도는
// 문서의 숫자일 뿐이다 — 그 사실이 기록에서 드러나야 "한도 N개"를 믿을 수 있다.

const ledgerRun = (limits, middle) => ([
  { at: '2026-10-07T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'claude-code', rules: 'r', version: '2.19.0', branch: 'b', changedFiles: 1, candidates: 2, staleAfterSec: 1200, ...limits },
  { at: '2026-10-07T00:00:05.000Z', seq: 2, phase: 'modules.planned', candidates: 2, applied: 2 },
  { at: '2026-10-07T00:00:06.000Z', seq: 3, phase: 'dispatch.start', modules: 2, inflight: 4 },
  ...middle,
  { at: '2026-10-07T00:10:00.000Z', seq: 90, phase: 'dispatch.end', terminalOk: 2, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 0 },
  { at: '2026-10-07T00:20:00.000Z', seq: 91, phase: 'run.end', verdict: 'WARN' },
])
const twoModules = [
  { at: '2026-10-07T00:00:07.000Z', seq: 4, phase: 'module.start', module: '01-fsd', attempt: 1, claim: 'run/module/01-fsd#1' },
  { at: '2026-10-07T00:00:07.000Z', seq: 5, phase: 'module.start', module: '02-type', attempt: 1, claim: 'run/module/02-type#1' },
  { at: '2026-10-07T00:00:08.000Z', seq: 6, phase: 'task.bind', stage: 'module', task: '01-fsd', attempt: 1, taskId: 'bg_1' },
  { at: '2026-10-07T00:01:00.000Z', seq: 7, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', taskId: 'bg_1', resultSha256: 'a'.repeat(64) },
  { at: '2026-10-07T00:01:00.000Z', seq: 8, phase: 'module.done', module: '02-type', attempt: 1, status: 'ok' },
]

test('--check는 대장이 남기는 단계와 필드를 표 밖이라고 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, ledgerRun({ maxTasks: 4, maxDurationSec: 1800 }, [
    ...twoModules,
    { at: '2026-10-07T00:02:00.000Z', seq: 9, phase: 'crossverify.start', targets: 1 },
    { at: '2026-10-07T00:02:01.000Z', seq: 10, phase: 'verify.start', task: 'bundle-1', attempt: 1, kind: 'bundle', claim: 'run/verify/bundle-1#1' },
    { at: '2026-10-07T00:03:00.000Z', seq: 11, phase: 'verify.done', task: 'bundle-1', attempt: 1, status: 'failed', failureClass: 'cancelled', cancelReason: 'max-duration' },
    { at: '2026-10-07T00:03:00.000Z', seq: 12, phase: 'dispatch.halt', reason: 'max-duration', stage: 'verify', queuedTasks: [], running: 0 },
    { at: '2026-10-07T00:04:00.000Z', seq: 13, phase: 'crossverify.end', upheld: 0, rejected: 0, needsContext: 0, noVerdict: 1 },
  ]))
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /표에 없는|닫힌 목록 밖|failureClass/, out.stdout)
})

test('--check는 호출 한도를 넘겨 띄운 구간을 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, ledgerRun({ maxTasks: 1 }, twoModules))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /호출 한도를 넘겨 띄웠다: `run\.start`\(seq 1\)의 maxTasks는 1인데 그 구간에 시도 2개가 시작됐다/)
})

test('--check는 새 구간(run.resume)의 호출은 그 구간의 한도로 센다', t => {
  const dir = freshDir(t)
  plant(dir, ledgerRun({ maxTasks: 1 }, [
    twoModules[0],
    { at: '2026-10-07T00:00:07.500Z', seq: 41, phase: 'dispatch.halt', reason: 'max-tasks', stage: 'module', queuedTasks: ['02-type'], running: 1 },
    { at: '2026-10-07T00:00:07.600Z', seq: 42, phase: 'run.resume', maxTasks: 1 },
    { ...twoModules[1], seq: 43 },
    ...twoModules.slice(2),
  ]))
  assert.doesNotMatch(check(dir).stdout, /한도를 넘겨|멈춘 뒤에/)
})

test('--check는 디스패치를 멈춘 뒤에 띄운 시도를 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, ledgerRun({}, [
    twoModules[0],
    { at: '2026-10-07T00:00:07.500Z', seq: 41, phase: 'dispatch.halt', reason: 'user', running: 1 },
    { ...twoModules[1], seq: 43 },
    ...twoModules.slice(2),
  ]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /디스패치를 멈춘 뒤에 띄웠다: `dispatch\.halt`\(seq 41, user\) 뒤에 시작된 시도 1개\(seq 43\)/)
})

test('--check는 같은 검증 작업·시도가 두 번 시작되거나 끝난 것을 짚고, 새 교차검증 라운드는 따로 센다', t => {
  const dir = freshDir(t)
  const verifyOnce = (seq, minute) => ([
    { at: `2026-10-07T00:0${minute}:00.000Z`, seq, phase: 'verify.start', task: 'bundle-1', attempt: 1 },
    { at: `2026-10-07T00:0${minute}:30.000Z`, seq: seq + 1, phase: 'verify.done', task: 'bundle-1', attempt: 1, status: 'ok' },
  ])
  plant(dir, ledgerRun({}, [...twoModules, { at: '2026-10-07T00:02:00.000Z', seq: 20, phase: 'crossverify.start', targets: 1 }, ...verifyOnce(21, 3), ...verifyOnce(23, 4)]))
  const out = check(dir)
  assert.match(out.stdout, /같은 검증 작업·시도가 두 번 시작됐다: bundle-1#1/)
  assert.match(out.stdout, /같은 검증 작업·시도가 두 번 끝났다: bundle-1#1/)

  plant(dir, ledgerRun({}, [...twoModules,
    { at: '2026-10-07T00:02:00.000Z', seq: 20, phase: 'crossverify.start', targets: 1 }, ...verifyOnce(21, 3),
    { at: '2026-10-07T00:03:50.000Z', seq: 30, phase: 'crossverify.start', targets: 1 }, ...verifyOnce(31, 4)]))
  assert.doesNotMatch(check(dir).stdout, /같은 검증 작업/)
})

test('목록 밖 멈춤 이유와 취소 사유는 기록하되 경고한다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start', { host: 'h' })
  const out = log(dir, 'dispatch.halt', { reason: 'bored' })
  assert.equal(out.status, 0)
  assert.match(out.stderr, /dispatch\.halt`의 reason "bored"는 C-9의 닫힌 목록에 없다/)
})

// ── PR #93 리뷰: 이어 간 부분 보고 ─────────────────────────────────────

const resumedRun = (haltFirst = true) => ledgerRun({ maxTasks: 1 }, [
  twoModules[0],
  ...(haltFirst ? [{ at: '2026-10-07T00:00:07.500Z', seq: 41, phase: 'dispatch.halt', reason: 'max-tasks', stage: 'module', queuedTasks: ['02-type'], running: 1 }] : []),
  { ...twoModules[3], seq: 42 },
  { at: '2026-10-07T00:02:00.000Z', seq: 43, phase: 'crossverify.start', targets: 1, round: 'a' },
  { at: '2026-10-07T00:03:00.000Z', seq: 44, phase: 'crossverify.end', upheld: 1, rejected: 0, needsContext: 0, noVerdict: 0 },
  { at: '2026-10-07T00:04:00.000Z', seq: 45, phase: 'render.start', findings: 1 },
  { at: '2026-10-07T00:04:10.000Z', seq: 46, phase: 'render.wrote', path: 'x.md', lines: 3 },
  { at: '2026-10-07T00:04:20.000Z', seq: 47, phase: 'run.end', verdict: 'INCONCLUSIVE' },
  { at: '2026-10-08T00:00:00.000Z', seq: 48, phase: 'run.resume', maxTasks: 3 },
  { ...twoModules[1], at: '2026-10-08T00:00:01.000Z', seq: 49 },
  { ...twoModules[4], at: '2026-10-08T00:01:00.000Z', seq: 50 },
  { at: '2026-10-08T00:02:00.000Z', seq: 51, phase: 'crossverify.start', targets: 2, round: 'b' },
  { at: '2026-10-08T00:03:00.000Z', seq: 52, phase: 'crossverify.end', upheld: 2, rejected: 0, needsContext: 0, noVerdict: 0 },
  { at: '2026-10-08T00:04:00.000Z', seq: 53, phase: 'render.start', findings: 2 },
])

test('--check는 멈춘 구간의 부분 보고 뒤에 이어 간 실행을 문제로 짚지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, resumedRun())
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /`run\.end`\(seq 47\) 뒤에 줄이 더 있다|뒤에 교차검증 기록이 있다/, out.stdout)
})

test('--check는 멈추지 않은 구간의 run.end 뒤에 이어 간 기록을 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, resumedRun(false))
  assert.match(check(dir).stdout, /`run\.end`\(seq 47\) 뒤에 줄이 더 있다 — 이어 갈 수 있는 끝은/)
})

// ── 2.16.0 실행(2026-10-06) 후속 ─────────────────────────────────────────
//
// 그 실행은 routed 출력이 깨져 검증 준비를 다시 돌렸고, 첫 준비가 남긴 `crossverify.start`(seq 54)가
// 끝 없이 남았다. 검증을 다시 준비하는 것은 정상 절차이므로(C-12의 새 라운드) 대체된 라운드는 문제가 아니다.
// 또 SKILL이 `run.end` 뒤에 검사하라고 해서, 찾은 빈 곳을 채우려 `run.end` 뒤에 줄을 덧붙였다.

const checkWith = (dir, ...flags) => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', RUN, '--check', ...flags,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

test('--check는 검증을 다시 준비해 대체된 교차검증 시작을 문제로 세지 않고 알리기만 한다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvStart(4, 3), cvEnd(5, 20), renderStart(6, 30)]))
  const out = check(dir)
  assert.equal(out.status, 0, out.stdout)
  assert.doesNotMatch(out.stdout, /끝을 남기지 않은 교차검증/)
  assert.match(out.stdout, /검증을 다시 준비해 대체된 교차검증: seq 3 → 4/)
})

test('--check는 마지막 라운드가 끝나지 않았으면 여전히 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), cvStart(5, 30)]))
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /끝을 남기지 않은 교차검증: seq 5/)
})

test('--check --before-end는 run.end를 남기기 전에 돌린다 — 끝이 없는 것을 문제로 세지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), renderStart(5, 30)]).slice(0, -1))
  assert.match(check(dir).stdout, /`run\.end`가 없다/)
  const out = checkWith(dir, '--before-end')
  assert.equal(out.status, 0, out.stdout)
})

test('--check --before-end는 이미 끝난 기록이면 끝낸 뒤에 덧붙이지 말라고 짚는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([cvStart(3, 2), cvEnd(4, 20), renderStart(5, 30)]))
  const out = checkWith(dir, '--before-end')
  assert.equal(out.status, 1)
  assert.match(out.stdout, /`--before-end`는 `run\.end`를 남기기 전에 돌린다 — 이 기록은 seq 90에서 이미 끝났다/)
})

test('--before-end는 --check 없이 받지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, verified([]))
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--summary', '--before-end'], { encoding: 'utf8' })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--before-end는 --check와 함께 쓴다/)
})

// ── 2.26.0 실행(2026-10-13) 후속 ─────────────────────────────────────────

test('--summary --out은 같은 표를 파일에 UTF-8로 쓰고 쓴 자리만 낸다 — --summary 없이는 받지 않는다', t => {
  // 그 실행은 이 표를 PowerShell 변수로 받아 리포트에 끼웠고, 한글이 깨진 리포트를 저장했다.
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: '기능/한글', changedFiles: 1 }).status, 0)
  assert.equal(log(dir, 'render.start', { findings: 1 }).status, 0)
  const plain = summary(dir)
  assert.equal(plain.status, 0, plain.stderr)
  const path = join(dir, '.timing', `${RUN}.timeline.md`)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--summary', '--out', path], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(readFileSync(path, 'utf8'), plain.stdout)
  const written = JSON.parse(out.stdout)
  assert.deepEqual([written.out, written.lines], [path, plain.stdout.split('\n').length - 1])
  const refused = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--check', '--out', path], { encoding: 'utf8' })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /--out은 --summary와 함께 쓴다/)
})

test('run.start는 base 앞섬·겹친 파일·의존성 변경을 경고 없이 받는다(C-6)', t => {
  const dir = freshDir(t)
  const out = log(dir, 'run.start', {
    host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 2,
    baseAhead: 4, baseOverlapCount: 2, baseOverlap: ['package-lock.json', 'package.json'], dependencyFiles: ['package.json'],
  })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stderr, '')
  const scalar = spawnSync(process.execPath, [SCRIPT, '--dir', freshDir(t), '--run', RUN, '--phase', 'run.start',
    '--set', 'host=test', '--set', 'rules=r', '--set', 'version=v', '--set', 'branch=b', '--set', 'changedFiles=1', '--set', 'baseOverlap=package.json'], { encoding: 'utf8' })
  assert.equal(scalar.status, 2, '목록을 문자열 하나로 밀어 넣지 않는다')
  assert.match(scalar.stderr, /baseOverlap/)
})

// 순번(seq)은 지금까지 쓴 줄 수로 정한다. 두 프로세스가 같은 순간 읽고 쓰면 같은 번호가 두 줄에 붙는다 — 2026-10-06과
// 10-13 실행의 기록에 그런 줄이 있었다(함께 띄운 모듈의 module.start, 함께 띄운 도구의 tool.start). 기록은 잠금 안에서 쓴다.
const appendAsync = (dir, phase, data) => new Promise(resolve => {
  const child = spawn(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--phase', phase, '--data', JSON.stringify(data)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('close', status => resolve({ status, stderr }))
})

test('다른 프로세스가 기록을 잠그고 있으면 풀릴 때까지 기다렸다가 쓴다', async t => {
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'test' }).status, 0)
  const lock = join(dir, '.timing', `${RUN}.jsonl.lock`)
  writeFileSync(lock, 'held by test', 'utf8')
  const pending = appendAsync(dir, 'tool.start', { name: 'test' })
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(linesOf(dir).length, 1, '잠금이 풀리기 전에는 쓰지 않는다')
  rmSync(lock)
  const out = await pending
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(linesOf(dir).map(line => [line.seq, line.phase]), [[1, 'run.start'], [2, 'tool.start']])
  assert.equal(existsSync(lock), false, '쓴 뒤에는 잠금을 지운다')
})

test('잡은 프로세스가 죽어 남은 오래된 잠금은 치우고 쓴다', t => {
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'test' }).status, 0)
  const lock = join(dir, '.timing', `${RUN}.jsonl.lock`)
  writeFileSync(lock, '12345', 'utf8')
  const old = new Date(Date.now() - 120000)
  utimesSync(lock, old, old)
  const out = log(dir, 'tool.start', { name: 'test' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(dir).length, 2)
})

test('여러 프로세스가 함께 써도 순번이 겹치지 않는다', async t => {
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'test' }).status, 0)
  const outs = await Promise.all(Array.from({ length: 16 }, (_, at) => appendAsync(dir, 'tool.start', { name: `t${at}` })))
  for (const out of outs) assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(linesOf(dir).map(line => line.seq), Array.from({ length: 17 }, (_, at) => at + 1))
})

test('--check는 순번이 겹친 기록을 짚는다 — 잠금 밖에서 쓴 줄이다', t => {
  const dir = freshDir(t)
  const at = '2026-10-13T09:32:41.107Z'
  plant(dir, [
    { at, seq: 1, sinceStartSec: 0, phase: 'run.start', host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1 },
    { at, seq: 2, sinceStartSec: 0, phase: 'tool.start', name: 'test', callId: '1118d5b7' },
    { at, seq: 2, sinceStartSec: 0, phase: 'tool.start', name: 'lint', callId: 'f92e750d' },
  ])
  const out = check(dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout + out.stderr, /seq가 겹친다\(2\)/)
})

test('run.start는 base 끝 SHA와 기존 구현 검색 예정을 경고 없이 받고, reuseSearch는 닫힌 목록이다', t => {
  const base = { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 2, baseHead: 'a'.repeat(40) }
  const out = log(freshDir(t), 'run.start', { ...base, reuseSearch: 'planned' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stderr, '')
  const odd = log(freshDir(t), 'run.start', { ...base, reuseSearch: 'maybe' })
  assert.match(odd.stderr, /reuseSearch/)
})

// ── 기존 구현 검색(C-6C)의 기록 ─────────────────────────────────────────────
// 검색은 디스패치와 함께 돈다. 기존 script.start·script.done을 쓰면 --check가 검증 집계와 디스패치 뒤 순서를 그 줄로
// 읽어 의미가 바뀐다 — 그래서 전용 단계(reuse.planned·reuse.start·reuse.done)로 남긴다.
const reuseAt = sec => new Date(Date.UTC(2026, 9, 15, 0, 0, 0) + sec * 1000).toISOString()
const reuseStart = extra => ({ at: reuseAt(0), seq: 1, sinceStartSec: 0, phase: 'run.start', host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1, runId: 'r-1', head: 'a'.repeat(40), reuseSearch: 'planned', ...extra })
const reuseLine = (sec, phase, data = {}) => ({ at: reuseAt(sec), sinceStartSec: sec, phase, ...data })
const numbered = events => events.map((event, at) => ({ ...event, seq: at + 1 }))
const reuseProblems = out => (out.stdout + out.stderr).split('\n').filter(line => /검색|reuse|05-structure/.test(line))

test('reuse 단계는 표에 있고, reuse.done의 status는 닫힌 목록이다', t => {
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1, reuseSearch: 'planned' }).status, 0)
  const planned = log(dir, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: '.timing/x.reuse-plan.json', runId: 'r-1', head: 'a'.repeat(40), baseHead: 'b'.repeat(40), waitSec: 900 })
  assert.equal(planned.stderr, '')
  assert.equal(log(dir, 'reuse.start', { searchId: 's1', plan: 'p', planSha256: 'c'.repeat(64) }).stderr, '')
  assert.equal(log(dir, 'reuse.done', { searchId: 's1', status: 'partial', reason: 'candidate-limit', targets: { complete: 6, partial: 2 }, out: 'o', outSha256: 'd'.repeat(64), durationSec: 12 }).stderr, '')
  const odd = log(dir, 'reuse.done', { searchId: 's1', status: 'ok' })
  assert.match(odd.stderr, /status/)
})

test('--check는 검색을 예정했는데 계획·시작·끝이 빠진 실행을 짚는다', t => {
  const cases = [
    [[reuseStart()], /`reuse\.planned`가 없다/],
    [[reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' })], /계획했지만 실행하지 않았다/],
    [[reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' })], /시작한 검색\(s1\)의 끝이 없다/],
  ]
  for (const [events, pattern] of cases) {
    const dir = freshDir(t)
    plant(dir, numbered(events))
    const out = check(dir)
    assert.equal(out.status, 1)
    assert.match(out.stdout, pattern)
  }
})

// ── 도구 실행(C-6) ─────────────────────────────────────────────────────────
// 2026-11-10 full 실행 둘 중 하나는 lint·typecheck·test를 돌리지 않았고 사유도 남기지 않았다. SKILL에 "모듈이 도는
// 동안 함께 돌린다"와 "실행했으면 따로 보고한다"가 함께 있어 돌릴지가 모호했다. 이제 기본은 돌리고, 건너뛴 도구는
// 닫힌 목록의 이유로 `tool.skipped`에 남긴다. 시작이 그렇게 정한 실행(`toolRun: required`)만 검사한다.
const toolStart = extra => reuseStart({ reuseSearch: undefined, toolRun: 'required', workflow: 'full', ...extra })

test('tool.skipped는 표에 있고, reasonCode는 닫힌 목록이다', t => {
  const dir = freshDir(t)
  assert.equal(log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1, toolRun: 'required' }).stderr, '')
  assert.equal(log(dir, 'tool.skipped', { name: 'test', reasonCode: 'no-script', reason: 'apps/web/package.json에 test 스크립트가 없다' }).stderr, '')
  const odd = log(dir, 'tool.skipped', { name: 'lint', reasonCode: 'slow' })
  assert.equal(odd.status, 0)
  assert.match(odd.stderr, /reasonCode "slow"는 C-9의 닫힌 목록에 없다/)
})

test('--check는 도구를 돌리지도 건너뛴 이유를 남기지도 않은 full 실행을 짚는다', t => {
  const bare = freshDir(t)
  plant(bare, numbered([toolStart(), reuseLine(50, 'render.start', { findings: 0 })]))
  const out = check(bare)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /도구 lint·typecheck·test를 돌리지도, 건너뛴 이유\(`tool\.skipped`\)를 남기지도 않았다/)

  const ran = (name, callId, at) => [reuseLine(at, 'tool.start', { name, callId }), reuseLine(at + 1, 'tool.done', { name, exit: 0, treeSha: 'x', callId })]
  const all = freshDir(t)
  plant(all, numbered([toolStart(), ...ran('lint', 'c1', 5), ...ran('typecheck', 'c2', 7), reuseLine(9, 'tool.skipped', { name: 'test', reasonCode: 'no-script' }), reuseLine(50, 'render.start', { findings: 0 })]))
  assert.doesNotMatch(check(all).stdout, /돌리지도, 건너뛴 이유/)

  // PR #112 리뷰: 도구 하나의 기록만 있어도 통과했다. 검사는 도구마다 한다 — 빠진 도구만 이름을 댄다
  const oneSkip = freshDir(t)
  plant(oneSkip, numbered([toolStart(), reuseLine(5, 'tool.skipped', { name: 'test', reasonCode: 'no-script' }), reuseLine(50, 'render.start', { findings: 0 })]))
  const partial = checkWith(oneSkip, '--before-end')
  assert.equal(partial.status, 1)
  assert.match(partial.stdout, /도구 lint·typecheck를 돌리지도, 건너뛴 이유/)

  const oneRan = freshDir(t)
  plant(oneRan, numbered([toolStart(), ...ran('lint', 'c1', 5), reuseLine(50, 'render.start', { findings: 0 })]))
  assert.match(check(oneRan).stdout, /도구 typecheck·test를 돌리지도, 건너뛴 이유/)

  // 다시 돌린 것(`test-rerun`)은 그 도구를 돌린 것이 아니다 — 먼저 돈 `test`가 있어야 한다
  const rerunOnly = freshDir(t)
  plant(rerunOnly, numbered([toolStart(), ...ran('lint', 'c1', 5), ...ran('typecheck', 'c2', 7), ...ran('test-rerun', 'c3', 9), reuseLine(50, 'render.start', { findings: 0 })]))
  assert.match(check(rerunOnly).stdout, /도구 test를 돌리지도, 건너뛴 이유/)

  // 기존 구현 검색과 재현 명령(C-11)은 같은 스크립트로 돌지만 도구 게이트가 아니다
  const notGate = freshDir(t)
  plant(notGate, numbered([toolStart(), reuseLine(5, 'tool.start', { name: 'reuse-search', callId: 'c2' }), reuseLine(6, 'tool.start', { name: 'repro', callId: 'c3', candidateId: '04-1#1' }), reuseLine(50, 'render.start', { findings: 0 })]))
  assert.match(check(notGate).stdout, /돌리지도, 건너뛴 이유/)

  // 이 필드가 없는 예전 기록은 묻지 않는다
  const legacy = freshDir(t)
  plant(legacy, numbered([toolStart({ toolRun: undefined }), reuseLine(50, 'render.start', { findings: 0 })]))
  assert.doesNotMatch(check(legacy).stdout, /돌리지도, 건너뛴 이유/)
})

test('--check는 끝을 남기지 못한 검색을 위반이 아니라 미완료로 알린다 — 감싼 review-tool은 끝났다', t => {
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'tool.start', { name: 'reuse-search', callId: 'c' }),
    reuseLine(7, 'reuse.start', { searchId: 's1', plan: 'p' }), reuseLine(9, 'tool.done', { name: 'reuse-search', exit: 1, treeSha: 'x', callId: 'c' })]))
  const out = check(dir)
  assert.doesNotMatch(out.stdout, /  - .*검색\(s1\)의 끝이 없다/)
  assert.match(out.stdout, /  · .*검색\(s1\)이 끝을 남기지 못하고 끝났다/)
})

test('--check는 검색의 끝과 결과 파일이 다른 실행·시도·상태를 가리키면 짚는다', t => {
  const dir = freshDir(t)
  const out = join(dir, '.timing', 'x.reuse-context.json')
  plant(dir, numbered([reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p', planSha256: 'c'.repeat(64) }),
    reuseLine(9, 'reuse.done', { searchId: 's1', status: 'complete', out })]))
  writeFileSync(out, JSON.stringify({ schemaVersion: 1, runId: 'r-2', searchId: 's0', status: 'partial', head: 'a'.repeat(40), planSha256: 'e'.repeat(64) }), 'utf8')
  const result = check(dir)
  assert.equal(result.status, 1)
  for (const field of ['runId', 'searchId', 'status', 'planSha256']) assert.match(result.stdout, new RegExp(`검색 결과 파일의 ${field}`))
  // 맞는 파일이면 짚지 않는다
  writeFileSync(out, JSON.stringify({ schemaVersion: 1, runId: 'r-1', searchId: 's1', status: 'complete', head: 'a'.repeat(40), planSha256: 'c'.repeat(64) }), 'utf8')
  assert.doesNotMatch(check(dir).stdout, /검색 결과 파일의/)
})

test('--check는 05가 검색이 풀리기 전에 시작했으면 짚는다', t => {
  const early = freshDir(t)
  plant(early, numbered([reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(8, 'module.start', { module: '05-structure', attempt: 1 }), reuseLine(9, 'reuse.done', { searchId: 's1', status: 'complete' })]))
  assert.match(check(early).stdout, /`05-structure`가 기존 구현 검색이 풀리기 전에 시작했다/)
  const after = freshDir(t)
  plant(after, numbered([reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(9, 'reuse.done', { searchId: 's1', status: 'failed', reason: 'git-grep-failed' }), reuseLine(10, 'module.start', { module: '05-structure', attempt: 1 })]))
  assert.doesNotMatch(check(after).stdout, /풀리기 전에 시작했다/)
})

test('--check는 검색을 예정하지 않은 예전 기록에 검색 미실행을 묻지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart({ reuseSearch: undefined }), reuseLine(8, 'module.start', { module: '05-structure', attempt: 1 })]))
  assert.deepEqual(reuseProblems(check(dir)), [])
})

test('--check의 무기록 구간은 검색이 도는 동안을 비었다고 하지 않는다', t => {
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(300, 'reuse.done', { searchId: 's1', status: 'complete' })]))
  assert.match(check(dir).stdout, /가장 긴 무기록 구간 294s .*`reuse\.start` → `reuse\.done` — 기존 구현 검색이 그 사이 돌고 있었다/)
})

// 검색은 다른 모듈과 겹쳐 돈다. 단계 시간을 더해 전체 지연으로 읽지 않도록 --summary가 네 값을 따로 낸다:
// 첫 디스패치까지, 검색 경과, 05가 검색을 기다린 시간(05 차례가 왔는데 검색이 풀리지 않은 때→검색 해제), 전체.
test('--summary는 첫 디스패치까지·검색 경과·05 대기·전체를 따로 낸다', t => {
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart(),
    reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }),
    reuseLine(20, 'module.start', { module: '04-state', attempt: 1 }),
    reuseLine(20, 'reuse.held', { module: '05-structure', searchId: 's1', state: 'planned' }),
    reuseLine(21, 'tool.start', { name: 'reuse-search', callId: 'c' }),
    reuseLine(22, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(142, 'reuse.done', { searchId: 's1', status: 'complete', targets: { complete: 2 }, durationSec: 120 }),
    reuseLine(143, 'tool.done', { name: 'reuse-search', exit: 0, treeSha: 'x', callId: 'c' }),
    reuseLine(143, 'module.start', { module: '05-structure', attempt: 1 }),
    reuseLine(200, 'module.done', { module: '04-state', attempt: 1, status: 'ok' }),
    reuseLine(300, 'module.done', { module: '05-structure', attempt: 1, status: 'ok' }),
    reuseLine(400, 'run.end', { verdict: 'x' }),
  ]))
  const out = summary(dir)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /\*\*기존 구현 검색\*\* 첫 디스패치까지 20s · 검색 120s\(complete\) · 05 대기 122s\(05 차례가 왔는데 검색이 풀리지 않은 때→검색 해제\) · 전체 400s — 검색은 모듈과 겹쳐 돌므로 더하지 않는다/)
})

// 2026-12-21 실행: 05는 둘째 묶음(345초)에서 띄워졌고 검색은 그 전에 풀렸다 — 기다린 적이 없는데 첫 디스패치부터 재서
// 「05 대기 47s」로 적었다. 잡아 둔 기록이 없는 05는 기다리지 않은 것이고, 그 기록을 남기기 전의 기록은 재지 않는다.
test('--summary는 작업 대장이 05를 잡아 둔 적이 없으면 05 대기를 0으로 세지 않고 「대기 없음」으로, 예전 기록은 미측정으로 낸다', t => {
  const events = version => numbered([reuseStart({ version }),
    reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }),
    reuseLine(20, 'module.start', { module: '04-state', attempt: 1 }),
    reuseLine(22, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(67, 'reuse.done', { searchId: 's1', status: 'complete', targets: { complete: 2 }, durationSec: 45 }),
    reuseLine(345, 'module.start', { module: '05-structure', attempt: 1 }),
    reuseLine(400, 'module.done', { module: '05-structure', attempt: 1, status: 'ok' }),
  ])
  const fresh = freshDir(t)
  plant(fresh, events('2.31.9'))
  assert.match(summary(fresh).stdout, /검색 45s\(complete\) · 05 대기 없음\(05 차례에 검색이 이미 풀렸다\)/)
  // 2.31.8은 슬롯이 모두 찬 때부터 `reuse.held`를 남겼다 — 그 줄이 있어도 05가 기다린 시간이 아니다(PR #126 리뷰)
  const earlyHeld = reuseLine(20, 'reuse.held', { module: '05-structure', searchId: 's1', state: 'planned' })
  for (const version of ['2.31.7', '2.31.8']) {
    const legacy = freshDir(t)
    const planted = events(version)
    plant(legacy, version === '2.31.8' ? numbered([...planted.slice(0, 3).map(({ seq, ...event }) => event), earlyHeld, ...planted.slice(3).map(({ seq, ...event }) => event)]) : planted)
    assert.match(summary(legacy).stdout, /05 대기 미측정\(05 차례에 검색이 막았는지 남기지 않은 2\.31\.9 이전 기록\)/)
  }
})

test('--summary는 시작하지 않은 검색의 경과를 재지 않고, 예전 기록에는 검색 줄을 내지 않는다', t => {
  const unstarted = freshDir(t)
  plant(unstarted, numbered([reuseStart(),
    reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p', waitSec: 60 }),
    reuseLine(20, 'reuse.held', { module: '05-structure', searchId: 's1', state: 'planned' }),
    reuseLine(70, 'module.start', { module: '05-structure', attempt: 1 }),
    reuseLine(90, 'module.done', { module: '05-structure', attempt: 1, status: 'ok' }),
  ]))
  const out = summary(unstarted)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /\*\*기존 구현 검색\*\* 첫 디스패치까지 70s · 검색 시작 기록 없음\(timed-out\) · 05 대기 45s\(05 차례가 왔는데 검색이 풀리지 않은 때→검색 해제\) · 전체 90s/)

  const legacy = freshDir(t)
  plant(legacy, numbered([reuseStart({ reuseSearch: undefined }), reuseLine(20, 'module.start', { module: '05-structure', attempt: 1 }), reuseLine(90, 'module.done', { module: '05-structure', attempt: 1, status: 'ok' })]))
  assert.doesNotMatch(summary(legacy).stdout, /기존 구현 검색/)
})

// 정상으로 돈 05를 위반으로 짚지 않는다 — 상한 뒤에 늦게 온 끝, 실패한 검색 뒤 05가 나간 다음의 재등록, 끝 없이 매달린
// 검색(감싼 review-tool은 상한보다 늦게 끝난다). 05는 띄운 순간의 기록으로 판단한다.
test('--check는 05를 띄운 순간에 풀려 있었으면 짚지 않는다 — 늦은 끝·재등록·매달린 검색', t => {
  const cases = [
    [reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p', waitSec: 60 }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' }),
      reuseLine(66, 'module.start', { module: '05-structure', attempt: 1 }), reuseLine(200, 'reuse.done', { searchId: 's1', status: 'complete' })],
    [reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' }),
      reuseLine(9, 'reuse.done', { searchId: 's1', status: 'failed', reason: 'plan-invalid' }), reuseLine(10, 'module.start', { module: '05-structure', attempt: 1 }),
      reuseLine(20, 'reuse.planned', { searchId: 's2', scopeSha256: 'h', plan: 'p' }), reuseLine(21, 'reuse.start', { searchId: 's2', plan: 'p' }), reuseLine(50, 'reuse.done', { searchId: 's2', status: 'complete' })],
    [reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p', waitSec: 60 }), reuseLine(6, 'tool.start', { name: 'reuse-search', callId: 'c' }),
      reuseLine(7, 'reuse.start', { searchId: 's1', plan: 'p' }), reuseLine(70, 'module.start', { module: '05-structure', attempt: 1 }),
      reuseLine(1806, 'tool.done', { name: 'reuse-search', exit: null, treeSha: 'x', callId: 'c' })],
  ]
  for (const events of cases) {
    const dir = freshDir(t)
    plant(dir, numbered(events))
    assert.doesNotMatch(check(dir).stdout, /풀리기 전에 시작했다/)
  }
})

test('--check는 검색 결과 파일이 검색이 기록한 해시와 다르면 짚는다 — 검색 뒤에 바뀐 파일이다', t => {
  const dir = freshDir(t)
  const out = join(dir, '.timing', 'x.reuse-context.json')
  const body = JSON.stringify({ schemaVersion: 1, runId: 'r-1', searchId: 's1', status: 'complete', head: 'a'.repeat(40) })
  const outSha256 = createHash('sha256').update(body).digest('hex')
  plant(dir, numbered([reuseStart(), reuseLine(5, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }), reuseLine(6, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(9, 'reuse.done', { searchId: 's1', status: 'complete', out, outSha256 })]))
  writeFileSync(out, body, 'utf8')
  assert.doesNotMatch(check(dir).stdout, /검색 결과 파일의 해시/)
  writeFileSync(out, body.replace('"status"', '"extra":1,"status"'), 'utf8')
  assert.match(check(dir).stdout, /검색 결과 파일의 해시\([0-9a-f]{12}\)가 기록\([0-9a-f]{12}\)과 다르다/)
})

test('검색을 등록한 뒤 시작하기 전까지의 구간은 계획 작성으로 센다 — "기록에 없다"로 적지 않는다', t => {
  // 2026-11-30 OpenCode 실행: reuse.planned → tool.start(reuse-search) 558초(전체의 27%). 그동안 계획 서브에이전트가
  // 도구를 47번 쓰며 계획을 썼는데, --check와 --summary는 둘 다 "무엇이 그 시간을 썼는지 알 수 없다"고 적었다.
  // 등록과 시작이 같은 searchId로 짝지어지므로 그 사이는 계획을 쓰는 시간이다.
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart(), reuseLine(76, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }),
    reuseLine(634, 'tool.start', { name: 'reuse-search', callId: 'c1', detached: true }),
    reuseLine(635, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(647, 'reuse.done', { searchId: 's1', status: 'complete' }),
    reuseLine(648, 'tool.done', { name: 'reuse-search', exit: 0, treeSha: 'x', callId: 'c1' }),
    reuseLine(700, 'run.end', { verdict: 'WARN' })]))
  const checked = check(dir)
  assert.match(checked.stdout, /가장 긴 무기록 구간 558s/)
  assert.match(checked.stdout, /558s .*`reuse\.planned` → `tool\.start` — 기존 구현 검색 계획 작성\(등록 → 시작\)이 그 사이 돌고 있었다/)
  assert.doesNotMatch(checked.stdout, /`reuse\.planned` → `tool\.start` — 돌고 있던 것이 기록에 없다/)
  const table = summary(dir)
  assert.match(table.stdout, /그동안 기존 구현 검색 계획 작성\(등록 → 시작\)이 돌고 있었다/)
  assert.doesNotMatch(table.stdout, /무엇이 그 시간을 썼는지는 이 표로 알 수 없다/)
})

test('검색 등록 뒤 실행을 닫았다가 이어 간 사이는 계획 작성으로 세지 않는다', t => {
  // PR #115 리뷰: 등록 뒤 run.end로 닫고 한 시간 뒤 run.resume으로 이어 간 기록에서 --check와 --summary가 둘 다
  // 닫혀 있던 3600초를 계획 작성으로 적었다. 계획 구간에서 닫힘 → 이어 감 사이를 뺀다.
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart(), reuseLine(76, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }),
    reuseLine(80, 'run.end', { verdict: 'partial' }),
    reuseLine(3680, 'run.resume', { reason: 'test' }),
    reuseLine(3760, 'tool.start', { name: 'reuse-search', callId: 'c1', detached: true }),
    reuseLine(3761, 'reuse.start', { searchId: 's1', plan: 'p' }),
    reuseLine(3770, 'reuse.done', { searchId: 's1', status: 'complete' }),
    reuseLine(3771, 'tool.done', { name: 'reuse-search', exit: 0, treeSha: 'x', callId: 'c1' }),
    reuseLine(3800, 'run.end', { verdict: 'WARN' })]))
  const checked = check(dir)
  assert.match(checked.stdout, /가장 긴 무기록 구간 3600s .*`run\.end` → `run\.resume` — 돌고 있던 것이 기록에 없다/)
  assert.doesNotMatch(checked.stdout, /`run\.end` → `run\.resume` — 기존 구현 검색 계획 작성/)
  assert.doesNotMatch(summary(dir).stdout, /`run\.end`와 `run\.resume` \*\*사이\*\*의 3600s다 — 그동안 기존 구현 검색 계획 작성/)
})

test('시작하지 않은 검색 등록은 계획 작성으로 세지 않는다', t => {
  // 등록만 남고 시작이 없으면 계획을 끝까지 썼는지, 버렸는지 기록이 말하지 않는다 — 구간을 지어내지 않는다.
  const dir = freshDir(t)
  plant(dir, numbered([reuseStart(), reuseLine(76, 'reuse.planned', { searchId: 's1', scopeSha256: 'h', plan: 'p' }),
    reuseLine(634, 'script.start', { script: 'prepare-verification' }),
    reuseLine(700, 'run.end', { verdict: 'WARN' })]))
  const checked = check(dir)
  assert.doesNotMatch(checked.stdout, /계획 작성/)
  assert.match(checked.stdout, /돌고 있던 것이 기록에 없다/)
})

test('fast 실행의 기록 — 리뷰어 한 번의 시작·끝으로 소요가 나오고, 번호 모듈 후보가 0개라 검사가 팬아웃을 요구하지 않는다', t => {
  // fast는 작업 대장 없이 리뷰어 하나를 띄운다. 띄우기 직전에 module.start, 결과를 받은 직후에 module.done을 남기면
  // 그 사이가 리뷰어가 쓴 시간이다. preflight가 남기는 후보 수는 0이다(번호 모듈을 띄우지 않는다).
  const dir = freshDir(t)
  log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 3, candidates: 0, workflow: 'fast' })
  log(dir, 'scope.done', { files: 3, excluded: 0, outside: 0 })
  log(dir, 'module.start', { module: 'fast', attempt: 1 })
  log(dir, 'module.done', { module: 'fast', attempt: 1, status: 'ok', findings: 2 })
  // 수집 수치는 스크립트가 센다 — fast의 주 리뷰 패스는 번호 모듈이 아니라 `fast` 하나다
  const ended = log(dir, 'dispatch.end', {})
  assert.equal(ended.status, 0, ended.stderr)
  const counted = linesOf(dir).at(-1)
  assert.deepEqual([counted.terminalOk, counted.terminalFailed, counted.attemptsTotal, counted.attemptsFailed], [1, 0, 1, 0])
  log(dir, 'render.start', { findings: 2 })
  const before = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--check', '--before-end'], { encoding: 'utf8' })
  assert.equal(before.status, 0, before.stdout + before.stderr)
  const table = summary(dir)
  assert.equal(table.status, 0, table.stderr)
  assert.match(table.stdout, /\*\*디스패치\*\* 모듈 1개 · 시도 1개\(완료 1 · 미완료 0\)/)
  log(dir, 'render.wrote', { path: join(dir, `${RUN}.md`), lines: 40 })
  log(dir, 'run.end', { verdict: 'high-impact-2' })
  const checked = check(dir)
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
})

// 지침 파일이 비교를 막았다는 이유는 그 파일 경로와 함께만 받는다. 2026-12-21 sidiz 실행은 사용자 홈의 전역 지침을
// `no-comparison-tree`의 사유 문장에 "저장소 지침"으로 적었다 — 경로가 기록에 있으면 조립이 그대로 옮긴다.
test('tool.uncompared의 instructions는 있는 지침 파일의 경로(source)가 있어야 남긴다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1 })
  const base = { name: 'test', callId: 'c1', reasonCode: 'instructions', reason: '지침이 새 worktree를 만들지 말라고 한다' }
  let out = log(dir, 'tool.uncompared', base)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /source\(비교를 막은 지침 파일의 경로\)가 필요하다/)
  out = log(dir, 'tool.uncompared', { ...base, source: join(dir, 'CLAUDE.md') })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /source .*가 없다/)
  writeFileSync(join(dir, 'CLAUDE.md'), '# 지침\n', 'utf8')
  out = log(dir, 'tool.uncompared', { ...base, source: join(dir, 'CLAUDE.md') })
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stderr, /닫힌 목록에 없다/)
  assert.equal(linesOf(dir).at(-1).source, join(dir, 'CLAUDE.md'))
})

// 판정은 조립이 고른다. render.wrote에 남은 판정과 다른 run.end는 받지 않는다 — 리포트와 기록의 판정이 갈린다.
test('run.end의 verdict는 render.wrote에 남은 조립의 판정과 같아야 남긴다', t => {
  const dir = freshDir(t)
  log(dir, 'run.start', { host: 'test', rules: 'r', version: 'v', branch: 'b', changedFiles: 1 })
  log(dir, 'render.start', {})
  log(dir, 'render.wrote', { path: join(dir, 'r.md'), lines: 10, verdict: 'blocking' })
  let out = log(dir, 'run.end', { verdict: 'no-high-impact' })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /리포트를 조립한 판정\(render\.wrote의 "blocking"\)과 다르다/)
  assert.notEqual(linesOf(dir).at(-1).phase, 'run.end')
  out = log(dir, 'run.end', { verdict: 'blocking' })
  assert.equal(out.status, 0, out.stderr)
})

// 2026-12-22 storage-mesh-sort 실행: 스냅숏은 「검토 도중 대상이 바뀌었다」만 알았다. 언제 바뀌었는지 — 지적이 시작 때 코드에서
// 나왔는지 — 를 말하려면 단계가 끝날 때의 대상이 기록에 있어야 한다. 모듈 리뷰 · 검증 · 종합의 끝에서 스크립트가 잰다.
// PR #127 리뷰 3 · 5: 같은 저장소의 다른 worktree(비교할 트리)는 root commit이 같아, 거기서 부른 단계 끝이 그쪽 HEAD를 남겼다.
// 리뷰를 시작한 저장소 폴더(`run.start`의 `repoPath`)를 잰다. 시작 때와 다르면 그때 바뀐 파일도 남긴다 — 끝에 되돌아와도
// 스냅숏이 그 파일을 알게 한다.
test('모듈 리뷰 · 검증 · 종합의 끝은 리뷰를 시작한 저장소 폴더의 대상(head · worktree · 바뀐 파일)을 스크립트가 재서 남기고, 넘긴 값은 버린다', t => {
  const dir = freshDir(t)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' })
  git('init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'init')
  const head = git('rev-parse', 'HEAD').stdout.trim()
  const reports = join(repo, 'review-reports')
  const at = (phase, data, cwd = repo) => spawnSync(process.execPath, [SCRIPT, '--dir', reports, '--run', RUN, '--phase', phase, ...(data ? ['--data', JSON.stringify(data)] : [])], { cwd, encoding: 'utf8' })
  assert.equal(at('run.start', { runId: 'r1', head, worktree: 'clean', repoRoot: head, repoPath: repo }).status, 0)
  // 이 실행의 기록 폴더(review-reports/.timing)는 대상이 아니다 — clean으로 잰다
  assert.equal(at('synthesis.end', { clusters: 1, target: { head: 'x', worktree: 'clean' } }).status, 0)
  git('commit', '-q', '--allow-empty', '-m', 'during')
  const after = git('rev-parse', 'HEAD').stdout.trim()
  writeFileSync(join(repo, 'a.txt'), 'changed\n')
  assert.equal(at('crossverify.end', { upheld: 1, rejected: 0 }).status, 0)
  // 같은 저장소의 다른 worktree(시작한 커밋을 꺼낸 비교할 트리)에서 불러도 리뷰를 시작한 폴더를 잰다
  const compare = join(dir, 'compare')
  git('worktree', 'add', '-q', '--detach', compare, head)
  const elsewhere = at('dispatch.end', { terminalOk: 0, terminalFailed: 0, attemptsTotal: 0, attemptsFailed: 0 }, compare)
  assert.equal(elsewhere.status, 0, elsewhere.stderr)
  const lines = readFileSync(join(reports, '.timing', `${RUN}.jsonl`), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const byPhase = phase => lines.find(line => line.phase === phase)
  assert.deepEqual(byPhase('synthesis.end').target, { head, worktree: 'clean' })
  assert.equal(byPhase('crossverify.end').target.head, after)
  assert.match(byPhase('crossverify.end').target.worktree, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual([byPhase('crossverify.end').target.files, byPhase('crossverify.end').target.fileCount], [['a.txt'], 1])
  assert.equal(byPhase('dispatch.end').target.head, after, '비교할 트리의 HEAD가 아니라 리뷰를 시작한 폴더의 HEAD다')
  // 저장소 폴더를 남기지 않은 예전 기록은 재지 않는다 — 부른 폴더가 리뷰 대상인지 가를 수 없다
  const old = join(repo, 'old-reports')
  const atOld = (phase, data) => spawnSync(process.execPath, [SCRIPT, '--dir', old, '--run', RUN, '--phase', phase, '--data', JSON.stringify(data)], { cwd: repo, encoding: 'utf8' })
  assert.equal(atOld('run.start', { runId: 'r2', head, worktree: 'clean', repoRoot: head }).status, 0)
  assert.equal(atOld('synthesis.end', { clusters: 0 }).status, 0)
  const oldLines = readFileSync(join(old, '.timing', `${RUN}.jsonl`), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(oldLines.find(line => line.phase === 'synthesis.end').target, undefined)
  const check = spawnSync(process.execPath, [SCRIPT, '--dir', reports, '--run', RUN, '--check'], { cwd: repo, encoding: 'utf8' })
  assert.doesNotMatch(check.stdout + check.stderr, /target는 C-9의 닫힌 목록에 없다/)
})

// 2026-12-22 storage-mesh-sort 실행: 디스패치 줄은 「모듈 19개 · 시도 19개(완료 19)」인데 같은 표의 `dispatch.end`는 terminalOk 18이었다.
// `dispatch.end`는 번호 모듈만 센다(`props` 패스 제외) — 두 수가 왜 다른지를 디스패치 줄에 적는다.
test('--summary의 디스패치 줄은 번호 모듈과 그 밖의 패스를 갈라 적는다 — dispatch.end는 번호 모듈만 센다', t => {
  const dir = freshDir(t)
  const at = second => new Date(Date.UTC(2026, 11, 22, 0, 0, second)).toISOString()
  plant(dir, [
    { at: at(0), seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.31.9', branch: 'b', changedFiles: 3 },
    ...['01-fsd', '02-type', 'props'].flatMap((module, index) => [
      { at: at(1), seq: 2 + index * 2, phase: 'module.start', module, attempt: 1 },
      { at: at(10 + index * 7), seq: 3 + index * 2, phase: 'module.done', module, attempt: 1, status: 'ok', failureClass: 'none' },
    ]),
    { at: at(40), seq: 8, phase: 'dispatch.end', terminalOk: 2, terminalFailed: 0, attemptsTotal: 2, attemptsFailed: 0 },
    { at: at(41), seq: 9, phase: 'run.end', verdict: 'WARN' },
  ])
  const out = summary(dir)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /\*\*디스패치\*\* 모듈 3개\(번호 모듈 2 · `props` — `dispatch\.end`는 번호 모듈만 센다\) · 시도 3개\(완료 3 · 미완료 0\)/)
  // 번호 모듈만 돈 실행은 그대로 적는다
  const plain = freshDir(t)
  plant(plain, [
    { at: at(0), seq: 1, phase: 'run.start', host: 'opencode', rules: 'r', version: '2.31.9', branch: 'b', changedFiles: 3 },
    { at: at(1), seq: 2, phase: 'module.start', module: '01-fsd', attempt: 1 },
    { at: at(9), seq: 3, phase: 'module.done', module: '01-fsd', attempt: 1, status: 'ok', failureClass: 'none' },
    { at: at(10), seq: 4, phase: 'run.end', verdict: 'WARN' },
  ])
  assert.match(summary(plain).stdout, /\*\*디스패치\*\* 모듈 1개 · 시도 1개/)
})
