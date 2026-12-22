import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { plannedModules } from '../scripts/lib/review-snapshot.mjs'
import { currentTarget } from '../scripts/lib/run-identity.mjs'

// 작업 대장 CLI(`review-tasks.mjs`)를 프로세스 단위로 본다(#88 PR 3).
//
// 각 호출이 새 프로세스다 — 오케스트레이터가 압축 뒤에 다시 부르거나 세션이 다시 떠도 대장은 기록만
// 다시 읽는다. 시간이 걸리는 전이(죽은 시도, 시간 상한)는 기다리지 않고 **기록의 시각을 과거로** 심어서
// 만든다. 대장은 시각을 기록에서 읽고 지금은 시계에서 읽으므로 같은 전이가 일어난다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'review-tasks.mjs')
const TIMELINE = join(ROOT, 'scripts', 'review-timeline.mjs')
const TALLY = join(ROOT, 'scripts', 'tally-verdicts.mjs')
const RULES = join(ROOT, 'review-rules')
const RUN = 'code-review-full-feat-x-2026-10-07'
const CATALOG = JSON.parse(readFileSync(join(RULES, 'catalog.json'), 'utf8'))
const ALL = plannedModules(CATALOG, 'full').map(module => module.name)

const ago = sec => new Date(Date.now() - sec * 1000).toISOString()

const fresh = t => {
  const dir = mkdtempSync(join(tmpdir(), 'review-tasks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '.timing'), { recursive: true })
  return dir
}

const sidecar = dir => join(dir, '.timing', `${RUN}.jsonl`)
const plant = (dir, events) => {
  writeFileSync(sidecar(dir), `${events.map((event, at) => JSON.stringify({ at: ago(0), seq: at + 1, ...event })).join('\n')}\n`, 'utf8')
}
const eventsOf = dir => readFileSync(sidecar(dir), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))

const startEvent = (limits = {}, at = ago(0)) => ({
  at, phase: 'run.start', host: 'claude-code', rules: RULES, version: 'test', branch: 'b', changedFiles: 1,
  candidates: 21, workflow: 'full', runId: 'run-cli', correctness: 'off', staleAfterSec: 1200, ...limits,
})
/** `keep`만 적용 대상으로 남기고 나머지를 SKIPPED로 적은 계획 줄. */
const planned = (keep, at = ago(0)) => ({
  at, phase: 'modules.planned', candidates: 21, applied: keep.filter(name => /^\d\d-/.test(name)).length,
  skipped: ALL.filter(name => !keep.includes(name) && name !== 'correctness').map(module => ({ module, reasonCode: 'test', reason: '테스트' })),
})

/** 대장을 부를 폴더 — 오케스트레이터는 리뷰 대상 저장소 안에서 부른다. 프롬프트 테스트는 임시 저장소를 여기 건다. */
const CWD = new Map()
const tasks = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args, '--dir', dir, '--run', RUN], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...(CWD.has(dir) ? { cwd: CWD.get(dir) } : {}) })
const json = out => {
  assert.ok(out.stdout, out.stderr)
  return JSON.parse(out.stdout)
}
const next = (dir, stage = 'module', extra = []) => tasks(dir, 'next', '--stage', stage, '--rules', RULES, ...extra)
const lineCountOf = text => text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
// 응답을 내는 가짜 호스트도 작업 ID를 먼저 연결한다. 미연결 거부 테스트는 tasks를 직접 호출한다.
const receive = (dir, task, attempt, ...extra) => {
  assert.equal(tasks(dir, 'bind', '--task', task, '--attempt', String(attempt), '--host-task', `host-${task}-${attempt}`).status, 0)
  return tasks(dir, 'done', '--task', task, '--attempt', String(attempt), '--status', 'ok', ...extra)
}

const gitRepo = t => {
  const repo = mkdtempSync(join(tmpdir(), 'review-tasks-repo-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf8')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  return repo
}

const RESULT = JSON.stringify({ schemaVersion: 1, findings: [], openQuestions: [] })

test('호스트 작업을 연결하지 않은 빈 결과로 모듈을 완료할 수 없다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent({ resultBinding: 'required' }), planned(['01-fsd'])])
  const [claim] = json(next(dir)).dispatch
  writeFileSync(claim.resultPath, RESULT, 'utf8')
  const unbound = tasks(dir, 'done', '--task', claim.task, '--attempt', '1', '--status', 'ok')
  assert.equal(unbound.status, 3)
  assert.equal(json(unbound).outcome, 'unbound')
  assert.equal(eventsOf(dir).some(event => event.phase === 'module.done'), false)
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.01-fsd.json`)), false)
  assert.equal(json(next(dir)).complete, false)
  assert.equal(receive(dir, claim.task, 1).status, 0)
  assert.equal(json(next(dir)).complete, true)
})

test('next는 띄울 시도를 띄우기 전에 기록하고, 다른 프로세스가 다시 물어도 같은 시도를 내주지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type', 'exception'])])
  const first = json(next(dir))
  assert.deepEqual(first.dispatch.map(one => one.label), ['01-fsd#1', '02-type#1', 'exception#1'])
  assert.match(first.dispatch[0].resultPath, /\.attempts[\\/]01-fsd\.a1\.json$/)
  assert.equal(first.dispatch[0].claim, 'run-cli/module/01-fsd#1')
  const again = json(next(dir))
  assert.deepEqual(again.dispatch, [])
  assert.equal(again.running.length, 3)
  const phases = eventsOf(dir).map(event => event.phase)
  assert.equal(phases.filter(phase => phase === 'module.start').length, 3)
  assert.equal(phases.filter(phase => phase === 'dispatch.start').length, 1)
})

test('next 두 개가 동시에 돌아도 잠금 때문에 같은 시도가 두 번 나가지 않는다', async t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type', '04-state', '05-effect', 'props', 'exception'])])
  const runOne = () => new Promise(done => {
    const child = spawn(process.execPath, [SCRIPT, 'next', '--stage', 'module', '--rules', RULES, '--dir', dir, '--run', RUN], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('close', code => done({ code, stdout }))
  })
  const [left, right] = await Promise.all([runOne(), runOne()])
  assert.equal(left.code, 0)
  assert.equal(right.code, 0)
  const claimed = [...JSON.parse(left.stdout).dispatch, ...JSON.parse(right.stdout).dispatch].map(one => one.label)
  assert.equal(claimed.length, 4)
  assert.equal(new Set(claimed).size, 4)
  assert.equal(eventsOf(dir).filter(event => event.phase === 'module.start').length, 4)
})

test('done은 돌고 있는 시도의 결과만 정해진 자리에 쓰고, 같은 알림을 다시 받으면 기록하지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd'])])
  const [claim] = json(next(dir)).dispatch
  assert.equal(tasks(dir, 'bind', '--task', '01-fsd', '--attempt', '1', '--host-task', 'bg_1').status, 0)
  writeFileSync(claim.resultPath, RESULT, 'utf8')
  const accepted = tasks(dir, 'done', '--host-task', 'bg_1', '--status', 'ok')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(json(accepted).outcome, 'accepted')
  const canonical = join(dir, '.timing', `${RUN}.01-fsd.json`)
  assert.equal(readFileSync(canonical, 'utf8'), RESULT)
  const settled = eventsOf(dir).filter(event => event.phase === 'module.done')
  assert.equal(settled.length, 1)
  assert.equal(settled[0].resultSha256, createHash('sha256').update(RESULT).digest('hex'))
  assert.equal(settled[0].taskId, 'bg_1')
  assert.equal(settled[0].findings, 0)

  const duplicate = tasks(dir, 'done', '--host-task', 'bg_1', '--status', 'ok')
  assert.equal(duplicate.status, 0)
  assert.equal(json(duplicate).outcome, 'duplicate')
  assert.equal(eventsOf(dir).filter(event => event.phase === 'module.done').length, 1)
  // 단계가 끝났으므로 다음 next가 디스패치의 끝을 남긴다. 수치는 기록에서 센다.
  assert.equal(json(next(dir)).complete, true)
  const end = eventsOf(dir).find(event => event.phase === 'dispatch.end')
  assert.deepEqual([end.terminalOk, end.terminalFailed, end.attemptsTotal], [1, 0, 1])
})

test('JSON이 아닌 결과는 쓰지 않고 실패로 기록하며, next가 교정 시도를 내준다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd'])])
  const [claim] = json(next(dir)).dispatch
  writeFileSync(claim.resultPath, '결과입니다:\n```json\n{}\n```', 'utf8')
  const rejected = receive(dir, '01-fsd', 1)
  assert.equal(rejected.status, 1)
  assert.equal(json(rejected).outcome, 'rejected')
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.01-fsd.json`)), false)
  const retry = json(next(dir)).dispatch
  assert.deepEqual(retry.map(one => one.label), ['01-fsd#2'])
  assert.equal(retry[0].correction, true)
})

