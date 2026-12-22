#!/usr/bin/env node
// 작업 대장 — 무엇을 띄울지 정하고, 띄운 작업의 결과를 받는다(C-12).
//
// 왜 있는가: 띄울 작업과 돌고 있는 작업은 오케스트레이터 모델의 기억에만 있었다. 기억은 컨텍스트
// 압축과 세션 재시작에 지워지고, 지워진 뒤의 모델은 남은 일을 추측한다. 2026-09-30의 한 실행은
// 끝나지 않는 검증자 하나 때문에 37시간을 멈췄고, 남은 일이 무엇인지는 압축 요약에만 있었다.
//
// 이 스크립트는 작업을 띄우지 않는다 — 띄우는 것은 여전히 호스트와 모델이다. 대신 두 자리를 갖는다.
//   next  띄워도 되는 시도를 정하고, 띄우기 **전에** 그 시도를 기록에 남긴다. 그래서 같은 시도를
//         두 번 내주지 않는다 — 사용자 메시지에 깨어나도, 알림이 두 번 와도, 프로세스가 다시 떠도.
//         시간·호출 한도를 여기서 지킨다.
//   done  호스트가 돌려준 결과를 받는다. 지금 돌고 있는 그 시도의 결과만 정해진 자리에 쓰고, 늦게
//         온 앞 시도의 응답은 받지 않는다. 받은 내용의 해시를 기록에 남겨 나중에 바뀌면 드러나게 한다.
//
// 상태는 실행 타임라인(C-9)을 접어서 계산한다(`lib/task-ledger.mjs`). 따로 저장하는 상태 파일이 없다.
//
// Usage:
//   review-tasks.mjs next   --dir D --run R --stage module|verify [--rules RULES_DIR] [--targets routed.json] [--inflight 4]
//   review-tasks.mjs bind   --dir D --run R --task T --attempt N --host-task ID
//   review-tasks.mjs done   --dir D --run R (--host-task ID | --task T --attempt N) --status ok|failed [--failure-class C] [--result 파일] [--note 사유]
//   review-tasks.mjs collect --dir D --run R --stage module|verify [--items "T#N=ID,T#N=ID"] [--failed "T#N=클래스"] [--rules RULES_DIR] [--targets routed.json] [--inflight 4]
//       한 묶음의 bind · done · next를 한 번에 한다. 2026-12-02 실행은 묶음 하나에 모델 호출이 다섯 번(띄우기 · 결과 쓰기 ·
//       bind · done · next) 나갔고, 호출마다 그때까지의 문맥 15만~25만 토큰을 다시 보냈다. 응답을 resultPath에 쓴 뒤
//       이 명령 하나를 부르면 세 번이 된다. 항목마다의 답(`collected`)과 다음에 띄울 시도(`next`)를 함께 낸다
//   review-tasks.mjs cancel --dir D --run R (--task T | --all) --reason user|agent-unavailable
//       agent-unavailable: 리뷰 에이전트를 띄울 수 없어 리뷰를 멈춘다(C-6) — 띄우기 전이면 시도 없이 디스패치만 멈춘다
//   review-tasks.mjs status --dir D --run R [--rules RULES_DIR] [--targets routed.json] [--json]
//   review-tasks.mjs resume --dir D --run R [--repo .] [--max-tasks N] [--max-duration 30m] [--stale-after 20m]
//
// 종료 코드: 0 처리함 · 1 받은 결과가 계약에 맞지 않아 실패로 기록함(교정 차례) · 2 사용법·읽기 실패 ·
// 3 받지 않음(늦은 응답, 이 실행의 작업이 아님, 대상이 바뀜).

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { writeTextAtomic } from './lib/atomic-write.mjs'
import { markedBlock } from './lib/contract-blocks.mjs'
import { MODULE_PROMPT_FILE } from './lib/full-skill.mjs'
import { durationLimitScope, hostCapabilities } from './lib/hosts.mjs'
import { MODULE_PROMPT_LABEL, buildModulePrompt, moduleInstructions, withReadNotice } from './lib/module-prompt.mjs'
import { moduleScope, plannedModules } from './lib/review-snapshot.mjs'
import { readJsonFile, readTextFile } from './lib/read-text.mjs'
import { resultLanguageProblems } from './lib/result-language.mjs'
import { readEvents, recordPhase, requireStartedTimeline } from './lib/run-record.mjs'
import { currentTarget, repoIdentity, runOutputs } from './lib/run-identity.mjs'
import {
  CANCEL_REASONS, DEFAULT_INFLIGHT, MANUAL_CANCEL_REASONS, MAX_ATTEMPTS, STAGES, attemptsOf, budgetOf, claimOf, decideNext, decisionRecords,
  foldAttempts, haltOf, isTerminal, parseDuration, planStates, segmentOf, settleDecision, settleRecord, verifyPlan,
  endState, verifyRoundOf, verifyRoundStart,
} from './lib/task-ledger.mjs'
import { REUSE_MODULE, reuseState } from './lib/reuse-state.mjs'
import { checkTaskVerdict, loadResultValidator, loadVerdictValidator } from './lib/verdicts.mjs'
import { buildRetryPrompt } from './lib/verifier-tasks.mjs'

class LedgerError extends Error {
  constructor(message, code = 2) {
    super(message)
    this.code = code
  }
}

const COMMANDS = new Set(['next', 'bind', 'done', 'collect', 'cancel', 'status', 'resume'])
const VALUE_FLAGS = new Set([
  'dir', 'run', 'rules', 'targets', 'stage', 'inflight', 'task', 'attempt', 'host-task', 'status',
  'failure-class', 'result', 'note', 'reason', 'repo', 'max-tasks', 'max-duration', 'stale-after', 'items', 'failed',
])
const BOOL_FLAGS = new Set(['all', 'json'])

