#!/usr/bin/env node
// 기존 구현 검색(C-6C) — 변경한 구현(A′)과 같은 일을 하는 diff 밖의 기존 구현(A) 후보를 찾아 05에 넘길 근거로 남긴다.
//
// Usage:
//   review-reuse.mjs register --dir D --run R [--wait-sec 1800]
//       첫 디스패치 전에 검색을 예정한다. 검색 ID를 정해 `reuse.planned`에 남기고, 계획 파일을 쓸 자리와 함께 낸다.
//   review-reuse.mjs launch --dir D --run R --search-id S [--out <reuse-context 경로>] [--plan <계획 경로>] [--repo .]
//       오케스트레이터가 부르는 명령. 계획을 검사하고, 통과했을 때만 search를 review-tool --detach --name reuse-search로
//       감싸 띄운 뒤 바로 돌아온다. 틀리면 띄우지 않고 기록도 남기지 않는다 — 고쳐서 같은 줄을 다시 부른다. 이미 띄운
//       검색 ID면 다시 띄우지 않는다(띄우지 못한 호출은 띄운 것으로 치지 않는다). 띄운 검색은 --repo의 저장소에서 돈다.
//       띄웠거나 이미 띄웠으면 0, 띄우지 않았으면 2. 표준 출력은 { ok, launched, … } 하나.
//   review-reuse.mjs check --dir D --run R --search-id S [--plan <계획 경로>] [--repo .]
//       launch·search와 같은 계획 검사를 기록 없이 돌린다. 통과하면 0, 아니면 2. 표준 출력은 { ok, problems } 하나.
//   review-reuse.mjs search --dir D --run R --search-id S --out <reuse-context 경로> [--plan <계획 경로>] [--repo .]
//       계획을 검사하고 검색한다. `reuse.start`·`reuse.done`을 스스로 남긴다. launch가 review-tool로 감싸 띄운다 —
//       다른 모듈 리뷰가 그동안 돈다.
//   review-reuse.mjs wait --dir D --run R [--timeout 초]
//       검색이 풀릴 때까지(끝·유실·시간 초과) 기다린다. 남은 일이 05뿐일 때 쓴다 — review-tool --wait는 lint·test까지
//       기다린다. 풀렸으면 0, 자기 상한에 먼저 닿으면 1. 표준 출력은 상태 JSON 하나.
//
// 왜 launch인가: 검사(check)와 띄우기를 따로 내면 둘의 순서는 오케스트레이터가 지킨다. 2026-12-17 OpenCode 실행은 둘을
// `;`로 이어 한 번에 불렀다 — check가 anchor가 파일 밖이라고 짚었는데도 검색이 떠서 plan-invalid로 끝났고, 같은 검색
// ID로는 다시 띄울 수 없어 05가 검색 근거 없이 돌았다. 검사를 통과해야만 띄우는 일을 한 명령이 한다.
//
// 무엇을 찾을지(계획)는 오케스트레이터가 쓴다. 계획 검사는 이 스크립트의 관문이다 — preflight의 scope.json에 있는
// 모든 파일에 search 또는 사유가 있는 exclude가 하나씩 있어야 하고, 대상의 anchor 줄 범위는 HEAD의 파일 안에 있고 이번
// 변경에 닿아야 한다(원문은 이 스크립트가 HEAD에서 읽는다). 하나라도 틀리면 검색하지 않고 실패로 끝을 남긴다(종료 코드 2). 빈 결과를 완료로 만들지 않는다.
//
// 결과는 `--out`에 UTF-8로 쓰고 표준 출력에는 경로·해시·상태만 낸다 — 원문이 셸을 지나지 않는다.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { writeOutFile } from './lib/atomic-write.mjs'
import { withFileLock } from './lib/file-lock.mjs'
import { readJsonFile, readTextFile } from './lib/read-text.mjs'
import {
  REUSE_LIMITS, REUSE_SCHEMA_VERSION, anchorProblems, anchorQuote, changedRanges, gitReader, overallStatus, planProblems, searchTarget, sha256, shareCandidates, summarizeTargets,
} from './lib/reuse-context.mjs'
import { REUSE_TOOL_NAME, reuseLaunched, reuseState } from './lib/reuse-state.mjs'
import { hostCapabilities } from './lib/hosts.mjs'
import { readEvents, recordPhase, requireStartedTimeline } from './lib/run-record.mjs'

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const [mode, ...rest] = process.argv.slice(2)
if (!['register', 'launch', 'check', 'search', 'wait'].includes(mode)) die('usage: review-reuse.mjs register|launch|check|search|wait --dir D --run R …')
const VALUE_FLAGS = new Set(['dir', 'run', 'wait-sec', 'search-id', 'out', 'plan', 'repo', 'max-candidates', 'time-limit', 'timeout'])
const values = new Map()
for (let at = 0; at < rest.length; at += 1) {
  const arg = rest[at]
  if (!arg.startsWith('--')) die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싼다`)
  const name = arg.slice(2)
  if (!VALUE_FLAGS.has(name)) die(`unknown flag ${arg}`)
  if (values.has(name)) die(`--${name}이 두 번 왔다`)
  const value = rest[at + 1]
  if (value === undefined || value.startsWith('--')) die(`${arg} needs a value`)
  values.set(name, value)
  at += 1
}

const dir = values.get('dir')
const run = values.get('run')
const sidecar = requireStartedTimeline(dir, run)

if (mode === 'wait') {
  const limitSec = Number(values.get('timeout') ?? 3600)
  if (!Number.isFinite(limitSec) || limitSec <= 0) die('--timeout은 양수(초)다')
  const until = Date.now() + limitSec * 1000
  const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  for (;;) {
    const state = reuseState(readEvents(sidecar))
    const brief = {
      state: state.state, released: state.released, searchId: state.searchId ?? null, ...(state.status ? { status: state.status } : {}),
      context: typeof state.done?.out === 'string' ? state.done.out : null, ...(state.releasedAt ? { releasedAt: state.releasedAt } : {}),
      ...(state.reason ? { reason: state.reason } : {}), ...(state.deadline ? { deadline: state.deadline } : {}),
    }
    if (state.released || Date.now() >= until) {
      process.stdout.write(`${JSON.stringify(brief)}\n`)
      process.exit(state.released ? 0 : 1)
    }
    sleep(Math.min(2000, Math.max(50, until - Date.now())))
  }
}

const events = readEvents(sidecar)
const start = events.find(event => event?.phase === 'run.start')
if (start?.reuseSearch !== 'planned') die('이 실행은 기존 구현 검색을 예정하지 않았다(run.start.reuseSearch) — preflight가 full 실행에만 남긴다')
const timing = join(dir, '.timing')
const scopePath = join(timing, `${run}.scope.json`)

/** scope.json은 정본이다. 읽지 못하면 빈 범위로 바꾸지 않고 멈춘다. */
const readScope = () => {
  let text
  try {
    text = readTextFile(scopePath)
  } catch (error) {
    return { error: `scope.json을 읽지 못했다: ${scopePath} — ${error.message}` }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { error: `scope.json이 JSON이 아니다: ${error.message}` }
  }
  if (value?.runId !== start.runId) return { error: `scope.json의 runId(${value?.runId})가 이 실행(${start.runId})과 다르다` }
  return { value, sha256: sha256(text) }
}

if (mode === 'register') {
  const scope = readScope()
  if (scope.error) die(scope.error)
  const waitSec = values.has('wait-sec') ? Number(values.get('wait-sec')) : null
  if (waitSec !== null && (!Number.isInteger(waitSec) || waitSec <= 0)) die('--wait-sec은 양의 정수(초)다')
  // 같은 범위에 아직 시작하지 않은 등록이 있으면 그것을 그대로 낸다 — 같은 호출을 다시 해도 결과가 같다.
  // 2026-11-10 full 실행은 등록 1분 뒤 대화 압축이 일어났고, 오케스트레이터가 등록을 잊고 다시 불러 검색이 두 번
  // 예정됐다(첫 ID는 계획도 검색도 없이 버려졌다). 기억이 아니라 기록으로 판단한다. 이미 시작했거나 끝난 시도 뒤의
  // 등록은 새 시도다 — 실패한 검색을 다시 예정하는 길은 그대로 둔다.
  const previous = events.filter(event => event?.phase === 'reuse.planned').at(-1)
  const touched = previous && events.some(event => (event?.phase === 'reuse.start' || event?.phase === 'reuse.done') && event.searchId === previous.searchId)
  const again = previous && !touched && previous.scopeSha256 === scope.sha256 && typeof previous.searchId === 'string' && typeof previous.plan === 'string'
  const searchId = again ? previous.searchId : `s-${randomBytes(4).toString('hex')}`
  const plan = again ? previous.plan : values.get('plan') ?? join(timing, `${run}.reuse-plan.json`)
  if (again) {
    const ignored = [values.has('plan') && values.get('plan') !== previous.plan ? `--plan ${values.get('plan')}` : null, waitSec !== null && waitSec !== previous.waitSec ? `--wait-sec ${waitSec}` : null].filter(Boolean)
    process.stderr.write(`이미 등록한 검색이다(${searchId}, seq ${previous.seq}) — 새로 남기지 않고 그 등록을 그대로 낸다${ignored.length ? `. 처음 등록의 값을 쓴다(무시: ${ignored.join(', ')})` : ''}\n`)
  } else {
    try {
      recordPhase(dir, run, 'reuse.planned', {
        searchId, scopeSha256: scope.sha256, plan, runId: start.runId, head: start.head,
        ...(start.baseHead ? { baseHead: start.baseHead } : {}), ...(waitSec !== null ? { waitSec } : {}),
      })
    } catch (error) {
      die(`reuse.planned를 남기지 못했다 — ${String(error.stderr || error.message).trim()}`)
    }
  }
  // 계획의 머리와 결정할 파일 목록을 함께 낸다 — 오케스트레이터가 preflight 출력에서 옮겨 적다 틀리면 계획 검사가
  // 검색 전체를 실패로 끝낸다. 파일 목록은 scope.json의 files 그대로다(다시 세지 않는다).
  const host = hostCapabilities(start.host)
  const planHeader = { schemaVersion: REUSE_SCHEMA_VERSION, runId: start.runId, searchId, head: start.head, mergeBase: start.mergeBase, scopeSha256: scope.sha256 }
  process.stdout.write(`${JSON.stringify({
    searchId, plan, scopeSha256: scope.sha256, out: join(timing, `${run}.reuse-context.json`), planHeader, files: scope.value.files ?? [],
    ...(again ? { alreadyRegistered: true } : {}),
    // 띄운 작업이 다 끝나야 돌아오는 호스트(작업별 알림 없음)에서는 웨이브가 도는 동안 계획을 쓸 수 없다. 2026-11-10
    // OpenCode 실행은 첫 웨이브 뒤에 계획을 써 05가 잡히고 두 번째 웨이브가 266초 늦었다. 등록하는 바로 이 자리에서 알린다.
    ...(!host.perTaskNotification ? {
      planBeforeDispatch: true,
      advice: `이 호스트(${host.name})는 띄운 작업이 다 끝나야 돌아온다 — 첫 \`next\`를 부르기 전에 계획을 쓰고 \`launch\`로 띄운다(검사를 통과해야 띄우고, 띄운 뒤 기다리지 않고 돌아온다). 첫 웨이브 뒤에 쓰면 그동안 05가 잡혀 슬롯이 논다`,
    } : {}),
  }, null, 2)}\n`)
  process.exit(0)
}

// ── launch · check · search ──────────────────────────────────────────────
const searchId = values.get('search-id')
const outPath = values.get('out') ?? (mode === 'launch' ? join(timing, `${run}.reuse-context.json`) : undefined)
if (!searchId) die(`${mode}에는 --search-id가 필요하다`)
if (mode === 'search' && !outPath) die('search에는 --out이 필요하다')
const planned = events.filter(event => event?.phase === 'reuse.planned').at(-1)
if (!planned || planned.searchId !== searchId) die(`등록되지 않은 검색 ID다(${searchId}) — 지금 시도는 ${planned?.searchId ?? '없음'}이다. register가 낸 ID로 부른다`)
const planPath = values.get('plan') ?? planned.plan

/**
 * 계획 검사 — search의 관문이고, check는 같은 검사를 띄우기 전에 한다. 기록을 남기지 않는다.
 * 통과하면 `{ plan, repoGit }`, 아니면 `{ reason, problems }`.
 */
function checkPlan() {
  const scope = readScope()
  if (scope.error) return { reason: 'scope-unreadable', problems: [scope.error] }
  let plan
  try {
    plan = readJsonFile(planPath)
  } catch (error) {
    return { reason: 'plan-unreadable', problems: [`계획을 읽지 못했다: ${planPath} — ${error.message}`] }
  }
  const root = gitReader(values.get('repo') ?? process.cwd()).root()
  if (!root) return { reason: 'git-failed', problems: ['저장소를 읽지 못했다(--repo)'] }
  const repoGit = gitReader(root)
  const problems = planProblems(plan, { scope: scope.value, runId: start.runId, head: start.head, mergeBase: start.mergeBase, searchId, scopeSha256: planned.scopeSha256 })
  if (scope.sha256 !== planned.scopeSha256) problems.push('scope.json이 예정을 등록한 뒤 바뀌었다')
  if (!problems.length) {
    for (const target of plan.targets) {
      const headText = repoGit.show(start.head, target.anchor.path)
      const diff = repoGit.diff(start.mergeBase, start.head, target.anchor.path)
      problems.push(...anchorProblems(target, { headText, ranges: diff.ok ? changedRanges(diff.out) : [] }))
      if (!diff.ok) problems.push(`${target.targetId}의 변경 범위를 읽지 못했다 — ${diff.error}`)
      // 인용은 HEAD에서 읽어 채운다 — 계획에 적혀 온 것이 있어도 이것으로 바꾼다(결과 파일의 anchor는 늘 HEAD 원문이다)
      const quote = anchorQuote(headText, target.anchor)
      if (quote !== null) target.anchor = { ...target.anchor, quote }
    }
  }
  return problems.length ? { reason: 'plan-invalid', problems } : { plan, repoGit }
}

if (mode === 'check') {
  const checked = checkPlan()
  const problems = checked.problems ?? []
  process.stdout.write(`${JSON.stringify({ ok: !problems.length, problems })}\n`)
  process.exit(problems.length ? 2 : 0)
}

if (mode === 'launch') {
  const answer = (value, code) => {
    process.stdout.write(`${JSON.stringify({ searchId, ...value })}\n`)
    process.exit(code)
  }
  const already = begun => answer({ ok: true, launched: false, alreadyStarted: true, note: `이 검색 ID는 이미 띄웠다(${begun.phase} seq ${begun.seq ?? '?'}) — 다시 띄우지 않는다. 끝은 검색 스크립트가 남긴다` }, 0)
  // 같은 줄을 다시 불러도 검색을 두 번 띄우지 않는다 — 대화 압축 뒤에 오케스트레이터가 띄웠는지 잊을 수 있다. 띄웠는지는
  // 흐름(review-flow)과 같은 함수로 본다: 띄운 검색이 `reuse.start`를 남기기 전이어도 띄운 것이고, 띄우지 못한 호출
  // (`launched: false`)은 띄운 것이 아니다
  const begun = reuseLaunched(events)
  if (begun) already(begun)
  const checked = checkPlan()
  if (checked.problems) answer({ ok: false, launched: false, reason: checked.reason, problems: checked.problems, note: '검색을 띄우지 않았다 — problems대로 계획을 고쳐 같은 줄을 다시 부른다' }, 2)
  const scripts = dirname(fileURLToPath(import.meta.url))
  // 검색은 --repo의 저장소를 작업 폴더로 돈다 — review-tool에도 같은 저장소를 넘겨야 그 저장소의 HEAD를 적는다. 넘기지
  // 않으면 review-tool은 launch를 부른 폴더에서 HEAD를 읽어, 저장소 밖에서 부르면 띄우지 못하고 다른 저장소에서 부르면 그
  // 저장소의 HEAD를 적었다(PR #125 리뷰). 작업 폴더가 바뀌므로 경로는 모두 절대 경로로 넘긴다 — 상대 경로는 launch를 부른
  // 폴더 기준이다
  const repo = resolve(values.get('repo') ?? process.cwd())
  const passed = ['max-candidates', 'time-limit'].flatMap(name => (values.has(name) ? [`--${name}`, values.get(name)] : []))
  const search = [process.execPath, join(scripts, 'review-reuse.mjs'), 'search', '--dir', resolve(dir), '--run', run, '--search-id', searchId, '--out', resolve(outPath), '--plan', resolve(planPath), '--repo', repo, ...passed]
  // 기록을 다시 읽고 띄우는 동안 잠금을 쥔다. 두 launch가 같은 때 기록을 읽으면 둘 다 띄우지 않았다고 보고 검색을 두 번
  // 띄웠다(PR #125 리뷰). review-tool은 `tool.start`를 남긴 뒤 돌아오므로, 잠금을 풀 때는 다음 launch가 볼 줄이 이미 있다
  const LAUNCH_TIMEOUT_MS = 120000
  let outcome
  try {
    outcome = withFileLock(join(timing, `${run}.reuse-launch.lock`), () => {
      const now = reuseLaunched(readEvents(sidecar))
      if (now) return { begun: now }
      // 표준 입출력을 이 프로세스가 받는다 — review-tool은 띄우고 바로 끝나고, 띄운 검색은 호스트의 출력 통로를 물지 않는다
      return { launched: spawnSync(process.execPath, [join(scripts, 'review-tool.mjs'), '--dir', resolve(dir), '--run', run, '--repo', repo, '--detach', '--name', REUSE_TOOL_NAME, '--', ...search], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: LAUNCH_TIMEOUT_MS,
      }) }
    }, { timeoutMs: LAUNCH_TIMEOUT_MS + 10000, staleMs: LAUNCH_TIMEOUT_MS + 30000 })
  } catch (error) {
    answer({ ok: false, launched: false, reason: 'launch-failed', problems: [`검색을 띄우지 못했다 — ${error.message}`], note: '같은 줄을 다시 부른다' }, 2)
  }
  if (outcome.begun) already(outcome.begun)
  const { launched } = outcome
  if (launched.stderr) process.stderr.write(launched.stderr)
  let tool = null
  try {
    tool = JSON.parse(String(launched.stdout ?? '').trim())
  } catch {
    // 아래에서 띄우지 못한 것으로 낸다
  }
  if (launched.status !== 0 || !tool) {
    answer({
      ok: false, launched: false, reason: 'launch-failed',
      problems: [`검색을 띄우지 못했다(review-tool 종료 코드 ${launched.status ?? launched.signal ?? launched.error?.message}) — ${String(launched.stderr || launched.stdout || '').trim().slice(0, 500)}`],
      note: '띄우지 못한 호출은 띄운 것으로 치지 않는다 — 원인을 없앤 뒤 같은 줄을 다시 부른다',
    }, 2)
  }
  answer({ ok: true, launched: true, out: resolve(outPath), tool }, 0)
}
const startedAt = Date.now()
const planSha256 = existsSync(planPath) ? sha256(readFileSync(planPath)) : null
try {
  recordPhase(dir, run, 'reuse.start', { searchId, plan: planPath, ...(planSha256 ? { planSha256 } : {}) })
} catch (error) {
  die(`reuse.start를 남기지 못했다 — ${String(error.stderr || error.message).trim()}`)
}

const limits = {
  ...REUSE_LIMITS,
  ...(values.has('max-candidates') ? { candidatesPerTarget: Number(values.get('max-candidates')) } : {}),
  ...(values.has('time-limit') ? { timeLimitSec: Number(values.get('time-limit')) } : {}),
}
const base = {
  schemaVersion: REUSE_SCHEMA_VERSION, kind: 'reuse-context', runId: start.runId, searchId,
  head: start.head, mergeBase: start.mergeBase, baseHead: start.baseHead ?? null,
  ...(start.worktree && start.worktree !== 'clean' ? { dirtyWorktree: true } : {}),
  planSha256, limits,
}

/** 결과를 쓰고 끝을 남긴다. 계획이 틀렸거나 git이 실패해도 끝은 남긴다 — 오케스트레이터가 대신 채우지 않는다. */
const finish = (doc, exitCode) => {
  const text = `${JSON.stringify(doc, null, 2)}\n`
  let written = null
  let writeError = null
  try {
    written = writeOutFile(outPath, text)
  } catch (error) {
    writeError = `검색 결과를 쓰지 못했다: ${outPath} — ${error.message}`
    process.stderr.write(`${writeError}\n`)
  }
  // 실패 사유의 문장도 끝에 남긴다. 리포트(스냅숏)는 실패한 검색의 결과 파일을 읽지 않고 기록으로 그린다 — 사유 코드
  // (`plan-invalid`·`write-failed`)만으로는 독자가 무엇이 틀렸는지 모른다(2026-12-17 실행, PR #125 리뷰)
  const problems = [...(writeError ? [writeError] : []), ...(Array.isArray(doc.problems) ? doc.problems : [])]
  const durationSec = Math.round((Date.now() - startedAt) / 100) / 10
  try {
    recordPhase(dir, run, 'reuse.done', {
      searchId, status: written ? doc.status : 'failed', ...(doc.reason || !written ? { reason: written ? doc.reason : 'write-failed' } : {}),
      ...(problems.length ? { problems: problems.slice(0, 5).map(problem => String(problem).slice(0, 300)) } : {}),
      targets: summarizeTargets(doc.targets), ...(written ? { out: written.out, outSha256: written.sha256 } : {}),
      ...(planSha256 ? { planSha256 } : {}), durationSec,
    })
  } catch (error) {
    process.stderr.write(`reuse.done을 남기지 못했다 — ${String(error.stderr || error.message).trim()}\n`)
  }
  process.stdout.write(`${JSON.stringify({ out: written?.out ?? null, sha256: written?.sha256 ?? null, status: written ? doc.status : 'failed', targets: summarizeTargets(doc.targets) })}\n`)
  process.exit(written ? exitCode : 2)
}

const fail = (reason, problems) => {
  process.stderr.write(`기존 구현 검색을 하지 않았다(${reason}):\n${problems.map(problem => `  - ${problem}`).join('\n')}\n`)
  finish({ ...base, status: 'failed', reason, problems, targets: [] }, 2)
}

const checked = checkPlan()
if (checked.problems) fail(checked.reason, checked.problems)
const { plan, repoGit } = checked

const deadline = startedAt + limits.timeLimitSec * 1000
// 전체 후보 상한은 모든 대상을 찾은 뒤 나눈다 — 계획 순서로 쓰면 뒤 대상이 0개가 된다(shareCandidates)
const searched = plan.targets.map(target => searchTarget(target, { git: repoGit, head: start.head, mergeBase: start.mergeBase, baseHead: start.baseHead ?? null, limits, deadline }))
const targets = shareCandidates(searched, limits.candidatesTotal)
const status = overallStatus(targets, { planOk: true })
// 모든 대상이 한 번도 검색하지 못했으면(실패) 대상마다 왜 못 했는지를 문장으로 남긴다 — 사유 코드만 남기면 리포트가 시간
// 상한 때문인지 git 오류 때문인지 적지 못한다(PR #125 리뷰: 모든 대상이 시간 상한에 걸린 검색이 `failed`만 남겼다)
const targetFailure = target => {
  const causes = [...(target.limits?.reached?.includes('time') ? [`시간 상한 ${limits.timeLimitSec}초에 닿았다`] : []), ...(target.errors ?? []).slice(0, 1)]
  return `${target.targetId}: 검색어를 하나도 돌리지 못했다 — ${causes.join(' · ') || '사유가 남지 않았다'}`
}
const failures = status === 'failed' ? targets.map(targetFailure) : []
const decisions = plan.fileDecisions.map(({ path, decision, reason, targetIds }) => ({ path, decision, ...(reason ? { reason } : {}), ...(targetIds ? { targetIds } : {}) }))
finish({
  ...base, status, ...(status === 'partial' || status === 'failed' ? { reason: 'limits-or-errors' } : {}), ...(failures.length ? { problems: failures } : {}),
  scopeSha256: planned.scopeSha256, fileDecisions: decisions, targets,
}, 0)