test('끝 알림 없이 오래된 시도는 next가 끝내고 새 시도를 띄우며, 앞 시도의 늦은 결과는 받지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [
    startEvent({ staleAfterSec: 600 }, ago(1900)),
    planned(['01-fsd'], ago(1890)),
    { at: ago(1800), phase: 'module.start', module: '01-fsd', attempt: 1, claim: 'run-cli/module/01-fsd#1' },
    { at: ago(1800), phase: 'task.bind', stage: 'module', task: '01-fsd', attempt: 1, taskId: 'bg_old' },
  ])
  const decision = json(next(dir))
  assert.deepEqual(decision.expired.map(one => `${one.task}#${one.attempt}`), ['01-fsd#1'])
  assert.deepEqual(decision.dispatch.map(one => one.label), ['01-fsd#2'])
  const expiredLine = eventsOf(dir).find(event => event.phase === 'module.done')
  assert.equal(expiredLine.failureClass, 'inactivity-timeout')
  assert.equal(expiredLine.taskId, 'bg_old')

  // 죽은 줄 알았던 시도 1의 응답이 이제 왔다. 시도 2의 자리를 덮지 않는다.
  const stale = join(dir, 'late.json')
  writeFileSync(stale, RESULT, 'utf8')
  const late = tasks(dir, 'done', '--host-task', 'bg_old', '--status', 'ok', '--result', stale)
  assert.equal(late.status, 3)
  assert.equal(json(late).outcome, 'late')
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.01-fsd.json`)), false)
})

test('시간 상한이 지나면 돌던 시도를 취소하고 멈추며, 남은 모듈은 띄우지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [
    startEvent({ maxDurationSec: 1800 }, ago(1900)),
    planned(['01-fsd', '02-type'], ago(1890)),
    { at: ago(1000), phase: 'module.start', module: '01-fsd', attempt: 1 },
  ])
  const decision = json(next(dir))
  assert.deepEqual(decision.dispatch, [])
  assert.deepEqual(decision.cancelled.map(one => one.task), ['01-fsd'])
  assert.equal(decision.halted, 'max-duration')
  assert.equal(decision.complete, true)
  assert.match(decision.advice.join(' '), /멈춘다/)
  const halt = eventsOf(dir).find(event => event.phase === 'dispatch.halt')
  assert.deepEqual(halt.queuedTasks, ['02-type'])
  const status = tasks(dir, 'status', '--rules', RULES)
  assert.match(status.stdout, /멈춤 {6}max-duration/)
  assert.match(status.stdout, /멈춰서 띄우지 못함: 02-type/)
})

test('호출 한도를 다 쓰면 멈추고, resume으로 새 구간을 열어야 다시 띄운다', t => {
  const dir = fresh(t)
  const repo = gitRepo(t)
  const target = currentTarget(repo)
  plant(dir, [startEvent({ maxTasks: 1, head: target.head, worktree: target.worktree }), planned(['01-fsd', '02-type'])])
  const first = json(next(dir))
  assert.deepEqual(first.dispatch.map(one => one.label), ['01-fsd#1'])
  assert.equal(first.halted, 'max-tasks')
  writeFileSync(first.dispatch[0].resultPath, RESULT, 'utf8')
  // 멈춘 뒤에도 이미 띄운 시도의 결과는 받는다.
  assert.equal(receive(dir, '01-fsd', 1).status, 0)
  assert.deepEqual(json(next(dir)).dispatch, [])

  const resumed = tasks(dir, 'resume', '--repo', repo, '--max-tasks', '3', '--rules', RULES)
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.match(resumed.stdout, /새 한도 구간을 열었다 — 앞 구간은 max-tasks로 멈췄다/)
  assert.deepEqual(json(next(dir)).dispatch.map(one => one.label), ['02-type#1'])
  const resume = eventsOf(dir).find(event => event.phase === 'run.resume')
  assert.equal(resume.maxTasks, 3)
  assert.equal(resume.head, target.head)
})

test('resume은 대상이 바뀌었으면 이어 가지 않고 새 실행으로 시작하라고 한다', t => {
  const dir = fresh(t)
  const repo = gitRepo(t)
  const target = currentTarget(repo)
  plant(dir, [startEvent({ head: target.head, worktree: target.worktree }), planned(['01-fsd'])])
  writeFileSync(join(repo, 'a.txt'), 'changed\n', 'utf8')
  const out = tasks(dir, 'resume', '--repo', repo, '--rules', RULES)
  assert.equal(out.status, 3)
  assert.match(out.stdout, /대상이 바뀌었다/)
  assert.match(out.stdout, /--continues run-cli/)
  assert.equal(eventsOf(dir).some(event => event.phase === 'run.resume'), false)
})

test('resume은 멈추지 않은 실행에 한도를 주지 않으면 새 구간을 열지 않는다', t => {
  const dir = fresh(t)
  const repo = gitRepo(t)
  const target = currentTarget(repo)
  plant(dir, [startEvent({ maxTasks: 5, head: target.head, worktree: target.worktree }), planned(['01-fsd'])])
  const out = tasks(dir, 'resume', '--repo', repo, '--rules', RULES)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /같은 구간을 이어 간다/)
  assert.equal(eventsOf(dir).some(event => event.phase === 'run.resume'), false)
})

test('cancel --all은 돌던 시도를 사용자 취소로 끝내고 디스패치를 멈춘다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type', '04-state', '05-effect', 'props'])])
  next(dir)
  const out = tasks(dir, 'cancel', '--all', '--reason', 'user')
  assert.equal(out.status, 0, out.stderr)
  assert.equal(json(out).cancelled.length, 4)
  const decision = json(next(dir))
  assert.deepEqual(decision.dispatch, [])
  assert.equal(decision.halted, 'user')
  assert.ok(eventsOf(dir).filter(event => event.phase === 'module.done').every(event => event.cancelReason === 'user'))
})

test('이 실행에 묶이지 않은 호스트 작업과 띄운 적 없는 작업의 결과는 받지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd'])])
  next(dir)
  const stray = join(dir, 'stray.json')
  writeFileSync(stray, RESULT, 'utf8')
  const other = tasks(dir, 'done', '--host-task', 'bg_other_run', '--status', 'ok', '--result', stray)
  assert.equal(other.status, 3)
  assert.equal(json(other).outcome, 'unknown')
  assert.equal(tasks(dir, 'done', '--task', '02-type', '--attempt', '1', '--status', 'ok', '--result', stray).status, 3)
})

test('modules.planned 없이는 무엇을 띄울지 정하지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent()])
  const out = next(dir)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /modules\.planned가 없다/)
})

test('대장이 남긴 기록은 --check가 표 밖이라고 짚지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent({ maxTasks: 3 }), planned(['01-fsd', '02-type'])])
  const claims = json(next(dir)).dispatch
  tasks(dir, 'bind', '--task', '01-fsd', '--attempt', '1', '--host-task', 'bg_1')
  writeFileSync(claims[0].resultPath, RESULT, 'utf8')
  tasks(dir, 'done', '--host-task', 'bg_1', '--status', 'ok')
  tasks(dir, 'done', '--task', '02-type', '--attempt', '1', '--status', 'failed', '--failure-class', 'queue-expiry')
  next(dir)
  const check = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', RUN, '--check'], { encoding: 'utf8' })
  assert.doesNotMatch(check.stdout, /표에 없는|닫힌 목록 밖|필수 필드|한도를 넘겨|멈춘 뒤에/)
})

// ── 검증 단계 ─────────────────────────────────────────────────────────

const verdict = (candidateId, disposition) => ({
  candidateId, disposition, evidence: '확인했습니다',
  location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'q' },
  ...(disposition === 'needs-context' ? { reason: '파일 밖을 봐야 합니다' } : {}),
})

const verifySetup = t => {
  const dir = fresh(t)
  const verify = join(dir, '.timing', `${RUN}.verify`)
  mkdirSync(verify, { recursive: true })
  const task = (taskId, route, candidateIds) => {
    writeFileSync(join(verify, `${taskId}.md`), `# ${taskId} 지시\n`, 'utf8')
    return { taskId, route, candidateIds, prompt: join(verify, `${taskId}.md`), verdict: join(verify, `${taskId}.verdict.json`) }
  }
  const routed = {
    candidates: [
      { candidateId: '04-3#1', route: 'bundle' },
      { candidateId: '02-1#1', route: 'isolated' },
    ],
    verifierTasks: [task('bundle-1', 'bundle', ['04-3#1']), task('isolated-02-1-1', 'isolated', ['02-1#1'])],
    promotions: { '04-3#1': (({ taskId, prompt, verdict: path }) => ({ taskId, prompt, verdict: path }))(task('isolated-04-3-1', 'promotion', ['04-3#1'])) },
  }
  writeFileSync(join(dir, '.timing', `${RUN}.routed.json`), JSON.stringify(routed), 'utf8')
  plant(dir, [startEvent(), planned(['01-fsd']), { phase: 'crossverify.start', targets: 2 }])
  return { dir, routed }
}