const fail = (message, code = 2) => {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

const command = process.argv[2]
if (!COMMANDS.has(command)) fail(`usage: review-tasks.mjs <${[...COMMANDS].join('|')}> --dir <리포트 디렉터리> --run <리포트 basename> …`)

// 소비되지 않는 인자와 두 번 온 플래그를 거부한다 — 값에 공백이 있어 셸이 쪼갠 것을 조용히 버리면
// 잘린 값으로 결정한다(review-timeline.mjs와 같은 이유).
const values = new Map()
const switches = new Set()
{
  const argv = process.argv.slice(3)
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    if (!arg.startsWith('--')) fail(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싸라`)
    const name = arg.slice(2)
    if (BOOL_FLAGS.has(name)) {
      switches.add(name)
      continue
    }
    if (!VALUE_FLAGS.has(name)) fail(`unknown flag ${arg}`)
    if (values.has(name)) fail(`--${name}이 두 번 왔다`)
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) fail(`${arg} needs a value`)
    values.set(name, value)
    at += 1
  }
}
const flag = name => values.get(name)

const dir = flag('dir')
const run = flag('run')
const sidecar = requireStartedTimeline(dir, run)
const timing = join(dir, '.timing')

const sha256 = text => createHash('sha256').update(text).digest('hex')
const startOf = events => events.find(event => event?.phase === 'run.start')

// ------------------------------------------------------------------ 잠금
//
// 결정과 기록 사이에 다른 호출이 끼면 둘 다 같은 시도를 띄워도 된다고 본다. 그래서 읽기 → 결정 →
// 기록을 잠금 안에서 한다. 잠금은 파일 하나를 배타적으로 만드는 것이고, 주인이 죽어 남은 잠금은
// 60초가 지나면 걷는다.
const LOCK = join(timing, `${run}.tasks.lock`)
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const withLock = fn => {
  mkdirSync(timing, { recursive: true })
  const giveUp = Date.now() + 15_000
  for (;;) {
    try {
      writeFileSync(LOCK, `${process.pid} ${new Date().toISOString()}\n`, { flag: 'wx' })
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(LOCK).mtimeMs > 60_000) {
          unlinkSync(LOCK)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() > giveUp) throw new LedgerError(`작업 대장 잠금을 얻지 못했다: ${LOCK} — 다른 호출이 아직 쓰고 있다. 잠시 뒤 다시 부른다`)
      sleep(50)
    }
  }
  try {
    return fn()
  } finally {
    try {
      unlinkSync(LOCK)
    } catch {
      // 잠금을 못 지운 것은 결과를 바꾸지 않는다. 60초 뒤 다음 호출이 걷는다.
    }
  }
}

// ------------------------------------------------------------------ 계획

const rulesDirOf = start => flag('rules') ?? start.rules

/** 모듈 단계의 계획 — 이 실행의 적용 대상 모듈. 스냅숏과 같은 함수로 정한다. */
const modulePlan = (events, start) => {
  if (!events.some(event => event?.phase === 'modules.planned')) {
    throw new LedgerError('modules.planned가 없다 — 적용 대상과 SKIPPED를 정한 기록을 먼저 남긴다(SKILL 3a(4)). 그 기록 없이는 무엇을 띄워야 하는지 정할 수 없다')
  }
  const rulesDir = rulesDirOf(start)
  let catalog
  try {
    catalog = JSON.parse(readFileSync(join(rulesDir, 'catalog.json'), 'utf8'))
  } catch (error) {
    throw new LedgerError(`catalog.json을 읽지 못했다(--rules ${rulesDir}): ${error.message}`)
  }
  const modules = plannedModules(catalog, start.workflow)
  const { scope } = moduleScope({ modules, events, start })
  return scope.filter(entry => entry.scope === 'applied').map(({ module }) => ({ task: module.name, kind: module.kind }))
}

// ------------------------------------------------------------------ 모듈 프롬프트 (full)
//
// 2026-11-10 full 실행의 웨이브 하나(약 300초) 중 60~90초는 오케스트레이터가 모듈 프롬프트 넷을 쓰는 데 갔고, 그렇게 쓴
// 프롬프트는 공통 규칙·담당 규칙·manifest를 빼고 경로만 줬다. 검증자 프롬프트처럼 대장이 파일로 만든다. 지시문의 정본은
// full 스킬의 `module-prompt.md`에 있는 `MODULE_PROMPT` 블록이다(2.30.0까지는 SKILL 본문에 있었다 — 오케스트레이터 문맥에 실릴 이유가 없어 옮겼다). preflight가 `run.start.modulePrompts: script`를 남긴 실행에만 만든다 — 그 표시가
// 없는 예전 기록에는 재료(scope.json·merge-base·HEAD)가 다 있다고 가정할 수 없다.

const promptPathOf = task => join(timing, `${run}.prompts`, `${task}.md`)
const diffPath = () => join(timing, `${run}.diff`)
/** 변경 의도 원문을 붙이는 작업 — 정확성 패스와 "문제를 맞게 잡았는가"를 보는 19 */
const INTENT_TASKS = new Set(['correctness', '19-intent'])

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/

const readOrFail = (path, what) => {
  try {
    return readTextFile(path)
  } catch (error) {
    throw new LedgerError(`${what}을(를) 읽지 못했다: ${path} — ${error.message}`)
  }
}

/**
 * diff를 뜰 저장소 — 대장을 부른 폴더(오케스트레이터의 작업 폴더)가 속한 저장소다.
 *
 * `run.start.repoRoot`는 경로가 아니라 root commit이다(contract `run.start` 필드 표). 2026-11-30 실행은 그 값을
 * `git -C`에 넘겨 `cannot change to '<sha>'`로 첫 디스패치가 멈췄고, 오케스트레이터가 diff를 손으로 떠 약 4분을 잃었다.
 * root commit은 "같은 저장소인가"를 대조하는 데만 쓴다 — 다른 저장소에서 부르면 엉뚱한 diff를 뜨지 않고 멈춘다.
 */
const diffRepo = start => {
  let top
  try {
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    throw new LedgerError(`diff를 뜰 저장소를 찾지 못했다 — 리뷰 대상 저장소 안에서 부른다(지금 폴더: ${process.cwd()}): ${String(error.stderr || error.message).trim()}`)
  }
  if (start.repoRoot && OBJECT_ID.test(String(start.repoRoot))) {
    const { root } = repoIdentity(top)
    if (root !== start.repoRoot) throw new LedgerError(`지금 폴더의 저장소(${top}, root commit ${root})가 이 실행의 대상(root commit ${start.repoRoot})과 다르다 — 리뷰 대상 저장소 안에서 부른다`)
  }
  return top
}

/** diff 파일 — 첫 디스패치 때 한 번 쓴다. preflight가 잰 merge-base와 HEAD로 뜬다(C-10). */
const ensureDiff = start => {
  const path = diffPath()
  if (!existsSync(path)) {
    if (!start.mergeBase || !start.head) throw new LedgerError('run.start에 mergeBase·head가 없다 — diff를 뜰 수 없다. preflight로 시작한 실행인지 본다')
    const repo = diffRepo(start)
    let bytes
    try {
      bytes = execFileSync('git', ['-C', repo, '-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', `${start.mergeBase}..${start.head}`], { maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      throw new LedgerError(`diff를 뜨지 못했다(${repo}): ${String(error.stderr || error.message).trim()} — 아무것도 내주지 않는다`)
    }
    mkdirSync(timing, { recursive: true })
    writeFileSync(path, bytes)
  }
  const text = readFileSync(path, 'utf8')
  return { path, lines: text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0, sha256: sha256(text) }
}

/**
 * 프롬프트의 재료 — 띄우기 **전에** 모으고 프롬프트 글까지 만든다. 하나라도 못 읽으면 시작을 기록하지 않고 멈춘다.
 * 프롬프트 없는 시도를 내주면 오케스트레이터가 다시 손으로 쓴다.
 */
const modulePromptTexts = ({ events, start, dispatch, byTask, reuse }) => {
  const rulesDir = rulesDirOf(start)
  const skill = markedBlock(readOrFail(MODULE_PROMPT_FILE, 'module-prompt.md'), MODULE_PROMPT_LABEL)
  if (skill.error) throw new LedgerError(`module-prompt.md: ${skill.error}`)
  const manifest = markedBlock(readOrFail(join(rulesDir, 'workflow-contract.md'), 'workflow-contract.md'), 'REVIEW_RESULT_CONTRACT_V1')
  if (manifest.error) throw new LedgerError(`workflow-contract.md: ${manifest.error}`)
  const instructions = moduleInstructions(skill.value, manifest.value)
  if (instructions.error) throw new LedgerError(instructions.error)
  let scope
  try {
    scope = readJsonFile(join(timing, `${run}.scope.json`))
  } catch (error) {
    throw new LedgerError(`scope.json을 읽지 못했다 — preflight가 쓰는 범위 파일이다: ${error.message}`)
  }
  const planned = events.filter(event => event?.phase === 'modules.planned').at(-1)
  const profile = typeof planned?.profile === 'string' && planned.profile.trim() ? planned.profile.trim() : null
  const intentPath = join(timing, `${run}.intent.md`)
  const intent = existsSync(intentPath) ? { text: readOrFail(intentPath, '의도 파일') } : { missing: true }
  const diff = ensureDiff(start)
  const commonRule = { name: '00-rule.md', text: readOrFail(join(rulesDir, '00-rule.md'), '00-rule.md') }
  // 05에 붙일 검색 결과 — 이 순간의 상태다. 결과 파일을 읽지 못하면 근거 없이 리뷰한다고 적는다
  let contextText = null
  if (reuse?.done && typeof reuse.done.out === 'string' && existsSync(reuse.done.out)) {
    try {
      contextText = readTextFile(reuse.done.out)
    } catch {
      contextText = null
    }
  }
  const reuseInfo = reuse?.required ? { state: reuse.state, status: reuse.status ?? null, reason: reuse.reason ?? (reuse.state === 'done' && !contextText && ['complete', 'partial'].includes(reuse.status) ? '결과 파일을 읽지 못했다' : undefined), contextText } : null
  const texts = new Map()
  for (const one of dispatch) {
    // 교정 시도는 `done`이 만든 교정 프롬프트를 쓴다 — 새로 만들지 않는다
    if (one.retryOf?.failureClass === 'malformed-output' && existsSync(retryPromptOf(promptPathOf(one.task)))) continue
    const name = `${one.task}.md`
    texts.set(one.task, buildModulePrompt({
      instructions: instructions.value, task: one.task, label: `${one.task}#${one.attempt}`, kind: byTask.get(one.task)?.kind, moduleId: one.task.slice(0, 2),
      ruleDoc: { name, text: readOrFail(join(rulesDir, name), name) }, commonRule,
      run: { runId: start.runId ?? run, mergeBase: start.mergeBase, head: start.head }, scope, diff, profile,
      intent: INTENT_TASKS.has(one.task) ? intent : null,
      reuse: one.task === REUSE_MODULE ? reuseInfo : null,
      language: start.language,
    }))
  }
  const advice = []
  if (!profile) advice.push('modules.planned에 profile이 없다 — 프롬프트에 프로젝트 프로파일이 "기록되지 않았다"로 나갔다. 3a(1)의 판정을 한 줄로 남긴다')
  if (intent.missing && dispatch.some(one => INTENT_TASKS.has(one.task))) advice.push('의도 파일이 없다(.timing/<run>.intent.md) — 정확성 패스·19-intent 프롬프트에 "모으지 않았다"로 나갔다. review-intent.mjs를 먼저 돌린다(3a(1b))')
  return { texts, advice }
}