test('검증자도 호스트 작업을 연결하지 않으면 판정을 성공으로 받지 않는다', t => {
  const { dir, routed } = verifySetup(t)
  const [claim] = json(next(dir, 'verify')).dispatch
  writeFileSync(claim.resultPath, JSON.stringify({ schemaVersion: 1, verdicts: [verdict('04-3#1', 'upheld')] }), 'utf8')
  const out = tasks(dir, 'done', '--task', claim.task, '--attempt', '1', '--status', 'ok')
  assert.equal(out.status, 3)
  assert.equal(json(out).outcome, 'unbound')
  assert.equal(existsSync(routed.verifierTasks[0].verdict), false)
})

test('검증 단계: 계약에 맞는 판정만 판정 자리에 쓰고, bundle의 needs-context는 승격 작업을 낸다', t => {
  const { dir, routed } = verifySetup(t)
  const first = json(next(dir, 'verify'))
  assert.deepEqual(first.dispatch.map(one => one.label), ['bundle-1#1', 'isolated-02-1-1#1'])
  assert.equal(first.dispatch[0].prompt, routed.verifierTasks[0].prompt)
  writeFileSync(first.dispatch[0].resultPath, JSON.stringify({ schemaVersion: 1, verdicts: [verdict('04-3#1', 'needs-context')] }), 'utf8')
  const accepted = receive(dir, 'bundle-1', 1, '--rules', RULES)
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.ok(existsSync(routed.verifierTasks[0].verdict))
  const promoted = json(next(dir, 'verify'))
  assert.deepEqual(promoted.dispatch.map(one => `${one.label}:${one.kind}`), ['isolated-04-3-1#1:promotion'])
})

test('검증 단계: 교정까지 계약을 어긴 작업은 끝나고, --validate는 그 작업 때문에 집계를 막지 않는다', t => {
  // PR #87 리뷰의 P1이다: 교정 뒤에도 어긴 판정이 계속 교정 차례로 남아 ready가 오지 않았다.
  const { dir, routed } = verifySetup(t)
  const first = json(next(dir, 'verify'))
  const broken = JSON.stringify({ schemaVersion: 1, verdicts: [{ candidateId: '02-1#1', disposition: 'confirmed' }] })
  writeFileSync(first.dispatch[1].resultPath, broken, 'utf8')
  const rejected = receive(dir, 'isolated-02-1-1', 1, '--rules', RULES)
  assert.equal(rejected.status, 1)
  const retryPrompt = json(rejected).retryPrompt
  assert.ok(existsSync(retryPrompt))
  assert.equal(existsSync(routed.verifierTasks[1].verdict), false)

  writeFileSync(first.dispatch[0].resultPath, JSON.stringify({ schemaVersion: 1, verdicts: [verdict('04-3#1', 'upheld')] }), 'utf8')
  receive(dir, 'bundle-1', 1, '--rules', RULES)
  const correction = json(next(dir, 'verify')).dispatch
  assert.deepEqual(correction.map(one => one.label), ['isolated-02-1-1#2'])
  assert.equal(correction[0].prompt, retryPrompt)
  assert.equal(correction[0].correction, true)
  writeFileSync(correction[0].resultPath, broken, 'utf8')
  const again = receive(dir, 'isolated-02-1-1', 2, '--rules', RULES)
  assert.equal(again.status, 1)
  assert.match(json(again).note, /시도를 다 썼다/)
  assert.equal(json(next(dir, 'verify')).complete, true)

  const validate = spawnSync(process.execPath, [TALLY, '--dir', dir, '--run', RUN, '--validate', '--targets', join(dir, '.timing', `${RUN}.routed.json`), '--rules', RULES], { encoding: 'utf8' })
  const report = JSON.parse(validate.stdout)
  assert.equal(report.ready, true, validate.stdout)
  assert.deepEqual(report.exhausted.map(one => one.taskId), ['isolated-02-1-1'])
})

test('검증 단계: --validate는 돌고 있는 검증 작업을 남은 작업(pending)으로 다시 내지 않는다', t => {
  const { dir } = verifySetup(t)
  next(dir, 'verify')
  const validate = spawnSync(process.execPath, [TALLY, '--dir', dir, '--run', RUN, '--validate', '--targets', join(dir, '.timing', `${RUN}.routed.json`), '--rules', RULES], { encoding: 'utf8' })
  const report = JSON.parse(validate.stdout)
  assert.deepEqual(report.pending, [])
  assert.deepEqual(report.running.map(one => one.taskId), ['bundle-1', 'isolated-02-1-1'])
  assert.equal(report.ready, false)
})

test('resume은 대상 기록이 없는 실행을 그대로라고 보지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd'])])
  const out = tasks(dir, 'resume', '--repo', gitRepo(t), '--rules', RULES)
  assert.equal(out.status, 3)
  assert.match(out.stderr, /대상이 그대로인지 확인할 수 없어/)
})

test('resume은 멈춘 기록이 없어도 한도를 다 쓴 구간이면 새 구간을 연다', t => {
  const dir = fresh(t)
  const repo = gitRepo(t)
  const target = currentTarget(repo)
  plant(dir, [startEvent({ maxDurationSec: 60, head: target.head, worktree: target.worktree }, ago(120)), planned(['01-fsd'], ago(119))])
  const out = tasks(dir, 'resume', '--repo', repo, '--rules', RULES)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /새 한도 구간을 열었다 — 앞 구간의 한도를 다 썼다/)
  assert.deepEqual(json(next(dir)).dispatch.map(one => one.label), ['01-fsd#1'])
})

test('--correctness on인 실행은 계획이 정확성 패스를 SKIPPED로 적어도 그 패스를 띄운다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent({ correctness: 'on' }), { ...planned(['01-fsd']), skipped: [...planned(['01-fsd']).skipped, { module: 'correctness', reason: '범위 없음' }] }])
  const labels = json(next(dir)).dispatch.map(one => one.label)
  assert.ok(labels.includes('correctness#1'), labels.join(','))
})

// ── PR #93 리뷰 ────────────────────────────────────────────────────────

const append = (dir, event) => writeFileSync(sidecar(dir), `${readFileSync(sidecar(dir), 'utf8')}${JSON.stringify({ at: ago(0), seq: eventsOf(dir).length + 1, ...event })}\n`, 'utf8')

test('검증을 다시 준비하면 새 라운드의 응답 자리와 claim이 앞 라운드와 다르고, 늦은 앞 응답이 새 결과가 되지 않는다', t => {
  const { dir, routed } = verifySetup(t)
  const roundA = json(next(dir, 'verify')).dispatch.find(one => one.task === 'bundle-1')
  assert.equal(tasks(dir, 'bind', '--task', 'bundle-1', '--attempt', '1', '--host-task', 'bg_A').status, 0)

  // prepare-verification --discard-verdicts가 남기는 새 라운드
  append(dir, { phase: 'crossverify.start', targets: 2, round: 'roundb' })
  const roundB = json(next(dir, 'verify')).dispatch.find(one => one.task === 'bundle-1')
  assert.equal(roundB.attempt, 1)
  assert.notEqual(roundB.resultPath, roundA.resultPath)
  assert.notEqual(roundB.claim, roundA.claim)
  assert.match(roundB.claim, /@roundb\//)
  assert.equal(tasks(dir, 'bind', '--task', 'bundle-1', '--attempt', '1', '--host-task', 'bg_B').status, 0)

  const answerB = JSON.stringify({ schemaVersion: 1, verdicts: [verdict('04-3#1', 'upheld')] })
  const answerA = JSON.stringify({ schemaVersion: 1, verdicts: [{ ...verdict('04-3#1', 'upheld'), evidence: '앞 라운드의 늦은 응답' }] })
  writeFileSync(roundB.resultPath, answerB, 'utf8')
  writeFileSync(roundA.resultPath, answerA, 'utf8')
  assert.equal(tasks(dir, 'done', '--host-task', 'bg_A', '--status', 'ok', '--rules', RULES).status, 3)
  const accepted = tasks(dir, 'done', '--host-task', 'bg_B', '--status', 'ok', '--rules', RULES)
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(readFileSync(routed.verifierTasks[0].verdict, 'utf8'), answerB)
  const settled = eventsOf(dir).filter(event => event.phase === 'verify.done')
  assert.equal(settled.at(-1).resultSha256, createHash('sha256').update(answerB).digest('hex'))
})

test('멈춘 실행은 부분 리포트와 run.end를 남긴 뒤에도 다른 프로세스에서 이어 갈 수 있다 — 띄우지 못한 모듈만 뜬다', t => {
  const dir = fresh(t)
  const repo = gitRepo(t)
  const target = currentTarget(repo)
  plant(dir, [startEvent({ maxTasks: 1, head: target.head, worktree: target.worktree }), planned(['01-fsd', '02-type'])])
  const first = json(next(dir))
  assert.equal(first.halted, 'max-tasks')
  writeFileSync(first.dispatch[0].resultPath, RESULT, 'utf8')
  assert.equal(receive(dir, '01-fsd', 1).status, 0)
  // 확보한 결과로 부분 리포트를 쓰고 실행을 닫는다(SKILL의 리포팅 절차)
  for (const event of [
    { phase: 'render.start', findings: 0 },
    { phase: 'render.wrote', path: join(dir, `${RUN}.md`), lines: 10 },
    { phase: 'run.end', verdict: 'INCONCLUSIVE' },
  ]) append(dir, event)
  assert.match(tasks(dir, 'status', '--rules', RULES).stdout, /이어 갈 수 있다/)
  assert.equal(next(dir).status, 2, 'run.end 뒤에는 resume 없이 띄우지 않는다')

  const resumed = tasks(dir, 'resume', '--repo', repo, '--max-tasks', '3', '--rules', RULES)
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.match(resumed.stdout, /새 한도 구간을 열었다/)
  assert.deepEqual(json(next(dir)).dispatch.map(one => one.label), ['02-type#1'])
  // 앞 구간의 기록은 그대로 남는다
  const phases = eventsOf(dir).map(event => event.phase)
  assert.ok(phases.indexOf('run.end') < phases.indexOf('run.resume'))
})

test('정상으로 끝난 실행은 run.end 뒤에 이어 가지 않는다', t => {
  const dir = fresh(t)
  const repo = gitRepo(t)
  const target = currentTarget(repo)
  plant(dir, [startEvent({ head: target.head, worktree: target.worktree }), planned(['01-fsd'])])
  const [claim] = json(next(dir)).dispatch
  writeFileSync(claim.resultPath, RESULT, 'utf8')
  receive(dir, '01-fsd', 1)
  append(dir, { phase: 'run.end', verdict: 'PASS' })
  const out = tasks(dir, 'resume', '--repo', repo, '--max-tasks', '5', '--rules', RULES)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /정상으로 끝난 실행이다/)
})