const routedPath = () => flag('targets') ?? join(timing, `${run}.routed.json`)

const readRouted = ({ required }) => {
  const path = routedPath()
  if (!existsSync(path)) {
    if (required) throw new LedgerError(`검증 작업 목록이 없다: ${path} — prepare-verification.mjs --collect의 출력을 그 자리에 두거나 --targets로 준다`)
    return null
  }
  try {
    return readJsonFile(path)
  } catch (error) {
    throw new LedgerError(`${path}를 JSON으로 읽지 못했다: ${error.message}`)
  }
}

const validatorFor = start => {
  try {
    return loadVerdictValidator(rulesDirOf(start))
  } catch (error) {
    throw new LedgerError(error.message)
  }
}

const resultValidatorFor = start => {
  try {
    return loadResultValidator(rulesDirOf(start))
  } catch (error) {
    throw new LedgerError(error.message)
  }
}

/**
 * 이 시도의 프롬프트를 대장이 만드는가 — full의 모듈(`run.start.modulePrompts: script`)과 모든 검증 작업이다. 그 시도의
 * 교정 프롬프트도 대장이 만들고, 그러려면 받은 응답과 그 오류가 있어야 한다.
 */
const scriptOwnsPrompt = (start, stage) => stage === 'verify' || (stage === 'module' && start.modulePrompts === 'script')

/** routed 출력에서 검증 작업 하나를 찾는다 — 승격 작업까지. */
const verifyEntryOf = (routed, task) => {
  const direct = (routed?.verifierTasks ?? []).find(entry => entry.taskId === task)
  if (direct) return { task, kind: direct.route, prompt: direct.prompt, verdict: direct.verdict, candidateIds: direct.candidateIds }
  for (const [candidateId, promotion] of Object.entries(routed?.promotions ?? {})) {
    if (promotion.taskId === task) return { task, kind: 'promotion', prompt: promotion.prompt, verdict: promotion.verdict, candidateIds: [candidateId] }
  }
  return null
}

/**
 * 검증 단계의 계획. bundle이 받은 판정에서 `needs-context` 후보를 읽어 승격 작업을 더한다.
 *
 * 이 실행에서 교차검증을 시작하지 않았으면(`crossverify.start`가 없으면) 띄울 검증 작업이 없다.
 */
const verifyPlanOf = (events, start, { required }) => {
  const routed = readRouted({ required })
  if (!routed || verifyRoundStart(events) === -1) return { plan: [], routed }
  const validate = validatorFor(start)
  const fold = foldAttempts(events)
  const needs = new Map()
  for (const task of routed.verifierTasks ?? []) {
    if (task.route !== 'bundle' || !existsSync(task.verdict)) continue
    const { payload } = checkTaskVerdict(readFileSync(task.verdict, 'utf8'), task.candidateIds, validate)
    if (payload) needs.set(task.taskId, payload.verdicts.filter(verdict => verdict.disposition === 'needs-context').map(verdict => verdict.candidateId))
  }
  const plan = verifyPlan(routed, needs).map(entry => (
    !attemptsOf(fold, 'verify', entry.task).length && existsSync(entry.verdict) ? { ...entry, preexisting: true } : entry
  ))
  return { plan, routed }
}

// ------------------------------------------------------------------ 기록

// 검증 작업의 응답 자리는 라운드마다 다르다 — 검증을 다시 준비해 같은 작업이 다시 시도 1로 떠도, 앞 라운드의
// 늦은 응답이 새 시도의 자리에 쓰이지 않는다(PR #93 리뷰). 모듈 작업은 라운드가 없다.
const attemptPath = (task, attempt, round = null) => join(timing, `${run}.attempts`, ...(round ? [round] : []), `${task}.a${attempt}.json`)
const canonicalPath = (stage, entry) => (stage === 'module' ? join(timing, `${run}.${entry.task}.json`) : entry.verdict)
const retryPromptOf = prompt => prompt.replace(/\.md$/, '.retry.md')

const record = (phase, data) => {
  try {
    recordPhase(dir, run, phase, data)
  } catch (error) {
    throw new LedgerError(`${phase}를 기록하지 못했다 — 아무것도 내주지 않는다: ${String(error.stderr || error.message).trim()}`)
  }
}

/** 시도 하나를 끝낸다. 모듈은 `module.done`, 검증은 `verify.done`이다. */
const settle = (stage, task, attempt, fields) => {
  const { phase, data } = settleRecord(stage, task, attempt, fields)
  record(phase, data)
}

// ------------------------------------------------------------------ 출력

const minutes = sec => (sec === null || sec === undefined ? '?' : sec < 120 ? `${sec}초` : `${Math.round(sec / 60)}분`)