// ── 기존 구현 검색(C-6C) ─────────────────────────────────────────────────
test('검색을 예정한 실행에서 05는 검색이 풀릴 때까지 띄우지 않고, 풀리면 결과 파일과 함께 낸다', t => {
  const dir = fresh(t)
  const keep = ['01-fsd', '05-structure', '06-jsx']
  plant(dir, [startEvent({ reuseSearch: 'planned' }), planned(keep), { phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p' }])
  const first = json(next(dir, 'module', ['--inflight', '4']))
  assert.deepEqual(first.dispatch.map(one => one.task).sort(), ['01-fsd', '06-jsx'])
  assert.deepEqual(first.held.map(one => one.task), ['05-structure'])
  assert.match(first.held[0].reason, /기존 구현 검색/)
  assert.equal(first.complete, false)
  // 05를 처음 잡아 둔 때를 한 번만 남긴다 — 타임라인이 05가 기다린 시간을 이 줄부터 잰다
  const heldLines = () => eventsOf(dir).filter(event => event.phase === 'reuse.held')
  assert.deepEqual(heldLines().map(({ module, searchId, state }) => ({ module, searchId, state })), [{ module: '05-structure', searchId: 's1', state: 'planned' }])
  json(next(dir, 'module', ['--inflight', '4']))
  assert.equal(heldLines().length, 1)
  // 검색이 끝났다 — 결과 파일 자리를 05와 함께 낸다
  const events = eventsOf(dir).map(({ seq, ...event }) => event)
  plant(dir, [...events, { phase: 'reuse.start', searchId: 's1', plan: 'p' }, { phase: 'reuse.done', searchId: 's1', status: 'partial', out: '/x/ctx.json', reason: 'limits-or-errors' }])
  const second = json(next(dir, 'module', ['--inflight', '4']))
  const five = second.dispatch.find(one => one.task === '05-structure')
  assert.deepEqual([five.reuse.state, five.reuse.status, five.reuse.context, five.reuse.searchId], ['done', 'partial', '/x/ctx.json', 's1'])
})

// 2026-12-21 실행: 슬롯 4개를 01~04가 채웠고, 검색은 47초에 풀렸으며, 05는 01이 끝난 345초에 나갔다. 05는 검색을 기다린 적이
// 없는데, 2.31.8은 05가 슬롯 없이 줄 서 있던 첫 호출에서 `reuse.held`를 남겨 타임라인이 「05 대기 47s」를 적었다(PR #126 리뷰).
// 대장과 타임라인을 이어 돌려, 슬롯이 없어 못 나간 05는 잡아 둔 것으로 세지 않는지 본다.
test('슬롯이 모두 차 05가 차례를 받지 못한 동안 검색이 풀리면 05를 잡아 둔 기록을 남기지 않고, 타임라인은 「05 대기 없음」을 낸다', t => {
  const dir = fresh(t)
  const keep = ['01-fsd', '02-type', '03-react-rules', '04-state', '05-structure']
  plant(dir, [startEvent({ reuseSearch: 'planned' }), planned(keep), { phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p' }])
  const first = json(next(dir, 'module', ['--inflight', '4']))
  assert.deepEqual(first.dispatch.map(one => one.task), ['01-fsd', '02-type', '03-react-rules', '04-state'])
  assert.deepEqual(first.held.map(one => [one.task, one.ready]), [['05-structure', false]])
  const heldLines = () => eventsOf(dir).filter(event => event.phase === 'reuse.held')
  assert.equal(heldLines().length, 0)
  // 검색이 풀렸다 — 05는 아직 슬롯을 받지 못했다
  append(dir, { phase: 'reuse.start', searchId: 's1', plan: 'p' })
  append(dir, { phase: 'reuse.done', searchId: 's1', status: 'complete', out: '/x/ctx.json', targets: { complete: 1 } })
  for (const one of first.dispatch) writeFileSync(one.resultPath, RESULT, 'utf8')
  receive(dir, '01-fsd', 1)
  const second = json(next(dir, 'module', ['--inflight', '4']))
  assert.deepEqual(second.dispatch.map(one => one.task), ['05-structure'])
  assert.equal(heldLines().length, 0)
  const summary = spawnSync(process.execPath, [TIMELINE, '--dir', dir, '--run', RUN, '--summary'], { encoding: 'utf8' })
  assert.equal(summary.status, 0, summary.stderr)
  assert.match(summary.stdout, /05 대기 없음\(05 차례에 검색이 이미 풀렸다\)/)
})

test('05 차례에 슬롯이 남았는데 검색이 풀리지 않았으면 그때 한 번 잡아 둔 기록을 남긴다', t => {
  const dir = fresh(t)
  const keep = ['01-fsd', '02-type', '05-structure']
  plant(dir, [startEvent({ reuseSearch: 'planned' }), planned(keep), { phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p' }])
  // 슬롯 2개를 01·02가 채운다 — 05는 차례를 받지 못했다
  const first = json(next(dir, 'module', ['--inflight', '2']))
  assert.deepEqual(first.held.map(one => [one.task, one.ready]), [['05-structure', false]])
  for (const one of first.dispatch) writeFileSync(one.resultPath, RESULT, 'utf8')
  receive(dir, '01-fsd', 1)
  // 슬롯이 하나 비었는데 검색이 아직이다 — 05가 여기서부터 기다린다
  const second = json(next(dir, 'module', ['--inflight', '2']))
  assert.deepEqual([second.dispatch.length, second.held.map(one => [one.task, one.ready])], [0, [['05-structure', true]]])
  const held = eventsOf(dir).filter(event => event.phase === 'reuse.held')
  assert.deepEqual(held.map(({ module, searchId, state }) => ({ module, searchId, state })), [{ module: '05-structure', searchId: 's1', state: 'planned' }])
})

test('남은 일이 검색을 기다리는 05뿐이면 무엇으로 기다릴지 알려 준다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent({ reuseSearch: 'planned' }), planned(['05-structure']), { phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p' }])
  const out = json(next(dir))
  assert.deepEqual([out.dispatch.length, out.running.length, out.complete], [0, 0, false])
  assert.ok((out.advice ?? []).some(line => /review-reuse\.mjs wait/.test(line)), (out.advice ?? []).join(' / '))
})

test('검색이 끝을 남기지 못해도 기다리는 상한이 지나면 05를 풀고 그 사유를 함께 낸다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent({ reuseSearch: 'planned' }), planned(['05-structure']), { at: ago(120), phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p', waitSec: 60 },
    { phase: 'reuse.start', searchId: 's1', plan: 'p' }])
  const out = json(next(dir))
  const five = out.dispatch.find(one => one.task === '05-structure')
  assert.deepEqual([five.reuse.state, five.reuse.context], ['timed-out', null])
  assert.match(five.reuse.reason, /60초/)
})

test('검색을 예정하지 않은 실행에서는 05를 붙잡지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['05-structure'])])
  const out = json(next(dir))
  assert.deepEqual([out.dispatch.map(one => one.task), out.held, 'reuse' in out.dispatch[0]], [['05-structure'], [], false])
})

// 리뷰 에이전트를 띄울 수 없으면 리뷰를 멈춘다(C-6). 띄우기 전에 알았으면 시도 없이, 띄운 뒤에 알았으면 돌던 시도를
// 그 사유로 끝내고 디스패치를 멈춘다. 결과를 직접 써서 '지적 없음'으로 끝내지 않는다.
test('cancel --all --reason agent-unavailable은 리뷰 에이전트가 없어 멈춘 것을 남긴다 — 띄우기 전이든 뒤든', t => {
  const before = fresh(t)
  plant(before, [startEvent(), planned(['01-fsd', '02-type'])])
  const early = tasks(before, 'cancel', '--all', '--reason', 'agent-unavailable')
  assert.equal(early.status, 0, early.stderr)
  assert.deepEqual(json(early).cancelled, [])
  const halt = eventsOf(before).find(event => event.phase === 'dispatch.halt')
  assert.equal(halt.reason, 'agent-unavailable')
  const decision = json(next(before))
  assert.deepEqual([decision.dispatch, decision.halted, decision.complete], [[], 'agent-unavailable', true])

  const after = fresh(t)
  plant(after, [startEvent(), planned(['01-fsd', '02-type', '04-state'])])
  next(after)
  assert.equal(tasks(after, 'cancel', '--all', '--reason', 'agent-unavailable').status, 0)
  assert.ok(eventsOf(after).filter(event => event.phase === 'module.done').every(event => event.cancelReason === 'agent-unavailable'))
  // 대장이 정하는 사유는 손으로 줄 수 없다
  assert.equal(tasks(fresh(t), 'cancel', '--all', '--reason', 'max-tasks').status, 2)
})

test('제목·본문에 한글이 없는 결과는 받지 않고 교정 시도를 낸다 — 다른 언어를 요청한 실행은 받는다', t => {
  const english = JSON.stringify({ schemaVersion: 1, findings: [{ ruleId: '13-4', title: 'The block layout API hides a contract', body: 'It relies on flex-1.', impact: 'low', confidence: 'high', location: { kind: 'unverified', reason: 'r' } }], openQuestions: [] })
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd'])])
  const [claim] = json(next(dir)).dispatch
  writeFileSync(claim.resultPath, english, 'utf8')
  const rejected = receive(dir, '01-fsd', 1)
  assert.equal(rejected.status, 1)
  assert.equal(json(rejected).outcome, 'rejected')
  assert.match(json(rejected).problems.join(' '), /한국어/)
  assert.equal(json(next(dir)).dispatch[0].correction, true)

  const other = fresh(t)
  plant(other, [startEvent({ language: 'en' }), planned(['01-fsd'])])
  const [claimEn] = json(next(other)).dispatch
  writeFileSync(claimEn.resultPath, english, 'utf8')
  assert.equal(receive(other, '01-fsd', 1).status, 0)
})

// ── 모듈 프롬프트 파일(full) ───────────────────────────────────────────────
// 2026-11-10 full 실행의 웨이브 하나(약 300초) 중 60~90초는 오케스트레이터가 모듈 프롬프트 넷을 쓰는 데 갔고, 그렇게 쓴
// 프롬프트는 규칙 문서와 manifest를 빼고 경로만 줬다. 대장이 띄울 시도마다 프롬프트 파일을 만든다(SKILL `MODULE_PROMPT`).

/** base와 HEAD 두 커밋이 있는 저장소 — 대장이 그 사이의 diff를 뜬다. */
// `base`를 바꾸면 첫 커밋(root commit)이 달라진다. 내용·작성자·메시지가 같은 두 저장소를 같은 초에 만들면 root commit
// SHA까지 같아 git으로는 같은 저장소다 — CI(Linux)에서 그렇게 만들어진 "다른 저장소"가 대조를 통과했다.
const promptRepo = (t, { base = 'export const a = 1\n' } = {}) => {
  const repo = mkdtempSync(join(tmpdir(), 'review-tasks-prompt-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q')
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'a.ts'), base, 'utf8')
  git('add', '.')
  git('commit', '-qm', 'base')
  const mergeBase = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2\nexport const b = a + 1\n', 'utf8')
  git('commit', '-qam', 'head')
  return { repo, mergeBase, head: git('rev-parse', 'HEAD'), diff: execFileSync('git', ['-C', repo, 'diff', '--no-color', `${mergeBase}..HEAD`], { encoding: 'utf8' }) }
}

const promptRun = (t, { keep, correctness = 'off', profile = 'FSD · React 18.3 · TypeScript 5.6', intent = true, extra = [], start = {} } = {}) => {
  const dir = fresh(t)
  const repo = promptRepo(t)
  writeFileSync(join(dir, '.timing', `${RUN}.scope.json`), JSON.stringify({ schemaVersion: 1, runId: 'run-cli', files: ['src/a.ts'], excluded: [], outside: [], otherApps: [], packageRoots: [] }), 'utf8')
  if (intent) writeFileSync(join(dir, '.timing', `${RUN}.intent.md`), '## 변경 의도\n\n```text\nPR 설명 원문 — a를 2로 바꾼다\n```\n', 'utf8')
  plant(dir, [
    // preflight처럼 repoRoot에는 경로가 아니라 root commit을 적는다 — 첫 커밋(base)이 root다
    startEvent({ modulePrompts: 'script', mergeBase: repo.mergeBase, head: repo.head, repoRoot: repo.mergeBase, correctness, ...start }),
    { ...planned(keep), ...(profile ? { profile } : {}) },
    ...extra,
  ])
  CWD.set(dir, repo.repo)
  return { dir, repo }
}