const budgetText = budget => {
  const parts = []
  parts.push(budget.maxTasks === null ? `호출 ${budget.used}개(한도 없음)` : `호출 ${budget.used}/${budget.maxTasks}`)
  if (budget.maxDurationSec !== null) parts.push(`시간 ${minutes(budget.maxDurationSec)} 중 남은 ${minutes(budget.remainingSec)}${budget.expired ? ' — 지났다' : ''}`)
  return parts.join(' · ')
}

const STATE_TEXT = { succeeded: '완료', running: '실행 중', queued: '대기', failed: '실패', unavailable: '결과 못 받음', cancelled: '취소' }

const stageSummary = (stage, states, halted) => {
  const count = state => states.filter(entry => entry.state === state).length
  const notRun = halted ? states.filter(entry => entry.state === 'queued') : []
  return {
    stage,
    tasks: states.length,
    counts: Object.fromEntries(Object.keys(STATE_TEXT).map(state => [state, count(state)])),
    running: states.filter(entry => entry.state === 'running').map(entry => ({
      task: entry.task, attempt: entry.attempt, startedAt: entry.startedAt, quietSec: entry.quietSec, stale: entry.stale,
      ...(entry.hostTaskId ? { hostTaskId: entry.hostTaskId } : {}),
    })),
    queued: states.filter(entry => entry.state === 'queued').map(entry => entry.task),
    notRun: notRun.map(entry => entry.task),
    ended: states.filter(entry => ['failed', 'unavailable', 'cancelled'].includes(entry.state)).map(entry => ({
      task: entry.task, state: entry.state, attempt: entry.attempt,
      ...(entry.failureClass !== undefined ? { failureClass: entry.failureClass } : {}),
      ...(entry.cancelReason !== undefined ? { cancelReason: entry.cancelReason } : {}),
    })),
    complete: states.every(entry => isTerminal(entry.state)) || (Boolean(halted) && !states.some(entry => entry.state === 'running')),
  }
}

const print = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)

// ------------------------------------------------------------------ next

const inferStage = (fold, task) => {
  const explicit = flag('stage')
  if (explicit !== undefined) {
    if (!STAGES.includes(explicit)) throw new LedgerError(`--stage는 ${STAGES.join(' 또는 ')}다`)
    return explicit
  }
  const found = STAGES.filter(stage => attemptsOf(fold, stage, task).length)
  if (found.length === 1) return found[0]
  if (!found.length) throw new LedgerError(`${task}는 이 실행에서 띄운 적이 없다 — next가 내준 이름과 시도 번호를 쓴다`, 3)
  throw new LedgerError(`${task}가 두 단계에 다 있다 — --stage로 정한다`)
}

const intFlag = (name, fallback) => {
  const raw = flag(name)
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new LedgerError(`--${name}는 양의 정수다 (받은 값: ${JSON.stringify(raw)})`)
  return Number(raw)
}

const next = () => {
  const stage = flag('stage')
  if (!STAGES.includes(stage)) throw new LedgerError(`next에는 --stage ${STAGES.join('|')}가 필요하다`)
  const inflight = intFlag('inflight', DEFAULT_INFLIGHT)
  return withLock(() => {
    const events = readEvents(sidecar)
    const start = startOf(events)
    const end = endState(events)
    if (end.ended) {
      throw new LedgerError(end.resumable
        ? '부분 보고로 닫은 실행이다(run.end) — 이어 가려면 review-tasks.mjs resume으로 새 구간을 먼저 연다'
        : '이미 끝난 실행이다(run.end가 있다) — 새 작업을 띄우지 않는다')
    }
    const { plan } = stage === 'module' ? { plan: modulePlan(events, start) } : verifyPlanOf(events, start, { required: true })
    const fold = foldAttempts(events)
    const now = Date.now()
    // 05는 기존 구현 검색이 풀릴 때까지(끝·유실·시간 초과) 띄우지 않는다(C-6C). 기다리는 동안 슬롯을 쓰지 않으므로
    // 다른 모듈은 그대로 나간다. 상태는 기록 검사와 같은 정의(`reuseState`)로 읽는다.
    const reuse = stage === 'module' ? reuseState(events, { now }) : null
    const hold = new Map(reuse?.required && !reuse.released && plan.some(entry => entry.task === REUSE_MODULE)
      ? [[REUSE_MODULE, { reason: `기존 구현 검색(${reuse.searchId ?? '계획 전'})을 기다린다 — 끝(reuse.done)이 오거나 ${reuse.deadline}이 지나면 풀린다`, state: reuse.state, until: reuse.deadline }]]
      : [])
    const decision = decideNext({ stage, plan, fold, events, now, inflight, hold })
    const host = hostCapabilities(start.host)
    const byTask = new Map(plan.map(entry => [entry.task, entry]))
    const runId = start.runId ?? run
    // full의 모듈 프롬프트는 기록하기 전에 만든다 — 재료를 못 읽으면 시작을 남기지 않고 멈춘다
    const prompts = stage === 'module' && start.workflow === 'full' && start.modulePrompts === 'script' && decision.dispatch.length
      ? modulePromptTexts({ events, start, dispatch: decision.dispatch, byTask, reuse })
      : null

    // 죽은 시도·취소·멈춤·디스패치의 시작과 끝·시도마다의 시작을 결정한 순서대로 남긴다. 디스패치의
    // 시작과 끝을 오케스트레이터가 남기던 때 끝이 빠진 실행이 있었고, 그 수치는 리포트에 손으로
    // 옮겨졌다(C-9).
    const round = stage === 'verify' ? verifyRoundOf(events) : null
    if (decision.dispatch.length) mkdirSync(join(timing, `${run}.attempts`, ...(round ? [round] : [])), { recursive: true })
    for (const { phase, data } of decisionRecords({ stage, decision, plan, fold, events, runId, inflight })) record(phase, data)
    // 05가 검색 때문에 처음 못 나간 때를 남긴다 — 슬롯과 호출이 남아 있어 잡아 두지 않았으면 나갔을 때(`ready`)다. 타임라인은
    // 05가 기다린 시간을 이 줄부터 잰다. 2.31.7까지는 첫 디스패치부터 쟀고, 2.31.8은 슬롯이 모두 찬 때부터 남겼다 — 둘 다
    // 앞 묶음이 끝나기 전에 검색이 풀려 기다리지 않은 05에도 「05 대기 47s」를 적었다(2026-12-21 실행, PR #126 리뷰).
    const reuseHeld = decision.held.find(entry => entry.task === REUSE_MODULE && entry.ready)
    const reuseStarted = events.some(event => event?.phase === 'module.start' && event.module === REUSE_MODULE)
    if (reuseHeld && !reuseStarted && !events.some(event => event?.phase === 'reuse.held')) {
      record('reuse.held', { module: REUSE_MODULE, searchId: reuse.searchId ?? null, state: reuseHeld.state, until: reuseHeld.until })
    }

    const claims = decision.dispatch.map(one => {
      const entry = byTask.get(one.task)
      const correction = one.retryOf?.failureClass === 'malformed-output'
      return {
        task: one.task,
        attempt: one.attempt,
        kind: entry.kind,
        label: `${one.task}#${one.attempt}`,
        claim: claimOf(runId, stage, one.task, one.attempt, round),
        resultPath: attemptPath(one.task, one.attempt, round),
        ...(stage === 'verify' ? { prompt: correction && existsSync(retryPromptOf(entry.prompt)) ? retryPromptOf(entry.prompt) : entry.prompt } : {}),
        ...(prompts ? { prompt: (() => {
          const path = promptPathOf(one.task)
          if (!prompts.texts.has(one.task)) return retryPromptOf(path)
          mkdirSync(dirname(path), { recursive: true })
          writeTextAtomic(path, prompts.texts.get(one.task))
          return path
        })() } : {}),
        ...(one.retryOf ? { retryOf: one.retryOf } : {}),
        ...(correction ? { correction: true } : {}),
        // 05에 넘길 검색 근거. 끝났으면 결과 파일, 실패·유실·시간 초과면 그 사유 — producer에게 검색이 미완료였다고 알린다
        ...(one.task === REUSE_MODULE && reuse?.required ? {
          reuse: {
            state: reuse.state, searchId: reuse.searchId, ...(reuse.status ? { status: reuse.status } : {}),
            context: typeof reuse.done?.out === 'string' ? reuse.done.out : null, ...(reuse.reason ? { reason: reuse.reason } : {}),
          },
        } : {}),
      }
    })

    const advice = [...(prompts?.advice ?? [])]
    if (claims.length && !host.perTaskNotification) {
      advice.push('이 호스트는 작업 하나가 끝나도 깨우지 않는다 — dispatch를 전부 한 번에 foreground 병렬로 부른다')
    }
    if (decision.cancel.length) {
      advice.push(host.cancel
        ? '시간 상한이 지났다 — cancelled의 작업을 호스트에서 멈춘다. 그 결과는 받지 않는다'
        : '시간 상한이 지났다 — 이 호스트는 작업을 멈추지 못한다. 그 결과는 받지 않는다')
    }
    if (decision.expire.length) advice.push('expired의 시도는 응답이 없어 끝냈다 — 그 결과가 나중에 와도 done이 받지 않는다')
    if (decision.held.length && !claims.length && !decision.running.length) {
      advice.push('남은 일은 기존 구현 검색을 기다리는 05뿐이다 — review-reuse.mjs wait로 검색이 풀리기를 기다린 뒤 next를 다시 부른다(review-tool --wait는 다른 도구까지 기다리므로 쓰지 않는다)')
    }
    return {
      code: 0,
      out: {
        stage,
        runId: start.runId ?? null,
        dispatch: claims,
        expired: decision.expire,
        cancelled: decision.cancel,
        running: decision.running.map(entry => ({ task: entry.task, attempt: entry.attempt, startedAt: entry.startedAt, quietSec: entry.quietSec, ...(entry.hostTaskId ? { hostTaskId: entry.hostTaskId } : {}) })),
        waiting: decision.waiting.map(entry => entry.task),
        held: decision.held,
        halted: decision.halt ?? decision.halted?.reason ?? null,
        complete: decision.complete,
        budget: decision.budget,
        host: { name: host.name, perTaskNotification: host.perTaskNotification, cancel: host.cancel },
        ...(advice.length ? { advice } : {}),
      },
    }
  })
}