test('full 실행의 next는 시도마다 프롬프트 파일을 만든다 — 지시·manifest·범위·diff 파일·프로파일·규칙 전문', t => {
  const { dir, repo } = promptRun(t, { keep: ['04-state', 'props'] })
  const out = json(next(dir))
  assert.deepEqual(out.dispatch.map(one => one.label), ['04-state#1', 'props#1'])
  const [state, props] = out.dispatch
  assert.match(state.prompt, /\.prompts[\\/]04-state\.md$/)
  const text = readFileSync(state.prompt, 'utf8')
  // 첫 줄은 전체 줄 수와 이어 읽기 지시다 — 규칙 전문을 붙인 프롬프트는 OpenCode 읽기 한도(50KB)를 넘을 수 있다
  assert.match(text, new RegExp(`^> 이 파일은 ${lineCountOf(text)}줄이다\\.[^\\n]*\\n\\n# 규칙 모듈 리뷰`))
  assert.match(text, /"contractName": "REVIEW_RESULT_CONTRACT_V1"/)
  assert.doesNotMatch(text, /\{REVIEW_RESULT_CONTRACT_V1_MANIFEST\}/)
  assert.match(text, /- 작업: `04-state#1` — 담당 규칙 `04-state\.md`/)
  assert.match(text, /변경 파일 1개:\n  - `src\/a\.ts`/)
  assert.match(text, /## 프로젝트 프로파일\nFSD · React 18\.3/)
  assert.ok(text.includes(readFileSync(join(RULES, '00-rule.md'), 'utf8').trimEnd()))
  assert.ok(text.includes(readFileSync(join(RULES, '04-state.md'), 'utf8').trimEnd()))
  assert.doesNotMatch(text, /## 변경 의도/)
  // diff는 대장이 한 번 뜬다 — preflight가 잰 merge-base..HEAD
  const diffPath = join(dir, '.timing', `${RUN}.diff`)
  assert.equal(readFileSync(diffPath, 'utf8'), repo.diff)
  assert.ok(text.includes(diffPath))
  assert.match(readFileSync(props.prompt, 'utf8'), /`P-\{n\}`/)
})

// 2026-11-30 실행: repoRoot(root commit)를 git -C에 넘겨 `cannot change to '<sha>'`로 첫 디스패치가 멈췄다.
test('diff는 부른 폴더의 저장소에서 뜨고, 그 저장소의 root commit이 run.start와 다르면 아무것도 내주지 않는다', t => {
  const { dir, repo } = promptRun(t, { keep: ['04-state'] })
  const other = promptRepo(t, { base: 'export const other = 0\n' })
  assert.notEqual(other.mergeBase, repo.mergeBase)
  CWD.set(dir, other.repo)
  const refused = next(dir)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /이 실행의 대상\(root commit [0-9a-f]{40}\)과 다르다/)
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.diff`)), false)
  assert.equal(eventsOf(dir).some(event => event.phase === 'module.start'), false)

  // 대상 저장소의 하위 폴더에서 불러도 같은 diff를 뜬다
  CWD.set(dir, join(repo.repo, 'src'))
  const out = json(next(dir))
  assert.deepEqual(out.dispatch.map(one => one.label), ['04-state#1'])
  assert.equal(readFileSync(join(dir, '.timing', `${RUN}.diff`), 'utf8'), repo.diff)
})

test('정확성 패스와 19-intent의 프롬프트에는 의도 원문을, 의도 파일이 없으면 없다고 붙인다', t => {
  const { dir } = promptRun(t, { keep: ['19-intent', '04-state'], correctness: 'on' })
  const byTask = new Map(json(next(dir)).dispatch.map(one => [one.task, readFileSync(one.prompt, 'utf8')]))
  assert.deepEqual([...byTask.keys()].sort(), ['04-state', '19-intent', 'correctness'])
  for (const task of ['19-intent', 'correctness']) assert.match(byTask.get(task), /## 변경 의도\n\n## 변경 의도\n\n```text\nPR 설명 원문 — a를 2로 바꾼다/)
  assert.doesNotMatch(byTask.get('04-state'), /## 변경 의도/)

  const { dir: bare } = promptRun(t, { keep: ['19-intent'], intent: false, profile: null })
  const out = json(next(bare))
  const text = readFileSync(out.dispatch[0].prompt, 'utf8')
  assert.match(text, /## 변경 의도\n모으지 않았다/)
  assert.match(text, /## 프로젝트 프로파일\n기록되지 않았다/)
  assert.ok(out.advice.some(line => /의도 파일이 없다/.test(line)))
  assert.ok(out.advice.some(line => /profile/.test(line)))
})

test('05의 프롬프트에는 띄우는 순간의 기존 구현 검색 결과를 고치지 않고 싣는다', t => {
  const contextPath = join(tmpdir(), `reuse-context-${process.pid}-${Date.now()}.json`)
  t.after(() => rmSync(contextPath, { force: true }))
  const context = `${JSON.stringify({ kind: 'reuse-context', status: 'complete', targets: [{ targetId: 't1', candidates: [] }] }, null, 2)}\n`
  writeFileSync(contextPath, context, 'utf8')
  const { dir } = promptRun(t, {
    keep: ['05-structure'],
    start: { reuseSearch: 'planned' },
    extra: [
      { phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p' },
      { phase: 'reuse.start', searchId: 's1', plan: 'p' },
      { phase: 'reuse.done', searchId: 's1', status: 'complete', out: contextPath },
    ],
  })
  const [claim] = json(next(dir)).dispatch
  assert.equal(claim.task, '05-structure')
  const text = readFileSync(claim.prompt, 'utf8')
  assert.ok(text.includes('## 기존 구현 검색 결과\n'))
  assert.ok(text.includes(`\`\`\`json\n${context.trimEnd()}\n\`\`\``))
})

test('계약에 맞지 않은 응답의 교정 시도는 원래 프롬프트에 오류와 직전 응답을 붙인 파일을 낸다', t => {
  const { dir } = promptRun(t, { keep: ['04-state'] })
  const [claim] = json(next(dir)).dispatch
  writeFileSync(claim.resultPath, 'Here is the review: not json', 'utf8')
  const rejected = receive(dir, '04-state', 1)
  assert.equal(rejected.status, 1)
  const retryPath = json(rejected).retryPrompt
  assert.match(retryPath, /\.prompts[\\/]04-state\.retry\.md$/)
  const [correction] = json(next(dir)).dispatch
  assert.equal(correction.correction, true)
  assert.equal(correction.prompt, retryPath)
  const text = readFileSync(retryPath, 'utf8')
  // 원래 프롬프트에 더 붙였으니 첫 줄의 줄 수도 다시 센다 — 원래 안내를 그대로 두면 리뷰어가 오류 목록 앞에서 멈춘다
  const withoutNotice = value => value.split('\n').slice(2).join('\n')
  assert.match(text, new RegExp(`^> 이 파일은 ${lineCountOf(text)}줄이다\\.`))
  assert.equal(text.split('\n').filter(line => line.startsWith('> 이 파일은 ')).length, 1)
  assert.ok(withoutNotice(text).startsWith(withoutNotice(readFileSync(claim.prompt, 'utf8')).trimEnd()))
  assert.match(text, /## 직전 응답의 형식 오류[\s\S]*REVIEW_RESULT_CONTRACT_V1[\s\S]*JSON으로 읽지 못했다[\s\S]*Here is the review: not json/)
})

// PR #112 리뷰: JSON으로는 읽히지만 계약 필드가 빠진 응답(openQuestions 없음)은 done이 받았고, 오케스트레이터가 SKILL대로
// `--status failed --failure-class malformed-output`을 남기면 교정 파일이 없어 next가 최초 프롬프트를 다시 냈다 — 무엇을 고칠지도,
// 직전 응답도 없었다. 2.29.0부터 오케스트레이터는 교정 프롬프트를 쓰지 않으므로 계약 검사와 교정 파일을 done이 맡는다.
test('JSON이지만 계약 필드가 빠진 응답도 done이 거부하고, 교정 파일에 오류와 직전 응답을 싣는다', t => {
  const { dir } = promptRun(t, { keep: ['04-state'] })
  const [claim] = json(next(dir)).dispatch
  const partial = JSON.stringify({ schemaVersion: 1, findings: [] })
  writeFileSync(claim.resultPath, partial, 'utf8')
  const rejected = receive(dir, '04-state', 1)
  assert.equal(rejected.status, 1)
  const out = json(rejected)
  assert.equal(out.outcome, 'rejected')
  assert.ok(out.problems.some(line => /E_TOPLEVEL_MISSING_OPEN_QUESTIONS/.test(line)), JSON.stringify(out.problems))
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.04-state.json`)), false)
  const [correction] = json(next(dir)).dispatch
  assert.equal(correction.correction, true)
  assert.equal(correction.prompt, out.retryPrompt)
  const text = readFileSync(out.retryPrompt, 'utf8')
  assert.match(text, /## 직전 응답의 형식 오류[\s\S]*E_TOPLEVEL_MISSING_OPEN_QUESTIONS/)
  assert.ok(text.includes(partial))
})

test('프롬프트를 대장이 만드는 실행에서는 malformed-output을 손으로 남기지 못한다 — 응답을 넘기면 done이 검사한다', t => {
  const { dir } = promptRun(t, { keep: ['04-state', '05-structure'] })
  json(next(dir))
  const before = eventsOf(dir).length
  const refused = tasks(dir, 'done', '--task', '04-state', '--attempt', '1', '--status', 'failed', '--failure-class', 'malformed-output')
  assert.equal(refused.status, 3)
  assert.match(json(refused).reason, /--status ok/)
  assert.equal(eventsOf(dir).length, before, '거부한 호출은 아무것도 기록하지 않는다')
  // 응답이 없는 실패는 그대로 받는다 — 교정이 아니라 새 시도라서 교정 파일이 필요 없다
  assert.equal(tasks(dir, 'done', '--task', '05-structure', '--attempt', '1', '--status', 'failed', '--failure-class', 'inactivity-timeout').status, 0)
})

test('검증 작업도 malformed-output을 손으로 남기지 못한다 — 판정 검사와 교정 프롬프트는 done이 맡는다', t => {
  const { dir } = verifySetup(t)
  json(next(dir, 'verify'))
  const before = eventsOf(dir).length
  const refused = tasks(dir, 'done', '--task', 'bundle-1', '--attempt', '1', '--status', 'failed', '--failure-class', 'malformed-output')
  assert.equal(refused.status, 3)
  assert.equal(json(refused).outcome, 'refused')
  assert.equal(eventsOf(dir).length, before)
})

test('프롬프트를 대장이 만들지 않는 예전 기록은 malformed-output을 손으로 남길 수 있다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['04-state'])])
  json(next(dir))
  assert.equal(tasks(dir, 'done', '--task', '04-state', '--attempt', '1', '--status', 'failed', '--failure-class', 'malformed-output').status, 0)
})

test('범위 파일이 없으면 아무것도 기록하지 않고 멈춘다 — 프롬프트 없는 시도를 내주지 않는다', t => {
  const { dir } = promptRun(t, { keep: ['04-state'] })
  rmSync(join(dir, '.timing', `${RUN}.scope.json`))
  const before = eventsOf(dir).length
  const refused = next(dir)
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /scope\.json/)
  assert.equal(eventsOf(dir).length, before)
})

test('modulePrompts 표시가 없는 예전 기록은 프롬프트를 만들지 않는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['04-state'])])
  const [claim] = json(next(dir)).dispatch
  assert.equal('prompt' in claim, false)
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.prompts`)), false)
})

// 2026-12-02 실행은 묶음 하나에 bind 4번 · done 4번 · next 1번을 모델 호출 셋으로 나눠 불렀다. collect가 한 번에 한다.
test('collect는 한 묶음의 bind · done · next를 한 번에 하고, 따로 부른 것과 같은 기록을 남긴다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type', '03-react-rules', '04-state', '05-structure'])])
  const first = json(next(dir)).dispatch
  assert.equal(first.length, 4)
  for (const claim of first) writeFileSync(claim.resultPath, RESULT, 'utf8')
  const out = tasks(dir, 'collect', '--stage', 'module', '--rules', RULES, '--items', first.map(claim => `${claim.task}#${claim.attempt}=ses_${claim.task}`).join(','))
  assert.equal(out.status, 0, out.stderr)
  const answer = json(out)
  assert.deepEqual(answer.collected.map(one => one.outcome), ['accepted', 'accepted', 'accepted', 'accepted'])
  // 다음에 띄울 시도가 같은 답에 있다 — next를 따로 부르지 않는다
  assert.equal(answer.next.dispatch.length, 1)
  const events = eventsOf(dir)
  assert.equal(events.filter(event => event.phase === 'task.bind').length, 4)
  assert.deepEqual(events.filter(event => event.phase === 'module.done').map(event => [event.status, event.taskId]), first.map(claim => ['ok', `ses_${claim.task}`]))
  assert.ok(existsSync(join(dir, '.timing', `${RUN}.${first[0].task}.json`)))
  // 마지막 묶음까지 받으면 같은 답의 next가 완료를 알리고 dispatch.end가 남는다
  const [last] = answer.next.dispatch
  writeFileSync(last.resultPath, RESULT, 'utf8')
  const closing = json(tasks(dir, 'collect', '--stage', 'module', '--rules', RULES, '--items', `${last.task}#${last.attempt}=ses_last`))
  assert.equal(closing.next.complete, true)
  assert.ok(eventsOf(dir).some(event => event.phase === 'dispatch.end'))
})