// ------------------------------------------------------------------ bind

const bind = () => {
  const task = flag('task')
  const hostTask = flag('host-task')
  if (task === undefined || hostTask === undefined) throw new LedgerError('bind에는 --task, --attempt, --host-task가 필요하다')
  const attempt = intFlag('attempt')
  if (attempt === undefined) throw new LedgerError('bind에는 --attempt가 필요하다')
  return withLock(() => {
    const events = readEvents(sidecar)
    const fold = foldAttempts(events)
    const stage = inferStage(fold, task)
    const attempts = attemptsOf(fold, stage, task)
    const target = attempts.find(one => one.attempt === attempt)
    if (!target) throw new LedgerError(`${task}의 시도 ${attempt}는 띄운 적이 없다`, 3)
    if (target.settled) throw new LedgerError(`${task}의 시도 ${attempt}는 이미 끝났다 — 묶지 않는다`, 3)
    if (attempts.at(-1) !== target) throw new LedgerError(`${task}의 시도 ${attempts.at(-1).attempt}가 이미 떴다 — 시도 ${attempt}에 묶지 않는다`, 3)
    const owner = fold.hosts.get(hostTask)
    if (owner && owner !== target) throw new LedgerError(`호스트 작업 ${hostTask}는 이미 ${owner.task}의 시도 ${owner.attempt}에 묶였다`, 3)
    record('task.bind', { stage, task, attempt, taskId: hostTask })
    return { code: 0, out: { bound: { stage, task, attempt, hostTaskId: hostTask }, refreshed: Boolean(owner) } }
  })
}

// ------------------------------------------------------------------ done

const FAILURE_CLASSES = new Set([
  'no-start', 'task-not-found', 'inactivity-timeout', 'queue-expiry', 'empty-result',
  'skill-injection-invalid', 'malformed-output', 'provider-model-not-found', 'poll-timeout', 'unknown',
])

const done = () => {
  const status = flag('status')
  if (!['ok', 'failed'].includes(status)) throw new LedgerError('done에는 --status ok|failed가 필요하다')
  const failureClass = flag('failure-class')
  if (status === 'failed' && !FAILURE_CLASSES.has(failureClass)) {
    throw new LedgerError(`--status failed에는 --failure-class가 필요하다: ${[...FAILURE_CLASSES].join(', ')}`)
  }
  if (status === 'ok' && failureClass !== undefined) throw new LedgerError('--failure-class는 --status failed에만 준다')
  const hostTask = flag('host-task')
  const givenTask = flag('task')
  const givenAttempt = intFlag('attempt')
  if (hostTask === undefined && (givenTask === undefined || givenAttempt === undefined)) {
    throw new LedgerError('done에는 --host-task 또는 --task와 --attempt가 필요하다')
  }

  return withLock(() => {
    const events = readEvents(sidecar)
    const start = startOf(events)
    const fold = foldAttempts(events)
    const owner = hostTask === undefined ? null : fold.hosts.get(hostTask)
    // 이 실행에 묶이지 않은 호스트 작업이다. 다른 실행이나 앞 라운드가 띄운 작업의 늦은 응답일 수
    // 있으므로, 결과 파일을 찾기 전에 거절한다.
    if (hostTask !== undefined && !owner) {
      return { code: 3, out: { outcome: 'unknown', reason: `호스트 작업 ${hostTask}는 이 실행의 대장에 묶이지 않았다`, note: '받지 않았다 — 정해진 결과 자리에 쓰지 않았고 기록도 남기지 않았다' } }
    }
    const task = givenTask ?? owner?.task
    const stage = owner?.stage ?? (task === undefined ? undefined : inferStage(fold, task))
    const attempt = givenAttempt ?? owner?.attempt

    // 손으로 남긴 malformed-output에는 응답도 오류도 없어, 대장이 교정 프롬프트를 만들지 못하고 next가 최초 프롬프트를 다시
    // 냈다(PR #112 리뷰). 프롬프트를 대장이 만드는 시도는 응답을 받아 done이 직접 검사한다 — 그 경로가 교정 프롬프트를 만든다
    if (status === 'failed' && failureClass === 'malformed-output' && scriptOwnsPrompt(start, stage)) {
      return {
        code: 3,
        out: {
          outcome: 'refused', task, attempt,
          reason: '이 시도의 프롬프트는 대장이 만든다 — malformed-output을 손으로 남기지 않는다. 받은 응답을 한 글자도 고치지 않고 resultPath에 쓰고 --status ok로 넘기면, done이 계약(C-6A)과 언어를 검사해 어긴 점과 직전 응답을 붙인 교정 프롬프트를 만든다',
          note: '받지 않았다 — 기록을 남기지 않았다',
        },
      }
    }

    let text
    if (status === 'ok') {
      const round = stage === 'verify' ? verifyRoundOf(events) : null
      const path = flag('result') ?? (task !== undefined && attempt !== undefined ? attemptPath(task, attempt, round) : undefined)
      if (path === undefined || !existsSync(path)) {
        throw new LedgerError(`받은 결과 파일이 없다: ${path ?? '(경로를 정할 수 없다)'} — 호스트가 돌려준 응답을 next가 준 resultPath에 그대로 쓰거나 --result로 준다`)
      }
      // BOM은 내용이 아니라 인코딩이다. 남겨 두면 JSON으로 읽히지 않는다(PowerShell 5.1은 BOM을 붙이고, Out-File은 UTF-16으로 쓴다).
      text = readTextFile(path)
    }
    const decision = settleDecision({
      fold, stage, task, attempt, hostTaskId: hostTask, status, resultSha256: text === undefined ? undefined : sha256(text),
    })
    if (decision.verdict === 'duplicate') {
      return { code: 0, out: { outcome: 'duplicate', task: decision.record.task, attempt: decision.record.attempt, note: '이미 받은 끝이다 — 다시 기록하지 않았다' } }
    }
    if (decision.verdict !== 'accept') {
      return { code: 3, out: { outcome: decision.verdict, ...(decision.record ? { task: decision.record.task, attempt: decision.record.attempt } : {}), reason: decision.reason, note: '받지 않았다 — 정해진 결과 자리에 쓰지 않았고 기록도 남기지 않았다' } }
    }
    const target = decision.record
    const hostTaskId = hostTask ?? target.hostTaskId ?? undefined
    const note = flag('note')

    if (status === 'failed') {
      settle(target.stage, target.task, target.attempt, { status: 'failed', failureClass, taskId: hostTaskId, note })
      return { code: 0, out: { outcome: 'recorded', task: target.task, attempt: target.attempt, status, failureClass } }
    }

    if (!target.boundTaskId || target.boundTaskId !== hostTaskId) {
      return { code: 3, out: { outcome: 'unbound', task: target.task, attempt: target.attempt,
        reason: 'task.bind로 실제 호스트 작업 ID를 먼저 연결해야 성공 결과를 받는다. 리뷰 에이전트가 없으면 cancel --all --reason agent-unavailable로 멈춘다',
        note: '결과 파일을 정본으로 복사하지 않았고 성공 기록도 남기지 않았다' } }
    }

    const sha = sha256(text)
    // 이 시도까지 쓴 횟수. 취소된 시도는 세지 않는다(C-12) — 교정 차례가 남았는지가 여기서 갈린다.
    const spent = attemptsOf(fold, target.stage, target.task).filter(one => one.settled?.failureClass !== 'cancelled').length
    const retryLeft = spent < MAX_ATTEMPTS
    let entry = { task: target.task }
    let problems = null
    let retryPrompt
    if (target.stage === 'module') {
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        problems = [`JSON으로 읽지 못했다: ${error.message} — 코드펜스나 서문 없이 JSON 객체 하나만 돌려준다`]
      }
      // 계약(C-6A)을 어긴 결과는 받지 않는다 — 프롬프트를 대장이 만드는 실행만 본다. 그 실행의 오케스트레이터는 교정
      // 프롬프트를 쓰지 않으므로, 어긴 점을 찾는 것도 여기서 한다(PR #112 리뷰). 한국어가 아닌 지적도 받지 않는다(00-rule,
      // run.start.language). 둘 다 교정 시도로 다시 받고, 한 번에 고치게 함께 알린다
      if (!problems) {
        const contract = start.modulePrompts === 'script'
          ? resultValidatorFor(start)(parsed).map(error => `${error.code}: ${error.message}`)
          : []
        const language = resultLanguageProblems(parsed, { language: start.language })
        if (contract.length || language.length) problems = [...contract, ...language]
      }
      // 대장이 프롬프트를 만든 실행(full)이면 교정 프롬프트도 만든다 — 원래 지시에 오류와 직전 응답을 붙인 것이다.
      // 오케스트레이터가 교정을 쓰면 지시를 다시 쓰는 자리가 돌아온다
      const original = promptPathOf(target.task)
      if (problems && retryLeft && start.modulePrompts === 'script' && existsSync(original)) {
        retryPrompt = retryPromptOf(original)
        // 원래 프롬프트 뒤에 더 붙으므로 첫 줄의 줄 수를 다시 센다
        writeFileSync(retryPrompt, withReadNotice(buildRetryPrompt(readFileSync(original, 'utf8'), problems, text, { kind: 'result' })), 'utf8')
      }
    } else {
      const routed = readRouted({ required: true })
      entry = verifyEntryOf(routed, target.task)
      if (!entry) throw new LedgerError(`${target.task}는 routed 출력의 검증 작업이 아니다: ${routedPath()}`)
      const checked = checkTaskVerdict(text, entry.candidateIds, validatorFor(start))
      problems = checked.problems ?? null
      if (problems && retryLeft && existsSync(entry.prompt)) {
        // 교정 프롬프트는 원래 지시에 오류 목록과 직전 응답을 붙인 것이다. tally-verdicts.mjs
        // --validate와 같은 함수로 만든다 — 교정을 오케스트레이터가 쓰면 판정을 그가 쓴 것이 된다.
        retryPrompt = retryPromptOf(entry.prompt)
        writeFileSync(retryPrompt, buildRetryPrompt(readFileSync(entry.prompt, 'utf8'), problems, text), 'utf8')
      }
    }
    if (problems) {
      settle(target.stage, target.task, target.attempt, {
        status: 'failed', failureClass: 'malformed-output', taskId: hostTaskId, resultSha256: sha,
        note: note ?? `받은 결과가 계약에 맞지 않는다: ${problems[0].slice(0, 200)}`,
      })
      return {
        code: 1,
        out: {
          outcome: 'rejected', task: target.task, attempt: target.attempt, problems,
          ...(retryPrompt ? { retryPrompt } : {}),
          note: retryLeft
            ? '실패(malformed-output)로 기록했다. next가 교정 시도를 내준다'
            : '실패(malformed-output)로 기록했다. 시도를 다 썼다 — 이 작업은 끝났다',
        },
      }
    }
    const destination = canonicalPath(target.stage, entry)
    mkdirSync(dirname(destination), { recursive: true })
    writeTextAtomic(destination, text)
    let findings
    if (target.stage === 'module') {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed?.findings)) findings = parsed.findings.length
    }
    settle(target.stage, target.task, target.attempt, { status: 'ok', taskId: hostTaskId, resultSha256: sha, findings, note })
    return { code: 0, out: { outcome: 'accepted', task: target.task, attempt: target.attempt, wrote: destination } }
  })
}

// ------------------------------------------------------------------ collect

/** `T#N=값,T#N=값` → [{ task, attempt, value }]. 값이 없는 항목(`T#N`)은 value가 undefined다. */
const parseItems = (text, name) => (text ?? '').split(',').map(one => one.trim()).filter(Boolean).map(one => {
  const match = /^(.+)#(\d+)(?:=(.+))?$/.exec(one)
  if (!match) throw new LedgerError(`--${name}의 항목 ${JSON.stringify(one)}을 읽지 못했다 — <task>#<attempt>=<값> 꼴로, 쉼표로 잇는다`)
  return { task: match[1], attempt: Number(match[2]), value: match[3] }
})