test('collect는 한 항목이 거부돼도 나머지를 받고, 응답 없는 실패는 --failed로 받는다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type', '03-react-rules'])])
  const [a, b, c] = json(next(dir)).dispatch
  writeFileSync(a.resultPath, RESULT, 'utf8')
  writeFileSync(b.resultPath, '여기는 JSON이 아니다', 'utf8')
  const out = tasks(dir, 'collect', '--stage', 'module', '--rules', RULES, '--items', `${a.task}#1=ses_a,${b.task}#1=ses_b`, '--failed', `${c.task}#1=inactivity-timeout`)
  assert.equal(out.status, 0, out.stderr)
  const answer = json(out)
  assert.deepEqual(answer.collected.map(one => [one.task, one.outcome]), [[a.task, 'accepted'], [b.task, 'rejected'], [c.task, 'recorded']])
  // 거부된 항목과 응답 없는 실패는 다음 시도로 다시 나온다
  assert.deepEqual(answer.next.dispatch.map(one => one.label).sort(), [`${b.task}#2`, `${c.task}#2`].sort())
})

test('collect는 결과 파일이 없으면 next를 부르지 않고 무엇이 빠졌는지 알린다 — 고쳐 다시 부르면 받은 항목은 지나간다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type'])])
  const [a, b] = json(next(dir)).dispatch
  writeFileSync(a.resultPath, RESULT, 'utf8')
  const items = `${a.task}#1=ses_a,${b.task}#1=ses_b`
  const broken = tasks(dir, 'collect', '--stage', 'module', '--rules', RULES, '--items', items)
  assert.equal(broken.status, 2)
  const answer = json(broken)
  assert.equal(answer.next, null)
  assert.deepEqual(answer.collected.map(one => one.outcome), ['accepted', 'error'])
  assert.match(answer.collected[1].message, /받은 결과 파일이 없다/)
  writeFileSync(b.resultPath, RESULT, 'utf8')
  const again = json(tasks(dir, 'collect', '--stage', 'module', '--rules', RULES, '--items', items))
  assert.deepEqual(again.collected.map(one => one.outcome), ['duplicate', 'accepted'])
  assert.equal(again.next.complete, true)
  // 잘못 적은 항목은 아무것도 하기 전에 거부한다
  assert.equal(tasks(dir, 'collect', '--stage', 'module', '--items', '01-fsd=ses_a').status, 2)
  assert.equal(tasks(dir, 'collect', '--items', '01-fsd#1=ses_a').status, 2)
})

// PR #118 리뷰: collect는 다음 시도의 시작을 같은 호출에서 기록한다. 상한을 내리려면 그 collect에 --inflight를 줘야 한다 —
// 뒤에 next --inflight 2를 따로 부르면 이미 기본 상한(4)으로 시작된 뒤다.
test('collect에 준 --inflight가 같은 호출에서 내는 다음 시도에 적용된다', t => {
  const dir = fresh(t)
  plant(dir, [startEvent(), planned(['01-fsd', '02-type', '03-react-rules', '04-state', '05-structure', '06-jsx', '07-naming', '08-constants'])])
  const first = json(next(dir)).dispatch
  assert.equal(first.length, 4)
  for (const claim of first) writeFileSync(claim.resultPath, RESULT, 'utf8')
  const items = first.map(claim => `${claim.task}#${claim.attempt}=ses_${claim.task}`).join(',')
  const answer = json(tasks(dir, 'collect', '--stage', 'module', '--rules', RULES, '--inflight', '2', '--items', items))
  assert.equal(answer.next.dispatch.length, 2)
  assert.equal(eventsOf(dir).filter(event => event.phase === 'module.start').length, 6)
})