/**
 * 한 묶음을 받는다 — 항목마다 bind · done을 하고, 끝에 next를 한 번 부른다.
 *
 * 각 단계는 이 스크립트를 따로 띄워 돌린다. bind · done · next가 저마다 잠금을 잡고 기록을 다시 읽으므로, 한 프로세스
 * 안에서 이어 부르는 것보다 따로 부른 것과 정확히 같은 기록이 남는다. 한 항목이 거부(종료 코드 1 · 3)돼도 나머지를
 * 받고 next를 부른다 — 거부는 교정 차례로 이어지는 정상 경로다. 사용법 · 읽기 실패(종료 코드 2)가 하나라도 있으면
 * next를 부르지 않는다. 고친 뒤 같은 명령을 다시 부르면 이미 받은 항목은 `duplicate`로 지나간다.
 */
const collect = () => {
  const stage = flag('stage')
  if (!STAGES.includes(stage)) throw new LedgerError(`collect에는 --stage ${STAGES.join('|')}가 필요하다`)
  const ok = parseItems(flag('items'), 'items')
  const failed = parseItems(flag('failed'), 'failed')
  for (const one of failed) {
    if (!FAILURE_CLASSES.has(one.value)) throw new LedgerError(`--failed의 ${one.task}#${one.attempt}에는 실패 클래스가 필요하다: ${[...FAILURE_CLASSES].join(', ')}`)
  }
  const self = (...args) => {
    const out = spawnSync(process.execPath, [process.argv[1], ...args, '--dir', dir, '--run', run], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    let parsed = null
    try {
      parsed = out.stdout ? JSON.parse(out.stdout) : null
    } catch {
      parsed = null
    }
    return { code: out.status ?? 2, parsed, message: (out.stderr || '').trim() }
  }
  const pass = [...(flag('rules') ? ['--rules', flag('rules')] : []), ...(flag('targets') ? ['--targets', flag('targets')] : [])]
  const collected = []
  let broken = false
  for (const one of ok) {
    const attemptArgs = ['--task', one.task, '--attempt', String(one.attempt)]
    const item = { task: one.task, attempt: one.attempt }
    if (one.value !== undefined) {
      const bound = self('bind', ...attemptArgs, '--host-task', one.value)
      // 이미 끝난 시도에 다시 묶으려 한 것(종료 코드 3)은 done이 `duplicate`나 `late`로 답한다 — 여기서 멈추지 않는다
      if (bound.code !== 0) item.bind = bound.message || `종료 코드 ${bound.code}`
      if (bound.code === 2) {
        broken = true
        collected.push({ ...item, outcome: 'error' })
        continue
      }
    }
    const settled = self('done', ...attemptArgs, '--status', 'ok', ...pass)
    if (settled.code === 2 || !settled.parsed) {
      broken = true
      collected.push({ ...item, outcome: 'error', message: settled.message || `종료 코드 ${settled.code}` })
      continue
    }
    collected.push({ ...item, ...settled.parsed })
  }
  for (const one of failed) {
    const settled = self('done', '--task', one.task, '--attempt', String(one.attempt), '--status', 'failed', '--failure-class', one.value, ...pass)
    if (settled.code === 2 || !settled.parsed) {
      broken = true
      collected.push({ task: one.task, attempt: one.attempt, outcome: 'error', message: settled.message || `종료 코드 ${settled.code}` })
      continue
    }
    collected.push({ task: one.task, attempt: one.attempt, ...settled.parsed })
  }
  if (broken) {
    return { code: 2, out: { collected, next: null, note: '받지 못한 항목이 있어 next를 부르지 않았다 — message대로 고쳐 같은 명령을 다시 부른다. 이미 받은 항목은 duplicate로 지나간다' } }
  }
  const upcoming = self('next', '--stage', stage, ...pass, ...(flag('inflight') ? ['--inflight', flag('inflight')] : []))
  if (upcoming.code !== 0 || !upcoming.parsed) {
    return { code: upcoming.code || 2, out: { collected, next: upcoming.parsed, message: upcoming.message || `next가 종료 코드 ${upcoming.code}로 끝났다` } }
  }
  return { code: 0, out: { collected, next: upcoming.parsed } }
}

// ------------------------------------------------------------------ cancel

const cancel = () => {
  const reason = flag('reason')
  if (!MANUAL_CANCEL_REASONS.includes(reason)) {
    throw new LedgerError(`cancel의 --reason은 ${MANUAL_CANCEL_REASONS.join(' 또는 ')}다 — ${CANCEL_REASONS.filter(one => !MANUAL_CANCEL_REASONS.includes(one)).join(', ')}는 next가 정한다`)
  }
  const task = flag('task')
  const all = switches.has('all')
  if (Boolean(task) === all) throw new LedgerError('cancel에는 --task <이름> 또는 --all 중 하나를 준다')
  return withLock(() => {
    const events = readEvents(sidecar)
    const fold = foldAttempts(events)
    const cancelled = []
    for (const [key, attempts] of fold.tasks) {
      const [stage, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
      if (!all && name !== task) continue
      const last = [...attempts.values()].sort((left, right) => left.attempt - right.attempt).at(-1)
      if (!last || last.settled) continue
      settle(stage, name, last.attempt, { status: 'failed', failureClass: 'cancelled', cancelReason: reason, taskId: last.hostTaskId ?? undefined })
      cancelled.push({ stage, task: name, attempt: last.attempt, ...(last.hostTaskId ? { hostTaskId: last.hostTaskId } : {}) })
    }
    if (all && !haltOf(events)) record('dispatch.halt', { reason, running: 0 })
    if (!all && !cancelled.length) throw new LedgerError(`${task}에는 돌고 있는 시도가 없다`, 3)
    const host = hostCapabilities(startOf(events).host)
    return {
      code: 0,
      out: {
        cancelled,
        halted: all,
        note: host.cancel ? '호스트에서 이 작업들을 멈춘다. 그 결과는 받지 않는다' : '이 호스트는 작업을 멈추지 못한다 — 그 결과를 받지 않을 뿐이다',
      },
    }
  })
}

// ------------------------------------------------------------------ status

const statusOf = events => {
  const start = startOf(events)
  const now = Date.now()
  const budget = budgetOf(events, now)
  const halt = haltOf(events)
  const host = hostCapabilities(start.host)
  const fold = foldAttempts(events)
  const clock = { now, staleAfterSec: budget.staleAfterSec, segmentStartedAt: segmentOf(events).startedAt }
  const stages = {}
  if (events.some(event => event?.phase === 'modules.planned')) {
    const plan = modulePlan(events, start)
    stages.module = stageSummary('module', planStates({ stage: 'module', plan, fold, ...clock }), halt)
  }
  const { plan: verify } = verifyPlanOf(events, start, { required: false })
  if (verify.length) stages.verify = stageSummary('verify', planStates({ stage: 'verify', plan: verify, fold, ...clock }), halt)
  return {
    run,
    runId: start.runId ?? null,
    ...(({ ended, resumable }) => ({ ended, resumable }))(endState(events)),
    budget,
    halted: halt ? { reason: halt.reason, at: halt.at } : null,
    host: { ...host, durationScope: durationLimitScope(host) },
    stages,
  }
}

const statusText = status => {
  const lines = [`작업 대장 — ${status.run}${status.runId ? ` (실행 ID ${status.runId})` : ''}${status.ended ? (status.resumable ? ' · 부분 보고로 닫은 실행(이어 갈 수 있다)' : ' · 끝난 실행') : ''}`]
  lines.push(`한도      ${budgetText(status.budget)} · 응답 없이 ${minutes(status.budget.staleAfterSec)}이 지나면 죽은 시도로 본다`)
  lines.push(`호스트    ${status.host.name}${status.host.known ? '' : ' (알려지지 않은 호스트)'} — ${status.host.durationScope}`)
  if (status.halted) lines.push(`멈춤      ${status.halted.reason} (${status.halted.at}) — 띄우지 못한 작업은 미검토 범위로 남는다`)
  for (const stage of STAGES) {
    const summary = status.stages[stage]
    const label = stage === 'module' ? '모듈' : '검증'
    if (!summary) {
      lines.push(`${label}      ${stage === 'module' ? 'modules.planned가 아직 없다' : '교차검증을 시작하지 않았다'}`)
      continue
    }
    lines.push(`${label}      ${summary.tasks}개 — ${Object.entries(STATE_TEXT).map(([state, text]) => `${text} ${summary.counts[state]}`).join(' · ')}`)
    for (const one of summary.running) {
      lines.push(`          실행 중 ${one.task}#${one.attempt}${one.hostTaskId ? ` (호스트 ${one.hostTaskId})` : ''} — ${minutes(one.quietSec)}째 소식 없음${one.stale ? ' · 죽은 것으로 볼 시간이 지났다(다음 next가 끝낸다)' : ''}`)
    }
    if (summary.notRun.length) lines.push(`          멈춰서 띄우지 못함: ${summary.notRun.join(', ')}`)
    for (const one of summary.ended) {
      lines.push(`          ${STATE_TEXT[one.state]} ${one.task} (시도 ${one.attempt}${one.failureClass ? ` · ${one.failureClass}` : ''}${one.cancelReason ? ` · ${one.cancelReason}` : ''})`)
    }
  }
  const pending = STAGES.find(stage => status.stages[stage] && !status.stages[stage].complete)
  lines.push(status.ended
    ? (status.resumable ? '다음      더 돌리려면 review-tasks.mjs resume — 멈춰서 띄우지 못한 작업이 이어서 뜬다' : '다음      없음 — 끝난 실행이다')
    : pending
      ? `다음      review-tasks.mjs next --stage ${pending}`
      : '다음      띄울 작업이 없다 — 다음 단계(수집·집계·렌더)로 간다')
  return lines.join('\n')
}

const status = () => {
  const events = readEvents(sidecar)
  const value = statusOf(events)
  if (switches.has('json')) return { code: 0, out: value }
  return { code: 0, text: statusText(value) }
}

// ------------------------------------------------------------------ resume

/**
 * 이어 가기 전에 대상이 그대로인지 본다.
 *
 * HEAD나 작업 트리가 바뀌었으면 이 실행을 이어 가지 않는다. 앞에서 받은 결과는 바뀌기 전의 코드에
 * 대한 것이고, 이어서 받는 결과는 바뀐 코드에 대한 것이라 한 리포트에 섞으면 어느 시점의 리뷰인지
 * 말할 수 없다. 새 실행으로 시작하고, preflight의 `--continues`로 앞 실행을 가리킨다.
 *
 * 한도에 닿아 멈춘 실행이거나 새 한도를 줬을 때만 새 구간(`run.resume`)을 연다. 압축 뒤에 다시
 * 들어온 것만으로 구간을 열면 한도가 매번 처음부터 다시 잰다.
 */
const resume = () => {
  const repo = flag('repo') ?? process.cwd()
  return withLock(() => {
    const events = readEvents(sidecar)
    const start = startOf(events)
    const end = endState(events)
    if (end.ended && !end.resumable) throw new LedgerError('정상으로 끝난 실행이다 — 이어 가지 않는다. 새로 리뷰하려면 새 --run으로 preflight부터 시작한다')
    // 대상 기록이 없으면 그대로인지 확인할 수 없다. 확인하지 못한 것을 "그대로다"로 읽지 않는다.
    if (start.head === undefined || start.worktree === undefined) {
      throw new LedgerError('run.start에 HEAD·작업 트리 기록이 없다(2.16.0 이전 preflight) — 대상이 그대로인지 확인할 수 없어 이어 가지 않는다. 새 --run으로 preflight부터 시작한다', 3)
    }
    let current
    try {
      current = currentTarget(repo, { exclude: runOutputs(resolve(dir), run) })
    } catch (error) {
      throw new LedgerError(`리뷰 대상의 지금 상태를 읽지 못했다(--repo ${repo}): ${String(error.stderr || error.message).trim()}`)
    }
    const drift = ['head', 'worktree'].filter(field => current[field] !== start[field])
    if (drift.length) {
      return {
        code: 3,
        text: [
          `대상이 바뀌었다 — 이 실행(${start.runId ?? run})을 이어 가지 않는다.`,
          ...drift.map(field => `  ${field}: ${start[field]} → ${current[field]}`),
          '앞에서 받은 결과는 바뀌기 전의 코드에 대한 것이다. 새 --run 이름으로 preflight를 다시 돌리고',
          `\`--continues ${start.runId ?? run}\`를 준다.`,
        ].join('\n'),
      }
    }
    const segment = segmentOf(events)
    const halted = haltOf(events)
    // 아직 멈춘 기록은 없어도 한도를 이미 다 썼으면 이어 갈 구간이 없다 — 다음 next가 바로 멈춘다.
    const budget = budgetOf(events, Date.now())
    const spentOut = budget.expired || budget.exhausted
    const given = ['max-tasks', 'max-duration', 'stale-after'].filter(name => flag(name) !== undefined)
    let opened = false
    // 부분 보고로 닫은 실행은 언제나 새 구간을 연다 — run.end 뒤에 이어 쓰는 첫 줄이 run.resume이어야 한다.
    if (end.ended || halted || spentOut || given.length) {
      const read = (name, parse, fallback) => {
        const raw = flag(name)
        if (raw === undefined) return fallback
        const value = parse(raw)
        if (value === null) throw new LedgerError(`--${name}를 읽지 못했다: ${JSON.stringify(raw)}`)
        return value
      }
      const positiveInt = raw => (/^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : null)
      const fields = {
        maxTasks: read('max-tasks', positiveInt, segment.maxTasks),
        maxDurationSec: read('max-duration', parseDuration, segment.maxDurationSec),
        staleAfterSec: read('stale-after', parseDuration, segment.staleAfterSec),
        head: current.head,
        worktree: current.worktree,
      }
      record('run.resume', Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)))
      opened = true
    }
    const value = statusOf(readEvents(sidecar))
    return {
      code: 0,
      text: [
        opened
          ? `새 한도 구간을 열었다${halted ? ` — 앞 구간은 ${halted.reason}로 멈췄다` : spentOut ? ' — 앞 구간의 한도를 다 썼다' : ''}. 대상은 그대로다.`
          : '대상은 그대로다. 같은 구간을 이어 간다.',
        statusText(value),
      ].join('\n'),
    }
  })
}

// ------------------------------------------------------------------ main

const handlers = { next, bind, done, collect, cancel, status, resume }
let result
try {
  result = handlers[command]()
} catch (error) {
  if (error instanceof LedgerError) fail(error.message, error.code)
  throw error
}
if (result.text !== undefined) process.stdout.write(`${result.text}\n`)
else print(result.out)
process.exit(result.code)
