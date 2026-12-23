#!/usr/bin/env node
// 리뷰가 스스로 "지금 어디를 지나고 있는지"를 한 줄씩 남긴다.
//
// 왜 리포트가 아니라 사이드카인가: 리포트 안에 타임라인을 쓰면 **렌더 단계가
// 죽는 순간 타임라인도 같이 사라진다** — 정확히 알고 싶은 그 순간에. 실제로
// 2026-06부터 3개월간 "30분 걸리고 파일이 생성되지 않음"이 반복됐는데, 어느
// 단계에서 멈췄는지 아무 데도 남지 않아 매번 처음부터 추측했다.
//
// 왜 모델이 직접 쓰지 않는가: 모델에게는 시계가 없다. 타임스탬프를 문장으로
// 적게 하면 그것은 측정이 아니라 기억이다. 이 스크립트가 시각을 만들고,
// 경과 시간도 여기서 계산한다 — 리포트의 산술을 모델이 눈으로 세지 않는다는
// 이 저장소의 원칙과 같은 이유다.
//
// Usage — 값을 넘기는 길이 셋이다. 셸을 가리지 않는 --set을 먼저 쓴다.
//
//   review-timeline.mjs --dir review-reports --run <리포트 basename> --phase render.start --set findings=47
//   review-timeline.mjs --dir ... --run ... --phase dispatch.end --data-file payload.json
//   review-timeline.mjs --dir ... --run ... --phase render.start --data '{"findings":47}'
//   review-timeline.mjs --dir ... --run ... --summary [--out <경로>]   --out이면 표를 그 파일에 UTF-8로 쓴다
//   review-timeline.mjs --dir ... --run ... --check     종료 직전, 기록 자체를 검사
//
// --set은 따옴표도 중괄호도 쓰지 않는다. PowerShell에서 --data의 JSON이 두 번
// 깨져 기록을 잃은 뒤에 추가했다 — 자세한 사정은 아래 data 블록 주석에 있다.
//
// 파일은 `<dir>/.timing/<run>.jsonl`이고 **append 전용**이다. 이미 쓴 줄은
// 고치지 않는다 — 고치면 죽은 실행의 마지막 줄이 무엇이었는지 믿을 수 없다.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'

import { writeOutFile } from './lib/atomic-write.mjs'
import { withFileLock } from './lib/file-lock.mjs'
import { TOOL_COMPARISON_TREES, TOOL_UNCOMPARED_REASONS } from './lib/flow-steps.mjs'
import { hostCapabilities } from './lib/hosts.mjs'
import { readJsonFile, readTextFile } from './lib/read-text.mjs'
import { REUSE_MODULE, REUSE_STATUSES, reuseState, reuseStateBefore } from './lib/reuse-state.mjs'
import { moduleOutcomes } from './lib/run-record.mjs'
import { recomputedVerdict } from './lib/report-parts.mjs'
import { CANCEL_REASONS, HALT_REASONS, STAGES, endState, haltOf, resultBindingProblems } from './lib/task-ledger.mjs'
import { runNameProblem } from './lib/run-name.mjs'
import { changedSince, currentTarget, repoIdentity, runOutputs, startEntriesOf } from './lib/run-identity.mjs'

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  if (at === -1) return fallback
  const value = process.argv[at + 1]
  if (value === undefined || value.startsWith('--')) die(`--${name} needs a value`)
  return value
}
const has = name => process.argv.includes(`--${name}`)

// 같은 플래그를 여러 번 받는다. flag()는 첫 값만 읽으므로 --set에는 쓸 수 없다.
const flagAll = name => process.argv
  .map((arg, at) => (arg === `--${name}` ? process.argv[at + 1] : null))
  .filter(value => value !== null && value !== undefined && !value.startsWith('--'))

/**
 * 소비되지 않은 인자를 거부한다.
 *
 * 값에 공백이 있으면 셸이 거기서 쪼갠다 — PowerShell에서 `--set note=검토 완료`는
 * `["--set", "note=검토", "완료"]`가 되고, 남은 `완료`는 어디에도 안 쓰인다.
 * 그것을 조용히 무시하면 **잘린 값이 기록되고 아무도 모른다.** 기록을 남기는
 * 도구에서 가장 나쁜 실패 방식이라, 인용을 잊었으면 시끄럽게 실패시킨다.
 */
const VALUE_FLAGS = new Set(['dir', 'run', 'phase', 'data', 'data-file', 'set', 'out'])
const BOOL_FLAGS = new Set(['summary', 'check', 'before-end'])
{
  const argv = process.argv.slice(2)
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    if (!arg.startsWith('--')) {
      die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싸라`)
    }
    const name = arg.slice(2)
    if (BOOL_FLAGS.has(name)) continue
    if (!VALUE_FLAGS.has(name)) die(`unknown flag ${arg}`)
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) die(`${arg} needs a value`)
    at += 1
  }
}

if (has('before-end') && !has('check')) die('--before-end는 --check와 함께 쓴다 — run.end를 남기기 전에 기록을 검사하는 모드다')
if (has('out') && !has('summary')) die('--out은 --summary와 함께 쓴다 — 리포트에 붙일 표를 파일로 받는 자리다')

const dir = flag('dir', 'review-reports')
const run = flag('run')
if (!run) die('usage: review-timeline.mjs --dir <reports-dir> --run <basename> --phase <name> [--data <json>]')
// 경로 구분자가 들어오면 파일이 엉뚱한 데 생긴다. 리포트 basename만 받는다. 읽기만 하는
// `--check`·`--summary`는 이미 `.md`가 붙은 채 남은 기록도 읽어야 하므로 그 검사를 빼고 본다.
{
  const runProblem = runNameProblem(run, { writing: !has('check') && !has('summary') })
  if (runProblem) die(runProblem)
}

const timingDir = join(dir, '.timing')
const path = join(timingDir, `${run}.jsonl`)

/** 이미 쓴 줄을 읽는다. 깨진 줄은 세지 않되 조용히 버리지도 않는다. */
/** 받침이 있으면 `이`, 없으면 `가` — "기존 구현 검색이", "모듈 4개가" */
const subjectParticle = word => {
  // 끝의 닫는 괄호·따옴표는 건너뛰고 마지막 글자로 고른다 — "계획 작성(등록 → 시작)" 뒤에는 "가"가 아니라 "이"다.
  const text = String(word).replace(/[)\]}'"`\s]+$/u, '')
  const code = text.charCodeAt(text.length - 1) - 0xac00
  return code >= 0 && code < 11172 && code % 28 !== 0 ? '이' : '가'
}

const readLines = () => {
  if (!existsSync(path)) return { events: [], malformed: 0 }
  const events = []
  let malformed = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      malformed += 1
    }
  }
  return { events, malformed }
}

/**
 * 닫힌 phase 목록과 payload 계약. C-9의 표가 정본이고 여기가 그 표의 실행판이다.
 *
 * 왜 스크립트가 이름을 검사하는가: 표에 "아래 이름만 쓴다"고 적어 두어도, 한
 * 실행이 `verification.prepared`·`final.audit`·`report.saved`를 자체로 지어 쓰고
 * `render.start`·`render.wrote`를 남기지 않았다. 그 실행은 완주해서 드러나지
 * 않았지만, 문서를 쓰다 죽었다면 마지막 줄이 `synthesis.end`로 남아 "synthesis에서
 * 멈췄다"로 오독됐을 것이다. **읽는 쪽이 알던 이름을 못 찾았을 때 그것이 "안
 * 일어났다"인지 "다르게 불렀다"인지 구분할 수 없다**는 것이 이 검사의 이유다.
 *
 * `required`는 없으면 **경고**다. 줄을 거부하면 그 단계의 기록이 통째로 사라지는데,
 * 필드 하나 빠진 기록이 없는 기록보다 낫다. `structured`는 **거부**다 — 중첩 값을
 * `--set` 한 값으로 밀어 넣으면 `counts=total=5,verify=2`가 문자열 하나로 남아
 * 집계가 불가능해지고, 그것이 조용히 통과하면 아무도 고치지 않는다.
 *
 * `tool.start`가 `script.start`와 같은 이유로 있다. 한 실행이 lint·typecheck·test·
 * targeted-test 넷을 돌리고 `tool.done` 넷을 **같은 초에** 찍었다 — 앞 단계와의
 * 간격은 442초였고, 그 442초가 넷 중 어느 도구의 것인지 기록 어디에도 없었다.
 * 끝만 남기면 여러 개를 연달아 돌린 구간이 통째로 하나의 이름 없는 덩어리가 된다.
 */
const PHASES = new Map([
  // `runId`부터는 무엇을 리뷰했는지다(`lib/run-identity.mjs`). 결과 스냅숏이 이 줄에서
  // 대상을 읽으므로, preflight가 쓴 기록만 스냅숏을 만들 수 있다.
  // `baseAhead`부터 셋은 base가 merge-base 뒤로 앞서 나간 정도와 겹친 파일, `dependencyFiles`는 이 변경이 바꾼
  // 의존성 매니페스트다 — 도구 실패를 이 변경의 것으로 읽어도 되는지를 가르는 값이다(C-6).
  ['run.start', {
    required: ['host', 'rules', 'version', 'branch', 'changedFiles'],
    structured: ['baseOverlap', 'dependencyFiles'],
    allowed: ['candidates', 'workflow', 'mergeBase', 'os', 'runId', 'base', 'baseSource', 'prNumber', 'prBase', 'head', 'worktree', 'dirtyFiles', 'repo', 'repoRoot', 'repoPath', 'rulesDigest', 'correctness',
      'maxTasks', 'maxDurationSec', 'staleAfterSec', 'continues', 'verify', 'previousSnapshot', 'previousRunId', 'previousSha256', 'baseAhead', 'baseOverlapCount',
      // `baseHead`: 기준 ref의 끝 commit(정한 순간). `reuseSearch`: full이 기존 구현 검색을 예정했는지(C-6C).
      // `language`: 사용자가 정한 리뷰 언어(정하지 않으면 없다 — 한국어)
      // `toolRun`: full이 lint·typecheck·test를 기본으로 돌리는지(C-6) — 있으면 `--check`가 돌린 도구나 건너뛴 이유를 묻는다
      // `modulePrompts`: full의 모듈 프롬프트를 작업 대장이 파일로 만드는지(`script`)
      // `model`: 오케스트레이터가 스스로 밝힌 모델 ID(알 때만). 리뷰어 sub-agent의 모델은 아니다
      'baseHead', 'reuseSearch', 'language', 'resultBinding', 'toolRun', 'modulePrompts', 'model'],
  }],
  // 한도에 닿아 멈춘 실행을 이어 갈 때 새 한도 구간을 연다(C-12). 대상이 그대로인지 확인한 값을 함께 남긴다.
  ['run.resume', { required: [], structured: [], allowed: ['maxTasks', 'maxDurationSec', 'staleAfterSec', 'head', 'worktree'] }],
  // `outside`: React 규칙이 다루지 않는 언어의 파일 수(C-5) — 이 필드가 없는 기록은 가르지 않은 예전 실행이다.
  // `otherApps`: 그중 다른 언어 앱 아래 파일을 앱마다 센 것
  ['scope.done', { required: ['files', 'excluded'], structured: ['otherApps'], allowed: ['outside'] }],
  // 기존 구현 검색(C-6C). 디스패치와 함께 돌므로 `script.*`를 쓰지 않는다 — `--check`가 `script.done`의 수를 검증
  // 집계로, `script.*`를 디스패치 뒤 단계로 읽는다. `reuse.planned`는 첫 디스패치 전에 예정을 등록하고(검색 ID를
  // 정한다), `reuse.start`·`reuse.done`은 검색 스크립트가 직접 남긴다. 오케스트레이터가 끝을 만들어 채우지 않는다.
  ['reuse.planned', { required: ['searchId', 'scopeSha256', 'plan'], structured: [], allowed: ['runId', 'head', 'baseHead', 'waitSec'] }],
  ['reuse.start', { required: ['searchId', 'plan'], structured: [], allowed: ['planSha256'] }],
  // 작업 대장이 검색 때문에 05를 처음 잡아 둔 때(`review-tasks.mjs next`). 05가 기다린 시간을 이 줄부터 잰다
  ['reuse.held', { required: ['module'], structured: [], allowed: ['searchId', 'state', 'until'] }],
  // `problems`: 실패한 검색의 사유 문장(앞 5개) — 스냅숏이 실패를 그릴 때 사유 코드와 함께 적는다
  ['reuse.done', { required: ['searchId', 'status'], structured: ['targets', 'problems'], allowed: ['reason', 'out', 'outSha256', 'planSha256', 'durationSec'] }],
  // `profile`: 3a(1)의 프로젝트 프로파일 한 줄 — 작업 대장이 모든 모듈 프롬프트에 붙인다
  ['modules.planned', { required: ['candidates', 'applied'], structured: ['skipped', 'unknown'], allowed: ['profile'] }],
  ['dispatch.start', { required: ['modules', 'inflight'], structured: [], allowed: [] }],
  ['module.start', { required: ['module', 'attempt'], structured: [], allowed: ['taskId', 'retryOf', 'claim'] }],
  ['module.done', { required: ['module', 'attempt', 'status'], structured: [], allowed: ['findings', 'failureClass', 'taskId', 'resultSha256', 'cancelReason'] }],
  // 검증 작업도 시도마다 시작과 끝을 남긴다(C-12). 남기지 않던 때 멈춘 검증자 하나와 task-not-found
  // 재시도 넷이 기록 어디에도 없었다. `task`는 routed 출력의 작업 이름이고 `taskId`는 호스트의 작업 ID다.
  ['verify.start', { required: ['task', 'attempt'], structured: [], allowed: ['kind', 'claim', 'taskId', 'round'] }],
  ['verify.done', { required: ['task', 'attempt', 'status'], structured: [], allowed: ['failureClass', 'taskId', 'resultSha256', 'cancelReason'] }],
  // 띄운 시도에 호스트의 작업 ID를 묶는다. 같은 줄을 다시 남기면 그 작업이 아직 살아 있다는 확인이다.
  ['task.bind', { required: ['stage', 'task', 'attempt', 'taskId'], structured: [], allowed: [] }],
  // 한도나 사용자가 디스패치를 멈췄다. 띄우지 못한 작업이 미검토 범위다.
  ['dispatch.halt', { required: ['reason'], structured: ['queuedTasks'], allowed: ['stage', 'running'] }],
  // `target`(`dispatch.end` · `crossverify.end` · `synthesis.end`): 그 단계가 끝날 때의 `head` · `worktree`. 이 스크립트가 잰다 —
  // 넘긴 값은 버린다. 스냅숏이 검토 도중 대상이 언제 바뀌었는지 가르는 근거다(아래 TARGET_CHECKPOINTS).
  ['dispatch.end', { required: ['terminalOk', 'terminalFailed', 'attemptsTotal', 'attemptsFailed'], structured: ['attemptFailureClasses', 'target'], allowed: [] }],
  ['script.start', { required: [], structured: [], allowed: ['script'] }],
  ['script.done', { required: ['ran'], structured: ['counts'], allowed: [] }],
  // `callId`는 `review-tool.mjs`가 호출마다 시작·끝 양쪽에 적는다 — 그 호출의 로그 이름이고, 짝을 맞추는 값이다.
  // `detached`: 띄워 두고 돌아온 도구(review-tool --detach) — 끝은 띄운 프로세스가 남긴다.
  // `queued`: 차례를 기다렸다가 시작한 도구(review-tool --detach --queue) — 띄운 시각은 같은 `callId`의 `tool.queued`에 있다.
  // `packageRoot`: 도구를 돌린 폴더(review-tool --package-root). `folderReason`: 목록 밖 폴더를 받은 근거(--allow-folder).
  // 둘은 `tool.queued` · `tool.start` · `tool.done`에 같이 실린다 — 2.31.2~2.31.4는 이 표에 없어 모든 실행의 --check가 실패했다.
  ['tool.start', { required: ['name'], structured: [], allowed: ['attempt', 'callId', 'candidateId', 'evidenceId', 'detached', 'queued', 'command', 'compares', 'tree', 'packageRoot', 'folderReason'] }],
  // 띄웠지만 앞서 띄운 도구가 끝나기를 기다리는 도구. 실제로 시작하면 같은 `callId`로 `tool.start`가 온다.
  ['tool.queued', { required: ['name', 'callId'], structured: [], allowed: ['attempt', 'command', 'compares', 'tree', 'packageRoot', 'folderReason'] }],
  // `failureFiles`: 실패한 자리가 이 변경의 파일·바꾸지 않은 파일·추적하지 않는 파일·자리를 정하지 못한 파일에 몇 개씩인지(C-6).
  // 돌리지 않은 도구와 그 이유(C-6). `reasonCode`는 닫힌 목록(`TOOL_SKIP_REASONS`), `reason`은 확인한 내용이다.
  ['tool.skipped', { required: ['name', 'reasonCode'], structured: [], allowed: ['reason'] }],
  // 실패한 도구를 다른 트리와 비교하지 않은 이유(C-6). `reasonCode`는 닫힌 목록(`TOOL_UNCOMPARED_REASONS`)이다.
  // 흐름(review-flow)은 실패한 도구마다 비교 실행이나 이 줄이 있어야 렌더로 간다.
  ['tool.uncompared', { required: ['name', 'callId', 'reasonCode', 'reason'], structured: [], allowed: ['source'] }],
  // `worktree`: 도구가 시작할 때 작업 트리(preflight의 `worktree`와 같은 값). `treeSha`와 함께 그 도구가 잰 대상이다.
  // `changedDuringRun`: 끝날 때 다시 잰 `head` · `worktree` — 도는 동안 대상이 바뀐 호출에만 있다(2026-12-22 실행: test가
  // 도는 동안 커밋이 들어갔는데 리포트가 그 결과를 「리뷰 대상」의 것으로 적었다). `remeasureFailed`: 끝난 뒤 대상을 다시 재지
  // 못했다 — 도는 동안 바뀌었는지 모르는 결과다(PR #127 리뷰).
  ['tool.done', { required: ['name', 'exit', 'treeSha'], structured: ['failing', 'failureFiles', 'changedDuringRun'], allowed: ['failedNow', 'failedBaseline', 'attempt', 'callId', 'candidateId', 'evidenceId', 'compares', 'tree', 'launched', 'packageRoot', 'folderReason', 'worktree', 'remeasureFailed'] }],
  ['crossverify.start', { required: ['targets'], structured: [], allowed: ['round'] }],
  ['crossverify.end', { required: ['upheld', 'rejected'], structured: ['target'], allowed: ['needsContext', 'noVerdict', 'malformedTasksCorrected', 'countsFrom'] }],
  ['synthesis.start', { required: [], structured: [], allowed: ['findings'] }],
  ['synthesis.end', { required: [], structured: ['target'], allowed: ['clusters'] }],
  ['render.start', { required: ['findings'], structured: [], allowed: [] }],
  ['render.wrote', { required: ['path', 'lines'], structured: [], allowed: ['verdict', 'sha256'] }],
  ['run.end', { required: ['verdict'], structured: [], allowed: ['usageSource', 'costUsd', 'tokensCacheRead'] }],
])

/**
 * 어느 단계에서든 쓸 수 있는 필드.
 *
 * `note`는 append-only 기록에서 앞 줄을 고치지 않고 바로잡는 유일한 길이다 —
 * 실제로 한 실행이 `crossverify.end`를 잘못 세고, 줄을 고치는 대신 다음 줄에
 * `note`로 정정했다. 토큰은 C-9가 "있으면 적는다"로 둔 값이라 단계를 가리지 않는다.
 */
const ALWAYS_ALLOWED = new Set(['note', 'tokensIn', 'tokensOut'])

/**
 * 필드 이름도 닫는다.
 *
 * phase 이름만 닫아 두었더니 2026-09-11 실행이 `crossverify.end`에
 * `malformedCorrected`를 지어 넣었다. 계약 어디에도 없는 이름이고, 더 나쁜 것은
 * **단위가 없다**는 것이다 — verdict를 센 것인지 verifier task를 센 것인지
 * 리포트 본문을 읽어야 알 수 있었다. `dispatch.end`의 `ok`/`failed`에서 이미 한 번
 * 겪은 실패이고, 그때 계약이 내린 결론이 "세는 단위를 이름에 담는다"였다.
 *
 * 이름을 거부하지는 않는다. 기록을 남기려는 줄을 필드 이름 때문에 버리면
 * 그 단계가 통째로 사라진다 — `failureClass`와 같은 처리다.
 */
const undeclaredKeys = (phase, data) => {
  const spec = PHASES.get(phase)
  if (!spec) return []
  const known = new Set([...spec.required, ...spec.structured, ...(spec.allowed ?? [])])
  return Object.keys(data).filter(key => !known.has(key) && !ALWAYS_ALLOWED.has(key))
}

/**
 * 실패 클래스도 닫힌 목록이다.
 *
 * phase 이름만 닫아 두었더니 실패 클래스가 실행마다 새로 지어졌다. 문서에 정의된
 * 것은 둘뿐인데 기록에는 `inactivity-timeout`·`poll-timeout`·`malformed-corrected`·
 * `explore-provider-model-not-found`가 나타났고, 그중 어느 것이 최종 실패인지가
 * 이름만으로 갈리지 않았다.
 *
 * 이름이 틀렸다고 줄을 거부하지는 않는다 — 실패를 기록하려는 줄을 실패 이름 때문에
 * 버리는 것은 앞뒤가 맞지 않는다. append에서는 경고하고 `--check`가 짚는다.
 */
/**
 * 값이 닫힌 목록인 필드.
 *
 * `module.done`의 `status`는 `ok`/`failed` 둘뿐이다. 2026-09-30 실행이 22줄 전부에
 * `COMPLETED`를 적었다 — SKILL이 모듈 상태를 부르는 이름(`PENDING → DISPATCHED →
 * COMPLETED`)이 이 기록에 새어 들어온 것이다. append는 받았고, `--check`는 그 값을
 * `ok`가 아닌 것으로 세어 "전부 실패"라는 수치를 냈다. 원인은 수가 아니라 어휘였다.
 *
 * `failureClass`와 같은 이유로 줄은 거부하지 않는다. 경고하고 `--check`가 짚는다.
 */
/**
 * 도구(lint·typecheck·test)를 돌리지 않은 이유 — 닫힌 목록이다(C-6).
 *
 * - `user-request`: 사용자가 돌리지 말라고 했다
 * - `no-script`: 패키지 루트의 package.json에 그 스크립트가 없다
 * - `deps-missing`: 의존성이 설치되지 않았고 설치하지 못했다
 * - `no-package-root`: 리뷰 범위에 도구를 돌릴 패키지 루트가 없다
 */
const TOOL_SKIP_REASONS = ['user-request', 'no-script', 'deps-missing', 'no-package-root']

/** full이 기본으로 돌리는 도구(C-6). 도구마다 `tool.start`나 `tool.skipped`가 있어야 한다 — 이름은 `review-tool.mjs --name` 그대로다. */
const GATE_TOOLS = ['lint', 'typecheck', 'test']

/** `since`(예: [2, 31, 9]) 버전부터의 기록인가. 버전을 읽지 못하면(개발 · 테스트 기록) 그렇다고 본다. */
function recordedSince(version, since) {
  const parts = String(version ?? '').match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!parts) return true
  const at = parts.slice(1).map(Number)
  for (let index = 0; index < 3; index += 1) if (at[index] !== since[index]) return at[index] > since[index]
  return true
}

/** `reuse.held`를 05 차례가 왔을 때만 남기는 버전(2.31.9)부터의 기록인가. */
const recordsReuseHold = version => recordedSince(version, [2, 31, 9])

/**
 * 조립(`assemble-report.mjs`)이 `render.wrote`를 남기는 실행인가 — full · fast, 2.31.9부터. 그 실행의 `render.wrote`는
 * 리포트 파일의 해시와 기록에서 다시 고른 판정이 맞아야 받는다.
 */
const assemblesReport = start => ['full', 'fast'].includes(start?.workflow) && recordedSince(start?.version, [2, 31, 9])

const sha256Of = path => createHash('sha256').update(readFileSync(path)).digest('hex')

const CLOSED_VALUES = new Map([
  ['run.start', { reuseSearch: ['planned'], toolRun: ['required'], modulePrompts: ['script'], verify: ['selective', 'exhaustive', 'off'] }],
  ['tool.skipped', { reasonCode: TOOL_SKIP_REASONS }],
  ['tool.uncompared', { reasonCode: TOOL_UNCOMPARED_REASONS }],
  ['tool.start', { tree: TOOL_COMPARISON_TREES }],
  ['module.done', { status: ['ok', 'failed'], cancelReason: CANCEL_REASONS }],
  ['verify.done', { status: ['ok', 'failed'], cancelReason: CANCEL_REASONS }],
  ['task.bind', { stage: STAGES }],
  ['dispatch.halt', { reason: HALT_REASONS }],
  ['reuse.done', { status: REUSE_STATUSES }],
])

const outsideClosedValues = (phase, data) => Object.entries(CLOSED_VALUES.get(phase) ?? {})
  .filter(([key, allowed]) => data[key] !== undefined && !allowed.includes(data[key]))
  .map(([key, allowed]) => ({ key, value: data[key], allowed }))

/**
 * `module.done`의 정정 줄을 가려낸다.
 *
 * append 전용 기록에서 목록 밖 status를 적은 줄은 고치지 않고, 같은 모듈·시도의
 * `module.done`을 `note`와 함께 한 줄 더 남겨 바로잡는다 — `crossverify.end`의 정정
 * 줄과 같은 규칙이다. `prepare-verification.mjs --collect`가 목록 밖 status를 거부하므로,
 * 바로잡은 기록을 여기서 받지 않으면 바로잡을 길이 없다.
 *
 * 정정으로 받는 것은 **앞 줄의 status가 목록 밖일 때뿐이다.** `failed`를 `ok`로 바꾼
 * 줄은 어휘를 바로잡은 것이 아니라 다른 사건이고, 그것은 `attempt`를 올린 재시도로
 * 남긴다. 상태는 정정 줄이 정본이고 시각은 앞 줄이 정본이다 — 정정은 모듈이 끝난
 * 때가 아니라 바로잡은 때에 쓰이므로, 그 시각으로 구간을 닫으면 모듈이 쓴 시간이 부푼다.
 */
const doneKey = event => `${event.module}#${event.attempt ?? '?'}`
const moduleDoneCorrections = events => {
  const allowed = CLOSED_VALUES.get('module.done').status
  const latest = new Map()
  const corrections = new Set()
  const superseded = new Set()
  for (const event of events) {
    if (event?.phase !== 'module.done') continue
    const key = doneKey(event)
    const previous = latest.get(key)
    if (previous && event.note !== undefined && !allowed.includes(previous.status)) {
      corrections.add(event)
      superseded.add(previous)
    }
    latest.set(key, event)
  }
  return { corrections, superseded }
}

const FAILURE_CLASSES = new Set([
  'none', 'malformed-corrected',
  'no-start', 'task-not-found', 'inactivity-timeout', 'queue-expiry', 'empty-result',
  'skill-injection-invalid', 'malformed-output', 'provider-model-not-found', 'poll-timeout',
  'cancelled',
  'unknown',
])

/**
 * 두 시각 사이에 돌고 있던 모듈 시도·도구·기존 구현 검색을 세는 함수를 만든다. `--check`의 무기록 구간과
 * `--summary`의 최장 구간이 같은 셈을 쓴다.
 *
 * 도구가 도는 동안에도 줄은 안 남는다. 그 구간까지 "돌고 있던 모듈이 기록에 없다"로 적으면 **아무 일도
 * 없었다**로 읽히는데, 이 계약이 442초를 귀속하려고 `tool.start`를 넣은 바로 그 구간이 그렇게 적힌다.
 * 끝나지 않은 도구도 돌고 있던 것으로 센다. 열린 모듈과 같은 처리다 — `tool.start`만 남기고 죽은 실행에서
 * 그 30분을 "돌고 있던 것이 기록에 없다"로 적으면, 도구 요약은 "끝 기록 없음"이라고 하는데 구간은 비었다고
 * 해서 같은 기록이 두 말을 한다. 기존 구현 검색(C-6C)도 같다 — 끝을 남기지 못한 검색은 마지막 줄까지 돈 것으로 센다.
 *
 * 검색을 등록한 뒤(`reuse.planned`) 같은 ID로 시작하기(`reuse.start`) 전까지는 계획을 쓰는 시간이다. 2026-11-30
 * OpenCode 실행은 그 사이 558초(전체의 27%) 동안 계획 서브에이전트가 돌았는데, 이 셈이 그 구간을 "기록에 없다"로
 * 적었다. 시작이 없는 등록은 세지 않는다 — 계획을 끝까지 썼는지 버렸는지 기록이 말하지 않는다.
 */
const runningDuring = events => {
  const msOf = event => new Date(event.at).getTime()
  const lastSeen = msOf(events[events.length - 1])
  const spans = attemptSpans(events)
  const running = toolRuns(events).runs
    .filter(one => one.from !== null)
    .map(one => ({ from: one.from, to: one.to ?? Math.max(lastSeen, one.from) }))
  const searches = events
    .filter(event => event?.phase === 'reuse.start')
    .map(begin => {
      const end = events.find(event => event?.phase === 'reuse.done' && event.searchId === begin.searchId && msOf(event) >= msOf(begin))
      return { from: msOf(begin), to: end ? msOf(end) : Math.max(lastSeen, msOf(begin)) }
    })
  // 실행을 닫았다가(`run.end`) 이어 간(`run.resume`) 사이에는 아무것도 돌지 않았다. 등록 뒤 닫고 한 시간 뒤 이어 간
  // 기록이 그 3600초를 계획 작성으로 적었다(PR #115 리뷰) — 계획 구간에서 그 사이를 뺀다. 이어 가지 않은 끝은
  // 마지막 기록까지 멈춘 것으로 본다.
  const pauses = events
    .filter(event => event?.phase === 'run.end')
    .map(closed => {
      const resumed = events.find(event => event?.phase === 'run.resume' && msOf(event) >= msOf(closed))
      return { from: msOf(closed), to: resumed ? msOf(resumed) : Math.max(lastSeen, msOf(closed)) }
    })
  const withoutPauses = span => pauses
    .slice()
    .sort((a, b) => a.from - b.from)
    .reduce((pieces, pause) => pieces.flatMap(piece => (pause.to <= piece.from || pause.from >= piece.to
      ? [piece]
      : [{ from: piece.from, to: pause.from }, { from: pause.to, to: piece.to }].filter(part => part.to > part.from))), [span])
  const plans = events
    .filter(event => event?.phase === 'reuse.planned')
    .flatMap(registered => {
      const begin = events.find(event => event?.phase === 'reuse.start' && event.searchId === registered.searchId && msOf(event) >= msOf(registered))
      return begin ? withoutPauses({ from: msOf(registered), to: msOf(begin) }) : []
    })
  const overlap = (list, from, to) => list.filter(one => one.from < to && one.to > from).length
  return (from, to) => ({
    modules: overlap(spans, from, to), tools: overlap(running, from, to),
    search: overlap(searches, from, to) > 0, planning: overlap(plans, from, to) > 0,
  })
}

/** 구간 동안 돌고 있던 것을 문장 조각으로 — 없으면 빈 배열이다. */
const busyParts = gap => [
  gap.modules && `모듈 ${gap.modules}개`, gap.tools && `도구 ${gap.tools}개`, gap.search && '기존 구현 검색',
  gap.planning && '기존 구현 검색 계획 작성(등록 → 시작)',
].filter(Boolean)

/**
 * `dispatch.end`의 네 수치를 `module.done`에서 센다.
 *
 * 세는 단위는 **numbered 모듈**이다(C-9). 2026-09-30의 두 실행이 모두 특수 패스까지
 * 넣어 셌다 — 규칙이 직관과 반대인데 세는 일을 모델에게 맡겼기 때문이다. 재료는
 * 기록에 다 있으므로 `seq`·`at`처럼 이 스크립트가 센다. status가 닫힌 목록 밖이면
 * 그 시도가 성공인지 실패인지 기록이 말하지 않으므로 세지 않는다(`countable: false`).
 *
 * fast는 번호 모듈을 띄우지 않는다 — 압축 규칙을 읽는 리뷰어 하나(`fast`)가 주 리뷰 패스다. 그 실행에서 번호
 * 모듈만 세면 늘 0이 되어, 리뷰어가 끝났는데 `dispatch.end`가 "끝낸 모듈 0개"를 적는다. `modules.planned.applied`와
 * 끝낸 모듈 수를 맞춰 보는 `--check`도 같은 단위로 센다.
 */
const countedModule = events => {
  const workflow = events.find(event => event?.phase === 'run.start')?.workflow
  return workflow === 'fast'
    ? module => module === 'fast'
    : module => /^\d\d-/.test(module)
}

const dispatchCounts = events => {
  const { superseded } = moduleDoneCorrections(events)
  const counted = countedModule(events)
  const attempts = events.filter(event => event.phase === 'module.done' && counted(String(event.module ?? '')) && !superseded.has(event))
  // 최종 상태는 **가장 큰 시도**의 것이다. 파일의 마지막 줄로 정하면, 시도 1을 나중에 바로잡은
  // 줄이 시도 2의 성공을 덮어 멀쩡한 `dispatch.end`를 틀렸다고 짚는다(PR #87 리뷰에서 재현).
  const terminal = new Map()
  for (const [module, outcome] of moduleOutcomes(attempts)) terminal.set(module, outcome.status)
  return {
    countable: attempts.every(event => ['ok', 'failed'].includes(event.status)),
    modules: terminal.size,
    counts: {
      terminalOk: [...terminal.values()].filter(status => status === 'ok').length,
      terminalFailed: [...terminal.values()].filter(status => status !== 'ok').length,
      attemptsTotal: attempts.length,
      attemptsFailed: attempts.filter(event => event.status !== 'ok').length,
    },
  }
}

const DISPATCH_COUNT_KEYS = ['terminalOk', 'terminalFailed', 'attemptsTotal', 'attemptsFailed']

/**
 * 모듈 시도를 구간으로 접는다. **끝나지 않은 시도도 구간으로 낸다.**
 *
 * 처음에는 끝난 시도만 셌다. 그랬더니 `module.start` 넷을 남기고 죽은 실행에서
 * 구간이 0개가 되어 디스패치 요약이 통째로 사라지고, 30분짜리 최장 구간이
 * "돌고 있던 모듈이 기록에 없다"로 적혔다 — 셋이 돌고 있었는데. **죽은 실행에서
 * 가장 조용해지는 계측은 존재 이유와 정반대다.** 열린 구간은 마지막으로 관측된
 * 시각까지의 **최소** 시간으로 두고, 추정이라는 사실을 `open`으로 들고 다닌다.
 *
 * 구간의 단위는 모듈이 아니라 **시도**다. 재시도한 모듈은 구간이 둘이고, 그것을
 * 모듈 둘로 세면 C-9가 애써 나눠 둔 "최종 모듈 단위"와 "시도 단위"가 다시 섞인다.
 */
const attemptSpans = events => {
  if (!events.length) return []
  const lastSeen = new Date(events[events.length - 1].at).getTime()
  const opened = new Map()
  const spans = []
  const unstarted = []
  const { corrections } = moduleDoneCorrections(events)
  for (const event of events) {
    const at = new Date(event.at).getTime()
    const key = `${event.module}#${event.attempt ?? '?'}`
    if (event.phase === 'module.start') opened.set(key, { from: at, module: String(event.module) })
    if (event.phase !== 'module.done' || corrections.has(event)) continue
    if (opened.has(key)) {
      const start = opened.get(key)
      spans.push({ from: start.from, to: at, module: start.module, open: false })
      opened.delete(key)
      continue
    }
    // 시작이 없는 끝. 구간을 지어내지 않는다 — 언제 시작했는지 모르는 것과
    // 0초에 끝난 것은 다르고, 후자로 적으면 합계가 조용히 낮아진다.
    unstarted.push({ module: String(event.module), to: at })
  }
  for (const start of opened.values()) {
    spans.push({ from: start.from, to: Math.max(lastSeen, start.from), module: start.module, open: true })
  }
  spans.sort((a, b) => a.from - b.from)
  spans.unstarted = unstarted
  return spans
}

/**
 * 도구 실행을 시작·끝 쌍으로 접는다.
 *
 * **이름의 유일성으로 짝짓지 않는다.** C-6은 baseline과 현재를 각각 재라고 하므로
 * 같은 `lint`가 두 트리에서 두 번 도는 것이 정상이고, "이름마다 한 번"으로 짝지으면
 * 정상 실행을 중복으로 부른다. 열린 시작을 큐로 들고 먼저 열린 것부터 닫으면
 * 그 경우가 따로 다룰 것 없이 풀린다.
 *
 * 시작 없이 끝만 있는 것은 **이 계약이 `tool.start`를 넣은 이유 그 자체**다 —
 * 끝만 넷 남은 기록에서 442초가 어느 도구의 것인지 갈리지 않았다.
 *
 * **가장 최근에 열린 시작부터 닫는다.** 먼저 열린 것부터 닫았더니 타임아웃 뒤
 * 재시작한 도구의 끝이 **죽은 첫 시작**에 붙어, 5분짜리 재실행이 25분으로
 * 기록됐다. 도구는 하나씩 돌리므로 열린 시작이 둘이면 앞의 것은 끝나지 못한
 * 시도이고, 끝은 마지막 시도의 것이다. `attempt`를 양쪽에 적으면 추측할 것이
 * 없어지므로, 있으면 그것을 먼저 쓴다.
 *
 * **`callId`가 있으면 그것이 가장 먼저다.** baseline과 현재의 `lint`를 함께 돌리면 열린
 * 시작 둘이 모두 살아 있는 호출이라, 가장 최근 것부터 닫으면 먼저 끝난 baseline의 끝이
 * 현재 쪽 시작에 붙어 시간과 종료 코드가 서로 바뀐다. `review-tool.mjs`는 호출마다
 * `callId`를 시작과 끝 양쪽에 적는다.
 */
const toolRuns = events => {
  const open = new Map()
  const runs = []
  const orphanDone = []
  for (const event of events) {
    if (event.phase !== 'tool.start' && event.phase !== 'tool.done') continue
    const at = new Date(event.at).getTime()
    const name = String(event.name)
    if (event.phase === 'tool.start') {
      if (!open.has(name)) open.set(name, [])
      open.get(name).push({ at, attempt: event.attempt, callId: event.callId })
      continue
    }
    const queue = open.get(name) ?? []
    const byCall = event.callId === undefined ? -1 : queue.findIndex(start => start.callId === event.callId)
    const byAttempt = event.attempt === undefined ? -1 : queue.findIndex(start => start.attempt === event.attempt)
    // 띄우지 못한 호출(review-tool --detach --queue, `launched: false`)은 돌지 않았다 — 시작이 없는 것이 맞고, 잰 구간도 없다.
    // 같은 이름의 다른 열린 시작을 닫지도 않는다.
    if (event.launched === false && byCall < 0) continue
    const at_ = byCall >= 0 ? byCall : byAttempt >= 0 ? byAttempt : queue.length - 1
    if (queue.length) {
      const [start] = queue.splice(at_, 1)
      runs.push({ name, from: start.at, to: at, exit: event.exit, open: false })
    } else {
      runs.push({ name, from: null, to: at, exit: event.exit, open: false })
      orphanDone.push({ name, seq: event.seq })
    }
  }
  const unfinished = []
  for (const [name, queue] of open) {
    for (const start of queue) {
      runs.push({ name, from: start.at, to: null, exit: undefined, open: true })
      unfinished.push(name)
    }
  }
  return { runs, orphanDone, unfinished }
}

/**
 * 종료 직전에 기록 자체를 검사한다.
 *
 * `--summary`는 리포트에 실을 표를 만드는 것이고 이쪽은 **기록이 쓸 만한지**를
 * 묻는다. 둘을 나눈 이유는 요약이 사람 눈에 들어가는 것이라 경고를 섞으면 표가
 * 지저분해지고, 반대로 경고만 필요할 때 표를 만들 이유가 없기 때문이다.
 *
 * 종료 코드는 0(문제 없음) / 1(기록에 문제) / 2(사용법)로 나눈다 — 호출부가
 * "돌리다 실패"와 "돌려 보니 문제"를 구분해야 한다.
 */
if (has('check')) {
  const problems = []
  const notes = []

  if (!existsSync(path)) {
    process.stderr.write(`사이드카가 없다: ${path}\nC-9는 첫 sub-agent보다 먼저 run.start를 남기라고 한다. 남기지 못했으면 리포트의 \`실행 타임라인\` 섹션에 그 사실을 적어라.\n`)
    process.exit(1)
  }

  const { events, malformed } = readLines()
  if (!events.length) {
    process.stderr.write(`사이드카가 비었다: ${path}\n`)
    process.exit(1)
  }

  const unknown = [...new Set(events.map(event => event.phase).filter(name => !PHASES.has(name)))]
  if (unknown.length) problems.push(`표에 없는 단계 이름: ${unknown.join(', ')}. 실행마다 이름이 달라지면 실행 간 비교가 불가능해진다`)

  // 순번이 겹치면 두 프로세스가 같은 순간 기록에 썼다는 뜻이다. 기록은 잠금 안에서 쓰므로 지금 스크립트로 쓴
  // 기록에서는 나오지 않는다 — 나오면 잠금 밖에서 쓴 줄이 있다.
  const seen = new Set()
  const repeated = new Set()
  for (const event of events) {
    if (!Number.isInteger(event.seq)) continue
    if (seen.has(event.seq)) repeated.add(event.seq)
    seen.add(event.seq)
  }
  if (repeated.size) problems.push(`seq가 겹친다(${[...repeated].slice(0, 5).join(', ')}) — 두 프로세스가 같은 순간 기록에 썼다. 기록은 review-timeline.mjs가 잠금 안에서 쓴다 — 그 밖에서 덧붙인 줄이 있거나, 잠금 전의 스크립트로 쓴 기록이다`)

  const missing = []
  for (const event of events) {
    const spec = PHASES.get(event.phase)
    if (!spec) continue
    const absent = spec.required.filter(key => event[key] === undefined)
    if (absent.length) missing.push(`\`${event.phase}\`(seq ${event.seq}) → ${absent.join(', ')}`)
  }
  if (missing.length) problems.push(`필수 필드가 빠진 줄: ${missing.join(' / ')}`)

  const first = events[0]
  if (first.phase !== 'run.start') problems.push(`첫 줄이 \`run.start\`가 아니라 \`${first.phase}\`다. 어느 버전·어느 규칙으로 돌았는지가 기록에 없다`)

  // `--before-end`: 리포트를 저장하기 전, `run.end`를 남기기 전에 돌리는 검사다(C-9). 빈 곳을 리포트에
  // 적은 뒤에 끝을 남겨야 끝이 마지막 줄로 남는다 — 끝낸 뒤에 검사하면 찾은 빈 곳을 채우려고 끝 뒤에
  // 줄을 덧붙이게 된다. 2026-10-06 실행이 `run.end` 뒤에 `dispatch.end`·`run.end`·렌더 줄을 덧붙였다.
  const beforeEnd = has('before-end')
  const finalPhase = events[events.length - 1].phase
  if (beforeEnd) {
    const phases = events.map(event => event.phase)
    const lastEnd = phases.lastIndexOf('run.end')
    if (lastEnd !== -1 && phases.lastIndexOf('run.resume') < lastEnd) {
      problems.push(`\`--before-end\`는 \`run.end\`를 남기기 전에 돌린다 — 이 기록은 seq ${events[lastEnd].seq}에서 이미 끝났다. 끝낸 뒤에 찾은 빈 곳은 기록에 덧붙이지 않고 리포트에만 적는다`)
    }
  } else if (finalPhase !== 'run.end') {
    // 이어 간 구간이 아직 끝나지 않은 것은 끝이 없는 것이다 — 앞 구간의 끝 "뒤에 줄이 더 있다"가 아니다.
    const phases = events.map(event => event.phase)
    const lastEnd = phases.lastIndexOf('run.end')
    const resumedAfter = lastEnd !== -1 && phases.lastIndexOf('run.resume') > lastEnd
    problems.push(lastEnd !== -1 && !resumedAfter
      ? `\`run.end\` 뒤에 줄이 더 있다. 마지막 줄은 \`${finalPhase}\`다`
      : `\`run.end\`가 없다. 마지막으로 남은 단계는 \`${finalPhase}\`이고 실행은 거기서 끝나지 않았다`)
  }
  // 끝이 마지막 자리가 아닌 것은 **이어 간 부분 보고**일 때만 정상이다(C-12): 그 구간에서 디스패치를
  // 멈췄고(`dispatch.halt`), 끝 바로 다음 줄이 새 구간(`run.resume`)이다.
  events.forEach((event, at) => {
    if (event.phase !== 'run.end' || at === events.length - 1) return
    const segmentStart = Math.max(...['run.start', 'run.resume'].map(phase => events.slice(0, at).map(one => one.phase).lastIndexOf(phase)))
    const halted = events.slice(Math.max(segmentStart, 0), at).some(one => one.phase === 'dispatch.halt')
    if (!halted || events[at + 1].phase !== 'run.resume') {
      problems.push(`\`run.end\`(seq ${event.seq}) 뒤에 줄이 더 있다 — 이어 갈 수 있는 끝은 디스패치를 멈춘 구간의 부분 보고이고, 바로 다음 줄이 \`run.resume\`이다`)
    }
  })

  // 후보 수는 두 자리에 적힌다. 어긋나면 한쪽이 세다가 틀린 것이고, 실제로 한
  // 리포트가 후보를 20개가 아니라 21개로 적었다 — synthesis 전용 모듈을 후보로
  // 세면서. 산술을 모델이 눈으로 세지 않는다는 원칙이 여기서도 같다.
  const startedWith = events.find(event => event.phase === 'run.start')?.candidates
  const planned = events.find(event => event.phase === 'modules.planned')?.candidates
  if (startedWith !== undefined && planned !== undefined && startedWith !== planned) {
    problems.push(`후보 수가 어긋난다: \`run.start\`는 ${startedWith}, \`modules.planned\`는 ${planned}`)
  }

  const invented = []
  for (const event of events) {
    if (!PHASES.has(event.phase)) continue
    const { at: _at, seq: _seq, sinceStartSec: _since, phase: _phase, ...rest } = event
    const keys = undeclaredKeys(event.phase, rest)
    if (keys.length) invented.push(`\`${event.phase}\`(seq ${event.seq}) → ${keys.join(', ')}`)
  }
  if (invented.length) problems.push(`표에 없는 필드 이름: ${invented.join(' / ')}. 이름이 실행마다 달라지면 무엇을 센 값인지 기록만으로 알 수 없다`)

  const badClasses = [...new Set(events
    .map(event => event.failureClass)
    .filter(value => value !== undefined && !FAILURE_CLASSES.has(value)))]
  if (badClasses.length) {
    problems.push(`표에 없는 failureClass: ${badClasses.join(', ')}. 쓸 수 있는 값은 C-9의 표에 있다`)
  }

  // 닫힌 목록 밖 값은 **어휘 문제로** 짚는다. 이 값으로 아래 `dispatch.end`를 다시
  // 세면 `COMPLETED`가 `ok`가 아니라서 전부 실패로 세어지고, 기록은 멀쩡한 수치를
  // 틀렸다고 말하게 된다 — 진짜 원인(어휘)은 그 문장 어디에도 없다.
  // `note`를 단 다음 줄이 바로잡은 줄은 문제가 아니라 기록된 사실이다(moduleDoneCorrections).
  const { corrections, superseded } = moduleDoneCorrections(events)
  if (superseded.size) {
    const was = [...new Set([...superseded].map(event => String(event.status)))].join(', ')
    notes.push(`정정된 \`module.done\` ${superseded.size}줄: 목록 밖 status(${was})를 note를 단 다음 줄이 바로잡았다`)
  }
  const offList = new Map()
  for (const event of events) {
    if (superseded.has(event)) continue
    for (const { key, value, allowed } of outsideClosedValues(event.phase, event)) {
      const label = `\`${event.phase}\`의 ${key}`
      if (!offList.has(label)) offList.set(label, { values: new Set(), allowed, lines: 0 })
      const entry = offList.get(label)
      entry.values.add(String(value))
      entry.lines += 1
    }
  }
  for (const [label, entry] of offList) {
    problems.push(`${label}가 닫힌 목록 밖이다: ${[...entry.values].join(', ')} (${entry.lines}줄). 쓸 수 있는 값: ${entry.allowed.join(', ')}`)
  }

  // 같은 모듈·같은 시도가 두 번 끝났으면 재시도인지 중복 기록인지 알 수 없다.
  // 시도마다 한 쌍이라는 정규형이 지켜졌는지를 여기서 본다.
  const seenAttempts = new Set()
  const doubled = new Set()
  for (const event of events) {
    if (event.phase !== 'module.done' || corrections.has(event)) continue
    const key = `${event.module}#${event.attempt ?? '?'}`
    if (seenAttempts.has(key)) doubled.add(key)
    seenAttempts.add(key)
  }
  if (doubled.size) {
    problems.push(`같은 모듈·시도가 두 번 끝났다: ${[...doubled].join(', ')}. 재시도는 \`attempt\`를 올려 남긴다`)
  }

  // 시작 쪽도 같은 정규형을 지켜야 한다. 끝만 검사하던 동안 같은 시도가 두 번
  // 시작한 기록은 그대로 통과했고, 그러면 어느 시작이 그 끝의 짝인지 갈리지 않는다.
  {
    const seenStarts = new Set()
    const twice = new Set()
    for (const event of events) {
      if (event.phase !== 'module.start') continue
      const key = `${event.module}#${event.attempt ?? '?'}`
      if (seenStarts.has(key)) twice.add(key)
      seenStarts.add(key)
    }
    if (twice.size) {
      problems.push(`같은 모듈·시도가 두 번 시작됐다: ${[...twice].join(', ')}. 재시도는 \`attempt\`를 올려 남긴다`)
    }
  }

  // 시작 없는 끝은 `tool.done`만 남은 것과 **같은 결함**이다.
  //
  // `applied`와 `module.done` 수를 맞춰 보는 검사는 끝만 세므로, 시작을 하나도
  // 남기지 않은 기록이 그대로 통과했다. 그런데 요약의 디스패치 블록은 구간을
  // 만들 수 없어 통째로 사라진다 — 검사에는 정상이고 요약에는 없는 상태가
  // 되고, 그것이 이 PR이 없애려는 "시간 귀속이 조용히 비는" 상태 그 자체다.
  {
    const unstarted = attemptSpans(events).unstarted
    if (unstarted.length) {
      problems.push(`\`module.start\` 없이 끝난 시도: ${unstarted.map(one => `\`${one.module}\``).join(', ')}. 언제 시작했는지가 없으면 그 모듈이 쓴 시간을 낼 수 없다`)
    }
  }

  // fan-out 증거는 자동으로 남길 수 없다 — 이 플러그인은 task launcher를 갖고
  // 있지 않다. 그래서 강제하지 못하고 **사후에 짚는** 것까지가 여기서 할 수 있는
  // 전부다. 경고로 두는 이유는 이것만으로 실행을 실패로 부를 수 없기 때문이다.
  // `applied`는 번호 모듈만 센다(C-3). 특수 패스까지 세면 정상 실행마다 "18인데 21개"가
  // 나온다 — 2026-09-30 실행의 리포트가 그 문장을 미해결 항목으로 옮겨 적었다.
  const applied = events.find(event => event.phase === 'modules.planned')?.applied
  const counted = countedModule(events)
  const finished = new Set(events
    .filter(event => event.phase === 'module.done' && counted(String(event.module ?? '')))
    .map(event => String(event.module)))
  if (Number.isInteger(applied) && finished.size !== applied) {
    notes.push(`\`modules.planned.applied\`는 ${applied}인데 \`module.done\`이 남은 모듈은 ${finished.size}개다`)
  }

  // fan-out 기록이 **한 줄도** 없는 것은 위의 수 불일치와 다른 사건이다.
  //
  // 위 검사는 `modules.planned`가 있어야 돈다. 그 줄까지 없는 실행에서는
  // `applied`가 undefined라 아무 말도 나오지 않았고, 실제로 2026-09-18 실행이
  // `run.start` 다음에 곧장 `script.start`를 찍고 그 사이 1863초를 비운 채
  // `--check`를 통과했다. 같은 플러그인 버전·같은 harness의 전날 실행은 같은
  // 자리에 47줄을 남겼으므로 **일은 일어났고 기록만 빠진 것**인데, 기록만 보면
  // 그 1863초에 무엇이 있었는지 말할 수 없다. 이것이 C-9가 막으려던 바로 그
  // 상태이므로 경고가 아니라 문제로 짚는다.
  //
  // **띄울 모듈이 있었는지를 `applied`로 판정한다.** 계획 줄이 있기만 하면
  // fan-out을 예상하도록 두었더니 `applied: 0`인 기록 — 적용할 모듈이 하나도
  // 없다고 스스로 적은 정상 실행 — 이 디스패치 누락으로 실패했다. 없는 것을
  // 빠뜨렸다고 부르면 경보가 늘 울리고, 늘 울리는 경보는 신호가 아니다.
  // 계획 줄이 없을 때만 `run.start`의 후보 수로 물러선다.
  const DISPATCH_EVIDENCE = ['dispatch.start', 'module.start', 'module.done', 'dispatch.end']
  // 에이전트 부재로 시작 전에 멈춘 실행은 디스패치·검색을 하지 않은 것이 정상이다.
  // 성공 결과나 렌더가 있는 실행을 not-reviewed로 숨기는 데에는 이 예외를 쓰지 못한다.
  const stoppedWithoutReview = haltOf(events)?.reason === 'agent-unavailable'
    && !events.some(event => ['module.done', 'verify.done'].includes(event.phase) && event.status === 'ok')
    && !events.some(event => ['render.start', 'render.wrote'].includes(event.phase))
    && (beforeEnd || events.at(-1)?.verdict === 'not-reviewed')
  if (events.at(-1)?.verdict === 'not-reviewed' && !stoppedWithoutReview) {
    problems.push('not-reviewed는 리뷰 에이전트 부재로 결과 없이 멈춘 실행에만 쓴다 — 성공 결과·리포트가 있으면 부분 보고로 남긴다')
  }
  problems.push(...resultBindingProblems(events).map(problem => problem.reason))
  const POST_DISPATCH = ['script.start', 'script.done', 'crossverify.start', 'crossverify.end', 'render.start', 'render.wrote', 'run.end']
  const candidates = events.find(event => event.phase === 'run.start')?.candidates
  const plannedAny = events.some(event => event.phase === 'modules.planned')
  const someCandidates = Number.isInteger(candidates) && candidates > 0
  const expectedFanOut = plannedAny
    ? (Number.isInteger(applied) ? applied > 0 : someCandidates)
    : someCandidates
  const reachedAfter = events.find(event => POST_DISPATCH.includes(event.phase))
  if (expectedFanOut && reachedAfter && !stoppedWithoutReview && !events.some(event => DISPATCH_EVIDENCE.includes(event.phase))) {
    problems.push(`디스패치 기록이 한 줄도 없다: \`${DISPATCH_EVIDENCE.join('`/`')}\` 중 아무것도 없이 \`${reachedAfter.phase}\`(seq ${reachedAfter.seq})까지 갔다. 모듈이 언제 몇 개 돌았는지가 기록에 없으므로 그 사이 시간은 귀속 불가다`)
  }

  // 두 줄 사이가 비어 있으면 그 시간에 무엇이 있었는지 기록으로 말할 수 없다.
  // 경보가 아니라 **수치**로 낸다 — 정상 실행에도 최장 구간은 늘 하나 있고,
  // 늘 울리는 경보는 신호가 아니다. 리포트가 이 값을 그대로 옮기면 "어디서
  // 오래 걸렸나"에 체감이 아니라 숫자로 답하게 된다.
  //
  // **돌고 있던 모듈 수를 함께 낸다.** 모듈 넷이 나란히 도는 동안에는 줄이 안
  // 남는 것이 정상이고, 그 구간을 "기록이 비었다"로만 부르면 진짜 빈 구간과
  // 구분되지 않는다. 09-17 실행의 최장 656초는 모듈 4개가 도는 중이었고,
  // 09-18 실행의 최장 1863초는 아무것도 돌고 있지 않은 것으로 **기록됐다** —
  // 둘을 같은 문장으로 부르면 뒤쪽이 묻힌다. 열린 시도도 인플라이트로 센다.
  //
  // **한 개가 아니라 최대 세 개를 낸다.** 09-18 실행에서 1위는 1863초였고 2위는
  // 442초(전체의 17%)였는데, 1위만 내면 2위가 그 뒤에 가린다. 실제로 그 리포트는
  // 442초 구간을 한 번도 언급하지 않았다. 2·3위는 전체의 10% 이상일 때만 낸다 —
  // 정상 실행에서 잔구간까지 줄줄이 내면 읽히지 않는다.
  if (events.length > 1) {
    const msOf = event => new Date(event.at).getTime()
    const span = msOf(events[events.length - 1]) - msOf(events[0])
    const during = runningDuring(events)
    const gaps = []
    for (let at = 1; at < events.length; at += 1) {
      const from = msOf(events[at - 1])
      const to = msOf(events[at])
      const sec = Math.round((to - from) / 1000)
      if (sec <= 0) continue
      gaps.push({
        sec,
        share: span > 0 ? Math.round((sec * 1000 * 100) / span) : 0,
        from: events[at - 1].phase,
        to: events[at].phase,
        ...during(from, to),
      })
    }
    gaps.sort((a, b) => b.sec - a.sec)
    const shown = gaps.filter((gap, at) => at === 0 || gap.share >= 10).slice(0, 3)
    shown.forEach((gap, at) => {
      const busy = busyParts(gap)
      notes.push(`${at === 0 ? '가장 긴 무기록 구간' : `그 다음 ${at + 1}위`} ${gap.sec}s (전체의 ${gap.share}%): \`${gap.from}\` → \`${gap.to}\` — ${
        busy.length ? `${busy.join('와 ')}${subjectParticle(busy.at(-1))} 그 사이 돌고 있었다` : '돌고 있던 것이 기록에 없다'}`)
    })
  }

  // 디스패치의 끝과 그 수치를 기록에서 다시 세어 본다.
  //
  // 한 실행이 `dispatch.start`만 남기고 `dispatch.end` 없이 끝냈는데, 리포트의
  // 실행 계획에는 "초기 실패 4건 · malformed 1건 · 최종 미회수 0건"이 적혀
  // 있었다. 그 셋이 정확히 `dispatch.end`가 담는 값이므로 **손으로 옮긴
  // 수치**다. 기록에는 그 값을 낼 재료가 다 있었다 — `module.done` 27건이
  // status와 failureClass를 달고 있었다.
  //
  // 세는 단위는 **numbered 모듈**이다. 특수 패스(props·math·exception)는
  // `module.start`/`module.done`으로 남기되 이 집계에는 넣지 않는다. 실제 기록이
  // 줄곧 그렇게 세어 왔고, 두 단위가 한 필드에서 섞이면 `ok:18`과 `module.done`
  // 20건이 어긋나던 그 문제로 돌아간다.
  {
    const { countable, modules, counts: expected } = dispatchCounts(events)
    const dispatched = events.some(event => ['dispatch.start', 'module.start', 'module.done'].includes(event.phase))
    const ended = events.find(event => event.phase === 'dispatch.end')
    const reachedAfterDispatch = events.some(event => ['script.start', 'script.done', 'crossverify.start', 'crossverify.end', 'render.start', 'render.wrote', 'run.end'].includes(event.phase))

    if (dispatched && reachedAfterDispatch && !ended) {
      problems.push(`\`dispatch.end\`가 없다. 모듈을 ${modules}개 끝내고 다음 단계로 갔는데 수집 결과가 기록되지 않았다 — 그 수치를 리포트에 적었다면 기록이 아니라 기억에서 온 것이다`)
    }

    // status가 닫힌 목록 밖이면 다시 셀 수 없다 — 그 값이 성공인지 실패인지는
    // 기록이 말하지 않는다. 위에서 어휘 문제로 이미 짚었으므로 여기서 수치를
    // 지어내지 않는다.
    if (ended && countable) {
      const off = Object.entries(expected)
        .filter(([key, value]) => Number.isInteger(ended[key]) && ended[key] !== value)
        .map(([key, value]) => `${key} ${ended[key]} → 기록으로 세면 ${value}`)
      if (off.length) {
        problems.push(`\`dispatch.end\`의 수치가 \`module.done\`과 어긋난다: ${off.join(' / ')}. numbered 모듈만 세고 특수 패스는 넣지 않는다`)
      }
    }
  }

  // 사이드카와 리포트가 짝인지 본다.
  //
  // C-9는 사이드카를 `<리포트 디렉터리>/.timing/<리포트 basename>.jsonl`로 둔다.
  // 그런데 한 실행이 리포트를 `…/Docs/code-review-full-refactor-3d-scan-ux-…md`에
  // 쓰고 사이드카는 워크트리의 `…/first_branch/.timing/code-review-full-…jsonl`에
  // 남겼다 — **이름도 디렉터리도 달랐다.** 리포트를 손에 든 사람이 자기 실행의
  // 기록을 찾을 방법이 없어진다. `render.wrote`가 최종 경로를 알고 있으므로
  // 어긋남을 여기서 짚을 수 있다.
  {
    const wrote = events.filter(event => event.phase === 'render.wrote').at(-1)
    if (wrote && typeof wrote.path === 'string' && wrote.path) {
      const reportPath = wrote.path.replace(/\\/g, '/')
      const reportName = basename(reportPath, extname(reportPath))
      const reportDir = resolve(dirname(reportPath))
      if (reportName !== run) {
        problems.push(`사이드카와 리포트의 이름이 다르다: 기록은 \`${run}\`, 리포트는 \`${reportName}\`. 리포트만 가진 사람은 자기 실행의 기록을 찾을 수 없다`)
      }
      if (reportDir !== resolve(dir)) {
        problems.push(`사이드카와 리포트가 다른 디렉터리에 있다: 기록은 \`${resolve(dir)}\`, 리포트는 \`${reportDir}\`. C-9는 사이드카를 리포트 디렉터리 아래 \`.timing\`에 둔다`)
      }
      // 조립이 남긴 해시와 지금 리포트가 다르면 조립한 뒤에 누가 고친 것이다 — 기록의 판정이 그 리포트의 것이 아니다
      if (typeof wrote.sha256 === 'string') {
        const now = existsSync(wrote.path) ? sha256Of(wrote.path) : null
        if (now !== wrote.sha256) {
          problems.push(`리포트가 조립한 것과 다르다: \`render.wrote\`의 해시 \`${wrote.sha256.slice(0, 12)}\`, 지금 ${now ? `\`${now.slice(0, 12)}\`` : '파일 없음'}. 조립한 뒤에 리포트를 고쳤다 — 판정과 네 섹션이 기록과 맞는지 알 수 없다`)
        }
      }
    }
  }

  // 검증 대상과 판정 수가 맞는지 본다.
  //
  // 2026-09-18 실행이 대상 16건을 잡고 판정 13건을 남겼다. 나머지 3건은 verifier가
  // 두 차례 타임아웃해 판정이 없었는데 **그 사실이 리포트 산문에만 있었다.**
  // 사이드카만 읽으면 3건이 증발한 것으로 보이고, 그것이 "검증하고 통과했다"인지
  // "검증하지 못했다"인지 기록만으로 갈리지 않는다 — 차단 판정이 걸린 자리에서
  // 가장 위험한 모호함이다. 판정을 못 받은 건수는 `noVerdict`로 적는다.
  //
  // 대상보다 판정이 **많은** 것도 여기서 걸린다. 후보별 마지막 판정만 세야 하는데
  // 재판정을 두 번 세면 그렇게 된다.
  {
    const lastOf = name => {
      let found = null
      for (const event of events) if (event.phase === name) found = event
      return found
    }
    const targeted = lastOf('script.done')?.counts?.verify
    const verdicts = lastOf('crossverify.end')
    if (Number.isInteger(targeted) && verdicts) {
      const judged = ['upheld', 'rejected', 'needsContext', 'noVerdict']
        .map(key => verdicts[key])
        .filter(Number.isInteger)
        .reduce((sum, count) => sum + count, 0)
      if (judged !== targeted) {
        problems.push(`검증 대상과 판정 수가 맞지 않는다: \`script.done\`은 ${targeted}건을 대상으로 적었는데 \`crossverify.end\`의 합은 ${judged}건이다. 판정을 받지 못한 건수는 \`noVerdict\`로 적는다 — 기록에 없으면 검증하고 통과한 것인지 검증하지 못한 것인지 갈리지 않는다`)
      }
    }
  }

  // 교차검증도 시작과 끝이 짝을 이루고, 렌더보다 앞에서 끝난다.
  //
  // 2026-09-30 실행이 `crossverify.start` 하나에 `crossverify.end` 둘을 남겼고, 두
  // 번째 끝은 `render.start` 뒤에 있었다 — 리포트를 조립하다가 판정 하나를 다시
  // 받아 집계를 바꾼 것이다. 그 재판정에는 시작 기록이 없어 언제 돌았는지도 없었다.
  //
  // **정정 줄은 짝의 예외다.** append 전용 기록에서 잘못 센 끝은 고치는 대신 바로
  // 다음 줄에 `note`를 달아 다시 쓴다(위 ALWAYS_ALLOWED). 앞 끝 바로 뒤에 `note`와
  // 함께 온 끝은 새 교차검증이 아니라 그 정정이다.
  //
  // **검증을 다시 준비해 대체된 라운드도 짝의 예외다.** 검증 준비는 다시 돌릴 수 있고(`--discard-verdicts`,
  // 부분 보고 뒤 재개 — C-12), 그때마다 새 `crossverify.start`가 새 라운드를 연다. 앞 라운드는 끝나지
  // 않고 버려진 것이라 끝이 없는 것이 맞다 — 이것을 "끝을 남기지 않은 교차검증"으로 세면 정상 절차가 문제로
  // 보인다(2026-10-06 실행의 seq 54). 대체된 라운드는 참고로 알리고, 마지막 라운드만 끝을 요구한다.
  {
    let open = null
    let previous = null
    const unclosed = []
    const unmatched = []
    const superseded = []
    for (const event of events) {
      if (event.phase === 'crossverify.start') {
        if (open) superseded.push(`${open.seq} → ${event.seq}`)
        open = event
      } else if (event.phase === 'crossverify.end') {
        if (open) open = null
        else if (!(previous?.phase === 'crossverify.end' && event.note !== undefined)) unmatched.push(event.seq)
      } else {
        continue
      }
      previous = event
    }
    if (open) unclosed.push(open.seq)
    if (unmatched.length) {
      problems.push(`\`crossverify.start\` 없이 끝난 교차검증: seq ${unmatched.join(', ')}. 정정이면 앞 끝 바로 뒤에 \`note\`를 달아 남기고, 판정을 다시 받았다면 그 교차검증도 시작부터 남긴다`)
    }
    if (unclosed.length) {
      problems.push(`끝을 남기지 않은 교차검증: seq ${unclosed.join(', ')}. 판정을 세지 않았으면 리포트의 교차검증 수치는 기록에서 온 것이 아니다`)
    }
    if (superseded.length) notes.push(`검증을 다시 준비해 대체된 교차검증: seq ${superseded.join(', ')} — 앞 라운드의 판정은 쓰지 않는다`)

    // 판정을 입력으로 쓰는 단계는 synthesis와 렌더다. 둘 중 먼저 시작한 쪽 뒤에
    // 교차검증 기록이 있으면, 그 단계는 바뀌기 전의 판정으로 돈 것이다 —
    // synthesis는 반박된 지적을 입력에서 빼고(C-6B), 렌더는 판정을 축 줄에 찍는다.
    // 이어 간 실행(C-12)은 구간마다 검증하고 렌더한다 — 앞 구간의 렌더 뒤에 새 구간의 교차검증이 오는 것은
    // 정상이다. 그래서 마지막 구간 안에서만 본다.
    const segmentStart = Math.max(0, ...['run.start', 'run.resume'].map(phase => events.map(one => one.phase).lastIndexOf(phase)))
    const inSegment = events.slice(segmentStart)
    const consumerAt = inSegment.findIndex(event => event.phase === 'synthesis.start' || event.phase === 'render.start')
    const late = consumerAt === -1
      ? []
      : inSegment.slice(consumerAt + 1).filter(event => event.phase === 'crossverify.start' || event.phase === 'crossverify.end')
    if (late.length) {
      const consumer = inSegment[consumerAt]
      problems.push(`\`${consumer.phase}\`(seq ${consumer.seq}) 뒤에 교차검증 기록이 있다: seq ${late.map(event => event.seq).join(', ')}. 판정을 입력으로 쓰는 단계를 시작한 뒤 판정이 바뀌면 그 단계의 결과와 최종 판정이 어긋난다 — 교차검증을 끝낸 뒤 synthesis와 렌더를 시작한다`)
    }
  }

  // 도구는 시작과 끝이 짝을 이뤄야 한다.
  //
  // `tool.start`를 닫힌 목록에 넣는 것만으로는 아무것도 강제되지 않는다 —
  // 끝만 넷 남긴 기록이 그대로 통과하고, 442초를 귀속할 수 없던 상태가 그대로
  // 재발한다. 이름으로 짝짓지 않는 이유는 `toolRuns`에 적어 두었다.
  {
    const tools = toolRuns(events)
    if (tools.orphanDone.length) {
      problems.push(`\`tool.start\` 없이 끝난 도구: ${tools.orphanDone.map(one => `\`${one.name}\`(seq ${one.seq})`).join(', ')}. 끝만 남기면 앞 단계와의 간격이 어느 도구의 것인지 갈리지 않는다`)
    }
    if (tools.unfinished.length) {
      notes.push(`끝을 남기지 않은 도구 ${tools.unfinished.length}개: ${tools.unfinished.map(name => `\`${name}\``).join(', ')}`)
    }
  }

  // 작업 대장(C-12)의 한도와 멈춤이 지켜졌는지 본다.
  //
  // 대장을 거치면 한도를 넘겨 띄울 수 없다. 그런데 오케스트레이터가 대장 없이 `module.start`를 직접
  // 남기면 한도는 문서의 숫자일 뿐이다 — 그 사실이 기록에서 드러나야 "한도 30개"가 무엇을 말하는지
  // 믿을 수 있다. 구간(`run.start`·`run.resume`)마다 센다.
  {
    const segments = []
    events.forEach((event, at) => {
      if (event.phase === 'run.start' || event.phase === 'run.resume') segments.push({ at, event })
    })
    segments.forEach((segment, index) => {
      const end = segments[index + 1]?.at ?? events.length
      const slice = events.slice(segment.at, end)
      const starts = slice.filter(event => event.phase === 'module.start' || event.phase === 'verify.start')
      const max = segment.event.maxTasks
      if (Number.isInteger(max) && max > 0 && starts.length > max) {
        problems.push(`호출 한도를 넘겨 띄웠다: \`${segment.event.phase}\`(seq ${segment.event.seq})의 maxTasks는 ${max}인데 그 구간에 시도 ${starts.length}개가 시작됐다. 한도는 review-tasks.mjs next가 지킨다 — 대장을 거치지 않고 띄우면 한도는 숫자일 뿐이다`)
      }
      const halt = slice.find(event => event.phase === 'dispatch.halt')
      if (halt) {
        const after = slice.filter(event => (event.phase === 'module.start' || event.phase === 'verify.start') && event.seq > halt.seq)
        if (after.length) {
          problems.push(`디스패치를 멈춘 뒤에 띄웠다: \`dispatch.halt\`(seq ${halt.seq}, ${halt.reason}) 뒤에 시작된 시도 ${after.length}개(seq ${after.map(event => event.seq).join(', ')}). 이어 가려면 review-tasks.mjs resume으로 새 구간을 연다`)
        }
      }
    })
  }

  // 검증 작업도 시도마다 한 쌍이다. 같은 시도가 두 번 시작되거나 끝났으면 어느 끝이 어느 시작의
  // 것인지 갈리지 않는다 — 대장이 막으려는 중복 실행·중복 집계가 기록에 남은 것이다.
  {
    const twice = new Set()
    const doubled = new Set()
    const startSeen = new Set()
    const doneSeen = new Set()
    for (const event of events) {
      // 검증을 처음부터 다시 하면(`crossverify.start`가 새로 남으면) 같은 작업 이름이 다시 뜬다.
      if (event.phase === 'crossverify.start') {
        startSeen.clear()
        doneSeen.clear()
      }
      if (event.phase !== 'verify.start' && event.phase !== 'verify.done') continue
      const key = `${event.task}#${event.attempt ?? '?'}`
      const seen = event.phase === 'verify.start' ? startSeen : doneSeen
      if (seen.has(key)) (event.phase === 'verify.start' ? twice : doubled).add(key)
      seen.add(key)
    }
    if (twice.size) problems.push(`같은 검증 작업·시도가 두 번 시작됐다: ${[...twice].join(', ')}`)
    if (doubled.size) problems.push(`같은 검증 작업·시도가 두 번 끝났다: ${[...doubled].join(', ')}`)
  }

  // 도구 실행(C-6). 시작이 도구를 기본으로 돌린다고 정한 실행(`toolRun: required`)만 본다 — 예전 기록에 묻지 않는다.
  // 기존 구현 검색(`reuse-search`)과 재현 명령(`candidateId`, C-11)은 같은 스크립트로 돌지만 도구 게이트가 아니다.
  // 렌더에 닿기 전에는 아직 띄울 수 있으므로 묻지 않는다. 2026-11-10 full 실행 하나는 도구를 돌리지 않았고 이유도 없었다.
  {
    const startLine = events.find(event => event?.phase === 'run.start')
    const rendered = events.some(event => event?.phase === 'render.start' || event?.phase === 'run.end')
    // 도구마다 본다 — 하나의 기록으로 셋을 통과시키면 test만 건너뛴 이유를 남긴 실행도 통과했다(PR #112 리뷰). 이름은 SKILL이
    // 정한 `--name` 그대로다. 다시 돌린 것(`test-rerun` 등)은 먼저 돈 그 도구가 있어야 뜻이 있으므로 그 도구로 세지 않는다
    if (startLine?.toolRun === 'required' && rendered && !stoppedWithoutReview) {
      const accounted = new Set(events
        .filter(event => (event?.phase === 'tool.start' && event.candidateId === undefined && event.evidenceId === undefined) || event?.phase === 'tool.skipped')
        .map(event => event.name))
      const missing = GATE_TOOLS.filter(name => !accounted.has(name))
      if (missing.length) problems.push(`full 실행인데 도구 ${missing.join('·')}를 돌리지도, 건너뛴 이유(\`tool.skipped\`)를 남기지도 않았다 — 기본은 lint·typecheck·test를 모두 돌린다. 돌리지 않은 도구는 도구마다 이유를 닫힌 목록에서 골라 남긴다(C-6)`)
    }
  }

  // 기존 구현 검색(C-6C). 시작이 검색을 예정한 실행만 본다 — 그 필드가 없는 예전 기록에 미실행을 묻지 않는다.
  // 상태는 작업 대장과 같은 정의(`reuseState`)로 읽는다.
  {
    const reuse = reuseState(events)
    if (reuse.required) {
      const startLine = events.find(event => event?.phase === 'run.start')
      if (stoppedWithoutReview && !reuse.started) {
        notes.push('리뷰 에이전트 부재로 기존 구현 검색도 실행하지 않았다 — 검토하지 않은 범위다')
      } else if (!reuse.planned) {
        problems.push('기존 구현 검색을 예정한 실행인데 `reuse.planned`가 없다 — 검색을 계획했지만 실행하지 않았다(C-6C)')
      } else if (!reuse.started) {
        problems.push(`기존 구현 검색(${reuse.searchId})을 계획했지만 실행하지 않았다 — \`reuse.start\`가 없다(C-6C)`)
      } else if (!reuse.done) {
        if (reuse.wrapperEnd) notes.push(`기존 구현 검색(${reuse.searchId})이 끝을 남기지 못하고 끝났다 — 감싼 review-tool의 \`tool.done\`(seq ${reuse.wrapperEnd.seq})만 있다. 리포트에 미완료로 적는다`)
        else problems.push(`시작한 검색(${reuse.searchId})의 끝이 없다 — \`reuse.done\`도, 감싼 review-tool의 \`tool.done\`도 없다`)
      }
      const known = new Set(events.filter(event => event?.phase === 'reuse.planned').map(event => event.searchId))
      const strays = events.filter(event => (event?.phase === 'reuse.start' || event?.phase === 'reuse.done') && !known.has(event.searchId))
      if (strays.length) problems.push(`계획하지 않은 검색의 줄이 있다: ${strays.map(event => `\`${event.phase}\`(seq ${event.seq}, ${event.searchId})`).join(', ')} — 시도는 \`reuse.planned\`가 정한 searchId로만 잇는다`)
      // 끝이 가리키는 결과 파일이 이 실행·이 시도의 것인지 본다. 다른 실행의 결과를 정상 근거로 쓰지 않는다.
      if (reuse.done && typeof reuse.done.out === 'string' && reuse.done.out) {
        const resultPath = isAbsolute(reuse.done.out) ? reuse.done.out : resolve(dir, reuse.done.out)
        let doc = null
        try {
          doc = readJsonFile(resultPath)
        } catch (error) {
          problems.push(`검색 결과 파일을 읽지 못했다: ${reuse.done.out} — ${error.message}`)
        }
        // 검색이 끝을 남길 때 기록한 해시와 같은 바이트인지 — 실행·검색 ID가 같아도 검색 뒤에 원문이 바뀌었을 수 있다
        if (doc && typeof reuse.done.outSha256 === 'string') {
          const actual = createHash('sha256').update(readFileSync(resultPath)).digest('hex')
          if (actual !== reuse.done.outSha256) problems.push(`검색 결과 파일의 해시(${actual.slice(0, 12)})가 기록(${reuse.done.outSha256.slice(0, 12)})과 다르다 — 검색 뒤에 바뀐 파일이다`)
        }
        if (doc) {
          const expected = {
            runId: startLine?.runId, searchId: reuse.searchId, status: reuse.done.status, head: startLine?.head,
            baseHead: startLine?.baseHead, planSha256: reuse.started.planSha256,
          }
          for (const [key, value] of Object.entries(expected)) {
            if (value === undefined || value === null) continue
            if (doc[key] !== value) problems.push(`검색 결과 파일의 ${key}(${JSON.stringify(doc[key] ?? null)})가 기록(${JSON.stringify(value)})과 다르다 — 다른 실행·다른 시도의 결과다`)
          }
        }
      }
      // 05는 검색이 풀린 뒤(끝·유실·시간 초과)에 띄운다. 그 전에 띄우면 검색 후보 없이 돈 05다. 시도마다 띄운 순간의
      // 기록으로 판단한다 — 그 뒤에 늦게 온 끝이나 다시 등록한 검색으로 판단하면 정상으로 돈 05를 위반으로 짚는다.
      const early = events.find(event => event?.phase === 'module.start' && event.module === REUSE_MODULE && !reuseStateBefore(events, event).released)
      if (early) {
        problems.push(`\`${REUSE_MODULE}\`가 기존 구현 검색이 풀리기 전에 시작했다(seq ${early.seq}) — 05는 검색의 끝·유실·시간 초과 뒤에 띄운다(C-6C)`)
      }
    }
  }

  if (malformed) notes.push(`읽지 못한 줄 ${malformed}개`)

  const out = []
  out.push(problems.length ? `FAIL ${path}` : `OK ${path}`)
  out.push(`이벤트 ${events.length}개, 마지막 \`${finalPhase}\``)
  for (const problem of problems) out.push(`  - ${problem}`)
  for (const note of notes) out.push(`  · ${note}`)
  process.stdout.write(out.join('\n') + '\n')
  process.exit(problems.length ? 1 : 0)
}

if (has('summary')) {
  const { events, malformed } = readLines()
  if (!events.length) die(`타임라인이 비었다: ${path}`)

  const started = new Date(events[0].at).getTime()
  // `run.start`는 실행의 식별·기준·범위를 모두 담아 길다 — 2026-11-10 fast 리포트의 첫 행은 약 1,100자가 한 칸이었다.
  // 표에는 실행을 알아볼 필드만 싣고, 나머지는 사이드카(정본)에 둔다.
  const SHOWN = { 'run.start': ['workflow', 'host', 'version', 'branch', 'base', 'changedFiles', 'candidates'] }
  const detailOf = (phase, rest) => {
    if (!Object.keys(rest).length) return ''
    const keys = SHOWN[phase]
    if (!keys) return JSON.stringify(rest)
    const picked = Object.fromEntries(keys.filter(key => key in rest).map(key => [key, rest[key]]))
    const left = Object.keys(rest).length - Object.keys(picked).length
    return `${JSON.stringify(picked)}${left > 0 ? ` · 외 ${left}개 필드는 사이드카` : ''}`
  }
  const rows = events.map((event, at) => {
    const now = new Date(event.at).getTime()
    const previous = at === 0 ? now : new Date(events[at - 1].at).getTime()
    const { at: _at, seq, sinceStartSec, phase, ...rest } = event
    return {
      phase,
      from: previous,
      to: now,
      elapsed: Math.round((now - started) / 1000),
      step: Math.round((now - previous) / 1000),
      detail: detailOf(phase, rest),
    }
  })

  // 가장 오래 걸린 구간을 표시한다. 표를 눈으로 훑어 찾게 하면 그 판단이
  // 리포트에 "체감"으로 들어간다.
  const slowest = rows.reduce((worst, row) => (row.step > worst.step ? row : worst), rows[0])

  // 이어진 디스패치 줄(모듈·검증의 시작·끝, 작업 연결)은 한 행으로 접는다. 2026-11-10 full 리포트의 표는 117행 중
  // 99행이 이 줄이었고 리포트에서 가장 길었다. 앞 줄과 FOLD_GAP_SEC보다 벌어진 줄과 최장 구간의 줄에서는 끊는다 — 긴
  // 구간이 접힌 행 안에 묻히지 않게 한다. 셋 이상 이어질 때만 접는다. 줄마다의 값(작업 ID·해시)은 사이드카에 있다.
  const FOLDABLE = new Set(['module.start', 'module.done', 'task.bind', 'verify.start', 'verify.done'])
  const FOLD_GAP_SEC = 5
  const groups = []
  for (const [at, row] of rows.entries()) {
    const last = groups.at(-1)
    const joins = last && FOLDABLE.has(row.phase) && FOLDABLE.has(last[0].row.phase) && row.step <= FOLD_GAP_SEC && row !== slowest
    if (joins) last.push({ row, event: events[at] })
    else groups.push([{ row, event: events[at] }])
  }
  const briefOf = event => {
    const name = `${event.module ?? event.task}#${event.attempt ?? '?'}`
    if (event.phase === 'module.done' || event.phase === 'verify.done') {
      return [name, event.status, Number.isInteger(event.findings) ? `${event.findings}건` : null, event.failureClass ?? null].filter(value => value !== null && value !== undefined).join(' ')
    }
    return event.phase === 'task.bind' ? null : name
  }
  let folded = 0
  const lineOf = group => {
    const [{ row: first }] = group
    const mark = group.some(entry => entry.row === slowest) && slowest.step > 0 ? ' **←최장**' : ''
    if (group.length < 3) return group.map(({ row }) => `| \`${row.phase}\`${row === slowest && row.step > 0 ? ' **←최장**' : ''} | ${row.elapsed}s | ${row.step}s | ${row.detail} |`)
    folded += group.length
    const counts = new Map()
    for (const { row } of group) counts.set(row.phase, (counts.get(row.phase) ?? 0) + 1)
    const label = [...counts].map(([phase, count]) => `\`${phase}\` ×${count}`).join(' · ')
    const last = group.at(-1).row
    const elapsed = first.elapsed === last.elapsed ? `${first.elapsed}s` : `${first.elapsed}–${last.elapsed}s`
    // 끝난 시도와 새로 띄운 시도가 한 묶음에 섞이면(웨이브의 끝과 다음 웨이브의 시작) `→`로 가른다
    const segments = []
    for (const { event } of group) {
      const brief = briefOf(event)
      if (!brief) continue
      const kind = /\.start$/.test(event.phase) ? 'start' : 'end'
      if (segments.at(-1)?.kind !== kind) segments.push({ kind, items: [] })
      segments.at(-1).items.push(brief)
    }
    return [`| ${label}${mark} | ${elapsed} | ${first.step}s | ${segments.map(segment => segment.items.join(' · ')).join(' → ')} |`]
  }
  const tableRows = groups.flatMap(lineOf)

  const out = [
    '| 단계 | 경과 | 구간 | 상세 |',
    '|---|---:|---:|---|',
    ...tableRows,
  ]
  if (folded) out.push('', `> 디스패치 줄 ${folded}개를 ${groups.filter(group => group.length >= 3).length}행으로 접었다 — 줄마다의 값(작업 ID·해시)은 사이드카에 있다. 구간은 그 묶음의 첫 줄과 앞 줄 사이다.`)
  // 끝 표시를 **마지막 자리에서** 찾는다. 있기만 하면 통과시키면, 종료 뒤에
  // 줄이 더 붙은 실행을 정상 종료로 읽는다 — 실제로 기록 실패 때문에 순서가
  // 밀려 그런 타임라인이 만들어진 적이 있다. 없는 것과 자리에 없는 것은 다르다.
  const finalPhase = events[events.length - 1].phase
  // 끝났는지는 지금 구간에서 본다. 부분 보고로 닫은 뒤 `run.resume`으로 이어 간 실행의 앞 `run.end`는 그 구간의
  // 끝이지 이 렌더를 고쳐 쓴 것이 아니다 — 기록 어딘가에 있다는 것으로 보면 이어 간 실행의 표에 틀린 문장이 실린다.
  const ended = endState(events).ended
  if (finalPhase === 'render.start') {
    // C-7은 이 표를 `render.start` 직후, `render.wrote`와 `run.end`를 적기 전에
    // 만들라고 한다. 그 자리에서 종료 줄이 없는 것은 사고가 아니라 순서다.
    // 그런데도 경보를 찍으면 **계약을 지킨 실행마다** 뜨고, 실제로 한 실행은
    // 그 경보 밑에 "이것이 정상"이라는 문단을 손으로 붙여 리포트에 실었다.
    // 늘 울리는 경보는 신호가 아니다.
    out.push('', `> 이 표는 \`render.start\` 시점까지의 기록이다. \`render.wrote\`와 \`run.end\`는 이 표를 만든 뒤에 기록되므로 여기 없다 — 빠진 것이 아니라 아직 일어나지 않은 것이다.${
      ended ? ' 앞선 `run.end`는 이 렌더를 고쳐 쓴 것이므로, 렌더 뒤에 다시 적어 마지막 자리를 되찾는다.' : ''
    } 실행 전체의 정본은 사이드카다.`)
  } else if (finalPhase !== 'run.end') {
    out.push('', ended
      ? `> **\`run.end\` 뒤에 줄이 더 있다.** 마지막 줄은 \`${finalPhase}\`다. 종료가 마지막 자리에 있지 않으므로 실행이 어디서 끝났는지 이 기록만으로는 알 수 없다.`
      : `> **\`run.end\`가 없다.** 마지막으로 남은 단계는 \`${finalPhase}\`이고, 실행은 거기서 끝나지 않았다.`)
  }

  // `←최장`이 **그 단계의 소요**로 읽힌다.
  //
  // 구간 칸은 앞 줄과 이 줄 사이의 시간인데, 표시는 줄 하나에 붙는다. 한 리포트가
  // `script.start`에 1863초가 찍힌 표를 그대로 싣고 본문에서 그 시간을 언급하지
  // 않았다 — `script.start`는 스크립트 진입 직후에 찍히므로 그 자체는 0초이고,
  // 1863초는 **그 앞의 아무 기록도 없는 구간**이었다. 시작 표시에 붙은 최장
  // 구간은 "여기까지 오는 데"라고 읽어야 한다.
  //
  // 그 사이에 모듈·도구가 돌고 있었으면 그렇다고 적는다. 2026-11-10 fast 실행은 리뷰어가 돈 226초가
  // `task.bind ←최장`으로 찍혔다 — 리뷰어가 돌아온 뒤에야 작업 ID를 묶는 호스트라서, 그 시간이 묶기에 걸린 것으로 읽혔다.
  const slowestAt = rows.indexOf(slowest)
  const busy = slowest && slowest.step > 0 && slowestAt > 0 ? busyParts(runningDuring(events)(slowest.from, slowest.to)) : []
  if (busy.length) {
    out.push('', `> \`←최장\`은 \`${rows[slowestAt - 1].phase}\`와 \`${slowest.phase}\` **사이**의 ${slowest.step}s다 — 그동안 ${busy.join('와 ')}${subjectParticle(busy.at(-1))} 돌고 있었다. \`${slowest.phase}\`가 그만큼 걸렸다는 뜻이 아니다.`)
  } else if (slowest && slowest.step > 0 && /\.start$/.test(slowest.phase)) {
    out.push('', `> \`←최장\`은 앞 줄과 \`${slowest.phase}\` **사이**의 ${slowest.step}s이고, \`${slowest.phase}\`가 그만큼 걸렸다는 뜻이 아니다. 그 사이에 남은 기록이 없으므로 무엇이 그 시간을 썼는지는 이 표로 알 수 없다.`)
  }

  // 디스패치의 모양. 합계와 벽시계가 따로 있어야 "느렸다"와 "놀았다"가 갈린다.
  //
  // 왜 스크립트가 세는가: 2026-09-17 실행의 모듈 합계는 5587초인데 벽시계는
  // 1962초였고, 그 차이를 사람이 47줄에서 눈으로 복원해야 했다. 더 중요한 것은
  // **인플라이트가 0으로 떨어진 지점이 여섯 번**이라는 사실이다 — 4개씩 띄우고
  // 넷이 모두 끝나기를 기다린 모양이고, 스킬은 정확히 그것을 하지 말라고 적어
  // 두었다. 지시는 적혀 있었고 지켜지지 않았으며, 아무도 그것을 몰랐다.
  // 사후 탐지가 이 플러그인이 할 수 있는 전부이므로 여기서 한다.
  {
    const spans = attemptSpans(events)
    const unstarted = spans.unstarted ?? []
    if (!spans.length && unstarted.length) {
      // 시작이 하나도 없으면 구간을 만들 수 없다. 그래도 **블록은 낸다** —
      // 없는 블록은 "모듈이 안 돌았다"로 읽히는데, 끝은 남아 있으므로 돌기는 했다.
      out.push('', `**디스패치** 모듈 ${new Set(unstarted.map(one => one.module)).size}개 · 완료 ${unstarted.length}개 · **소요 미측정**(\`module.start\`가 없어 구간을 만들 수 없다)`)
    }
    if (spans.length) {
      const seconds = ms => Math.round(ms / 1000)
      const lastDone = spans.reduce((last, span) => Math.max(last, span.to), spans[0].to)
      const wall = lastDone - spans[0].from
      const attemptMs = spans.reduce((sum, span) => sum + (span.to - span.from), 0)
      const unfinished = spans.filter(span => span.open).length
      const moduleNames = [...new Set(spans.map(span => span.module))]
      // 번호 모듈과 그 밖의 패스(`props` 등)를 가른다 — `dispatch.end`의 수는 번호 모듈만 센다. 2026-12-22 실행은 이 줄이
      // 「모듈 19개 · 시도 19개」, 같은 표의 `dispatch.end`가 terminalOk 18이라 두 수가 왜 다른지 기록에서 읽을 수 없었다.
      const numberedCount = moduleNames.filter(name => /^\d\d-/.test(String(name))).length
      const passNames = moduleNames.filter(name => !/^\d\d-/.test(String(name)))
      const modulesText = numberedCount && passNames.length
        ? `${moduleNames.length}개(번호 모듈 ${numberedCount} · ${passNames.map(name => `\`${name}\``).join(' · ')} — \`dispatch.end\`는 번호 모듈만 센다)`
        : `${moduleNames.length}개`

      // 겹치는 구간을 합쳐 **하나라도 돌고 있던** 시간을 낸다. 벽시계에서 그것을
      // 빼면 슬롯이 통째로 빈 시간이 남는다 — 그것이 배리어의 값이다.
      //
      // 새 wave의 기준을 `>=`가 아니라 `>`로 둔다. 같은 타임스탬프로 인계되는
      // 것은 슬롯이 빈 것이 아니다 — 재시도가 앞 시도의 종료와 같은 초에 시작한
      // 기록에서 "인플라이트가 1번 0으로 떨어졌다, 유휴 0s"라는 **자기모순적인**
      // 경고가 나왔다. 배리어가 아닌 것을 배리어로 세면 이 수치 전체를 못 믿는다.
      let busy = 0
      let waves = 0
      let cursor = -Infinity
      let waveEnd = -Infinity
      const groups = []
      for (const span of spans) {
        if (span.from > waveEnd) {
          waves += 1
          groups.push([])
        }
        groups.at(-1).push(span)
        busy += Math.max(0, span.to - Math.max(span.from, cursor))
        cursor = Math.max(cursor, span.to)
        waveEnd = Math.max(waveEnd, span.to)
      }
      const idle = Math.max(0, wall - busy)

      // 끝이 묶음마다 한꺼번에 찍혔는가. 2026-11-30 full 실행은 넷을 띄운 묶음 다섯 개 모두 \`module.done\` 넷이 1초 안에
      // 찍혔다 — 리뷰어는 59~233초에 제각각 끝났는데, 오케스트레이터가 넷이 모두 돌아온 뒤에 한꺼번에 적었다. 그 시각으로
      // 세면 리뷰어 22명의 실제 합 4041초가 7944초로, 실효 동시 1.85가 3.64로 찍히고, 먼저 끝난 리뷰어가 기다린 시간은
      // 슬롯 유휴에서 사라진다(39초). 기록이 모르는 것을 숫자로 내지 않는다.
      // 셋 이상을 띄운 묶음만 본다 — 둘이 같은 순간에 끝나는 일은 실제로도 있다(같은 길이의 두 작업).
      const BATCH_SPREAD_MS = 3000
      const BATCH_MIN = 3
      const multi = groups.filter(group => group.length >= BATCH_MIN && group.every(span => !span.open))
      const batched = multi.filter(group => {
        const ends = group.map(span => span.to)
        return Math.max(...ends) - Math.min(...ends) <= BATCH_SPREAD_MS
      })
      const allBatched = multi.length > 0 && batched.length === multi.length

      // 동시에 열려 있던 시도의 최대치. 상한에 닿았는지를 기록만으로 말할 수 있게
      // 한다 — 실효 동시가 낮은 것이 상한 때문인지 배리어 때문인지가 여기서 갈린다.
      const edges = spans.flatMap(span => [{ at: span.from, delta: 1 }, { at: span.to, delta: -1 }])
        .sort((a, b) => (a.at - b.at) || (a.delta - b.delta))
      let live = 0
      let peak = 0
      for (const edge of edges) {
        live += edge.delta
        peak = Math.max(peak, live)
      }

      const unstartedNote = unstarted.length ? ` · 시작 기록 없는 완료 ${unstarted.length}개(소요 미측정)` : ''
      if (allBatched) {
        out.push('', `**디스패치** 모듈 ${modulesText} · 시도 ${spans.length}개(완료 ${spans.length - unfinished} · 미완료 ${unfinished}) · 벽시계 ${seconds(wall)}s · 최대 동시 ${peak} · **모듈별 소요 미측정**${unstartedNote}`)
        out.push('', `> **끝이 묶음마다 한꺼번에 기록됐다** — ${BATCH_MIN}개 이상을 띄운 묶음 ${multi.length}개 모두 \`module.done\`이 ${BATCH_SPREAD_MS / 1000}초 안에 몰렸다. 오케스트레이터가 묶음의 리뷰어가 모두 돌아온 뒤에 적었다는 뜻이고, 이 기록의 끝 시각은 각 리뷰어가 끝난 시각이 아니라 수집한 시각이다. 그래서 모듈별 소요, 그 합, 실효 동시, 슬롯 유휴는 이 기록으로 셀 수 없다. 먼저 끝난 리뷰어가 같은 묶음의 마지막 리뷰어를 기다린 시간도 여기 보이지 않는다.`)
      } else {
        out.push('', `**디스패치** 모듈 ${modulesText} · 시도 ${spans.length}개(완료 ${spans.length - unfinished} · 미완료 ${unfinished}) · 합 ${
          seconds(attemptMs)}s · 벽시계 ${seconds(wall)}s · 실효 동시 ${wall > 0 ? (attemptMs / wall).toFixed(2) : '—'} · 최대 동시 ${peak} · 슬롯 유휴 ${seconds(idle)}s${unstartedNote}`)
        if (batched.length) {
          out.push('', `> **묶음 ${multi.length}개 중 ${batched.length}개는 끝이 한꺼번에 기록됐다**(\`module.done\`이 ${BATCH_SPREAD_MS / 1000}초 안에 몰림). 그 묶음의 끝 시각은 수집 시각이므로, 합과 실효 동시는 실제보다 크고 슬롯 유휴는 실제보다 작다.`)
        }
      }
      if (unfinished) {
        out.push('', `> **끝을 남기지 않은 시도가 ${unfinished}개다.** 그 구간은 마지막 기록 시각까지의 **최소** 관측 시간으로 셌으므로, 합계와 실효 동시는 실제보다 작다. 시도가 정말 그때 끝났다는 뜻이 아니다.`)
      }
      if (waves > 1) {
        // 작업별 완료 알림이 없는 호스트(OpenCode·모르는 호스트)는 묶음을 한 번에 띄우고 모두 돌아온 뒤 다음 묶음을 띄우게
        // 되어 있다(steps/dispatch.md). 그 호스트에 "구간은 하나다"라고 적으면 설계대로 돈 실행이 규칙 위반으로 읽힌다
        // (2026-12-17 실행). 빈 시간은 호스트와 상관없이 그대로 센다.
        const host = hostCapabilities(events.find(event => event?.phase === 'run.start')?.host)
        const why = host.perTaskNotification
          ? '한 모듈이 끝나면 즉시 다음을 넣으라는 규칙대로면 구간은 하나다.'
          : `이 호스트(\`${host.name}\`)는 작업 하나가 끝나도 오케스트레이터를 깨우지 않아 묶음을 한 번에 띄우고 모두 돌아온 뒤 다음 묶음을 띄운다 — 구간이 여럿인 것은 그 방식대로다.`
        out.push('', `> **인플라이트가 ${waves - 1}번 0으로 떨어졌다** (연속 구간 ${waves}개). ${why} ${
          batched.length ? `기록상 묶음 사이가 빈 시간은 ${seconds(idle)}s다 — 묶음 안에서 먼저 끝난 리뷰어가 기다린 시간은 여기 들어 있지 않다.` : `비어 있는 동안 ${seconds(idle)}s가 쌓였다.`}`)
      }
    }
  }

  // 도구별 몫. `tool.start`를 넣은 목적이 여기서 눈에 보이는 값이 된다 —
  // 넷을 연달아 돌린 442초가 각각 몇 초였는지를 뺄셈으로 낸다. 모듈 이벤트가
  // 사이에 끼어도 상관없다. 짝은 이름이 아니라 열린 시작의 큐로 맞춘다.
  {
    const { runs } = toolRuns(events)
    if (runs.length) {
      const describe = one => {
        if (one.from === null) return `\`${one.name}\` 시작 기록 없음(exit ${one.exit ?? '?'})`
        if (one.to === null) return `\`${one.name}\` 끝 기록 없음`
        return `\`${one.name}\` ${Math.round((one.to - one.from) / 1000)}s(exit ${one.exit ?? '?'})`
      }
      out.push('', `**도구** ${runs.map(describe).join(' · ')}`)
    }
  }

  // 기존 구현 검색(C-6C)의 시간. 검색은 다른 모듈과 겹쳐 돌므로 단계 시간을 더하면 지연이 부풀려진다 —
  // 첫 디스패치까지, 검색 경과, 05가 검색을 기다린 시간, 전체를 따로 낸다.
  // 05가 기다린 시간은 05 차례가 왔는데(슬롯과 호출이 남았는데) 검색이 풀리지 않아 작업 대장이 잡아 둔 때(`reuse.held`)부터
  // 검색이 풀린 때까지다. 2.31.7까지는 첫 디스패치부터, 2.31.8은 슬롯이 모두 찬 때부터 재서, 둘째 묶음에서 띄워져 기다린 적
  // 없는 05도 「05 대기 47s」로 적었다(2026-12-21 실행, PR #126 리뷰). 2.31.9 이전 기록은 재지 않는다.
  // 검색을 예정하지 않은 예전 기록에는 이 줄이 없다.
  {
    const reuse = reuseState(events)
    if (reuse.required) {
      const ms = event => Date.parse(event.at)
      const secondsOf = value => `${Math.round(value / 1000)}s`
      const runStart = events.find(event => event?.phase === 'run.start')
      const firstDispatch = events.find(event => event?.phase === 'dispatch.start' || event?.phase === 'module.start')
      const searchEnd = reuse.done ?? reuse.wrapperEnd
      const search = !reuse.started ? `검색 시작 기록 없음(${reuse.state})`
        : searchEnd ? `검색 ${secondsOf(ms(searchEnd) - ms(reuse.started))}(${reuse.done ? reuse.status : reuse.state})`
          : `검색 끝 기록 없음(${reuse.state})`
      const reuseFirstStart = events.find(event => event?.phase === 'module.start' && event.module === REUSE_MODULE)
      const held = events.find(event => event?.phase === 'reuse.held' && (!reuseFirstStart || ms(event) <= ms(reuseFirstStart)))
      const waited = !reuse.released ? '05 대기 중(검색이 아직 풀리지 않았다)'
        : !recordsReuseHold(runStart?.version) ? '05 대기 미측정(05 차례에 검색이 막았는지 남기지 않은 2.31.9 이전 기록)'
          : held ? `05 대기 ${secondsOf(Math.max(0, Date.parse(reuse.releasedAt) - ms(held)))}(05 차례가 왔는데 검색이 풀리지 않은 때→검색 해제)`
            : reuseFirstStart ? '05 대기 없음(05 차례에 검색이 이미 풀렸다)'
              : '05 대기 미측정(05 시작 기록 없음)'
      out.push('', `**기존 구현 검색** ${[
        firstDispatch ? `첫 디스패치까지 ${secondsOf(ms(firstDispatch) - ms(runStart))}` : '첫 디스패치 기록 없음',
        search, waited, `전체 ${secondsOf(ms(events.at(-1)) - ms(runStart))}`,
      ].join(' · ')} — 검색은 모듈과 겹쳐 돌므로 더하지 않는다`)
    }
  }

  // 사용량. 표 상세 칸에만 두면 긴 JSON 사이에 묻혀 아무도 안 읽으므로 따로 낸다.
  //
  // 이 블록은 "숫자를 보여주는" 것이 아니라 **무엇을 근거로 그 숫자를 말하는지**를
  // 함께 내는 것이 목적이다. 어떤 패스를 덜어낼지 정하는 데 쓰일 값이라, 부분
  // 합계를 전체처럼 보이면 잘못된 것을 덜어내게 된다.
  {
    // 토큰은 음수도 소수도 아니다. 그렇지 않은 값은 없는 것으로 본다 —
    // 조용히 0으로 더하면 부분 합계가 전체처럼 보이는 바로 그 문제가 된다.
    const count = value => (Number.isInteger(value) && value >= 0 ? value : null)
    const usageOf = event => {
      const tokensIn = count(event.tokensIn)
      const tokensOut = count(event.tokensOut)
      return tokensIn === null && tokensOut === null ? null : { tokensIn, tokensOut, event }
    }
    const show = value => (value === null ? '미측정' : value.toLocaleString())

    // 마지막 run.end를 쓴다. 기록이 밀려 다시 적힌 경우 **나중 것이 정본**이고,
    // 앞의 것을 집으면 오래된 값을 전체 총량으로 내놓는다.
    let lastEnd = null
    for (let at = events.length - 1; at >= 0; at -= 1) {
      if (events[at].phase === 'run.end') { lastEnd = events[at]; break }
    }
    const endIsFinal = events[events.length - 1].phase === 'run.end'
    const total = lastEnd ? usageOf(lastEnd) : null

    // 단계별 사용량. 모듈만이 아니라 덜어낼 후보가 되는 단계 전부를 본다 —
    // 교차검증이 값을 하는지 물으려면 그 단계의 몫이 따로 있어야 한다.
    const STAGES = ['module.done', 'dispatch.end', 'script.done', 'crossverify.end', 'synthesis.end', 'render.wrote']
    const stages = events.filter(event => STAGES.includes(event.phase)).map(usageOf).filter(Boolean)
    const stageTotal = key => stages.reduce((sum, item) => sum + (item[key] ?? 0), 0)
    const stagesComplete = stages.length > 0 && stages.every(item => item.tokensIn !== null && item.tokensOut !== null)

    const extras = []
    if (lastEnd && Number.isFinite(lastEnd.tokensCacheRead)) extras.push(`캐시 읽기 ${lastEnd.tokensCacheRead.toLocaleString()}`)
    // 금액은 구독 실행에서 청구액이 아니라 정가 환산이다. "비용"으로 읽히지
    // 않도록 이름을 붙여서만 낸다.
    if (lastEnd && Number.isFinite(lastEnd.costUsd)) extras.push(`정가 환산 $${lastEnd.costUsd}`)
    const source = lastEnd?.usageSource ? ` (출처: ${lastEnd.usageSource})` : ''

    if (total) {
      // **필드가 있으면 낸다.** 0/0도 측정 결과다 — truthy로 거르면 실제로 0을
      // 쓴 실행이 "재지 못한" 실행과 같은 모습이 된다.
      out.push('', `**토큰** 입력 ${show(total.tokensIn)} · 출력 ${show(total.tokensOut)}${extras.length ? ` · ${extras.join(' · ')}` : ''}${source}`)
      if (!endIsFinal) {
        out.push('', '> **이 총량은 최종이 아닐 수 있다.** `run.end`가 마지막 줄이 아니므로 그 뒤의 사용량은 포함되지 않았다.')
      }
      if (stages.length) {
        const attributedIn = stageTotal('tokensIn')
        const unattributed = total.tokensIn === null ? null : total.tokensIn - attributedIn
        out.push('', `단계별 입력 합계 ${attributedIn.toLocaleString()} (${stages.length}개 단계)${
          unattributed === null ? '' : ` · 단계에 귀속되지 않은 ${unattributed.toLocaleString()}`}`)
      }
    } else if (stages.length) {
      // 전체 총량이 없다. 단계 합계는 **부분 합계**이고, 그렇게 부른다.
      out.push('', `**토큰(부분 합계)** 입력 ${stageTotal('tokensIn').toLocaleString()} · 출력 ${stageTotal('tokensOut').toLocaleString()}`)
      out.push('', `> **전체 총량이 아니다.** ${stages.length}개 단계만 사용량을 보고했고 \`run.end\`에는 총량이 없다.${
        stagesComplete ? '' : ' 보고한 단계 중에도 입력·출력 한쪽이 빠진 것이 있다.'} 이 값으로 두 실행을 비교하지 않는다.`)
    } else if (lastEnd?.usageSource === 'unavailable') {
      out.push('', '> **사용량을 재지 못했다.** 0이 아니라 관측되지 않았다는 뜻이다.')
    }
  }
  // 같은 이름의 필드가 줄마다 다른 타입이면 짚는다.
  //
  // `--set`은 원문으로 되돌아오는 값만 숫자로 두므로 `module=01`은 문자열,
  // `module=11`은 숫자가 된다. 그러면 모듈별로 묶거나 두 실행을 비교할 때
  // `"11"`과 `11`이 서로 다른 것으로 읽힌다. 계약은 이름을 적으라고 하지만
  // 지시는 지켜지지 않을 수 있어서, 섞인 결과를 여기서 보이게 한다.
  //
  // 한 단계가 중첩 값(`structured`)으로 정한 필드는 그 단계 안에서만 견준다. 같은 이름이어도 계약이 단계마다 다르게 정한
  // 다른 필드다 — 2026-11-10 실행의 요약은 `reuse.done`의 targets(상태별 대상 수)와 `crossverify.start`의 targets(검증
  // 대상 수)를 섞였다고 짚었다.
  {
    const types = new Map()
    for (const event of events) {
      const structured = new Set(PHASES.get(event.phase)?.structured ?? [])
      for (const [key, value] of Object.entries(event)) {
        if (value === null) continue
        const group = structured.has(key) ? `${event.phase}의 ${key}` : key
        if (!types.has(group)) types.set(group, new Set())
        types.get(group).add(typeof value)
      }
    }
    const mixed = [...types].filter(([, kinds]) => kinds.size > 1).map(([key, kinds]) => `\`${key}\`(${[...kinds].join('/')})`)
    if (mixed.length) {
      out.push('', `> **타입이 섞인 필드가 있다:** ${mixed.join(', ')}. 같은 필드를 줄마다 다른 형으로 적으면 묶거나 비교할 때 어긋난다.`)
    }
  }
  if (malformed) out.push('', `> 읽지 못한 줄 ${malformed}개.`)

  // 이 표가 어디서 왔는지 표 안에 적는다.
  //
  // 한 리포트가 71행짜리 표를 실었는데 그중 4행이 사이드카와 달랐다. 66행은
  // 바이트 단위로 같았고 네 행만 손으로 쓴 것이었는데, 그중 하나는 `clusters:8`
  // 자리에 `findings:38`이 적혀 **단위가 다른 값**이 그럴듯하게 들어앉았다.
  // 같은 리포트가 바로 위에서 "출력을 그대로 사용함"이라고 적고 있었다.
  //
  // 위조를 막을 수는 없다. 다만 **대조할 수 있게** 만들 수는 있다 — 출처 경로와
  // 이벤트 수가 표에 함께 실리면, 읽는 쪽이 같은 명령을 돌려 맞춰 볼 수 있다.
  // 경로가 표에 들어가면서 "리포트가 자기 사이드카를 못 가리킨다"는 문제도 같이
  // 없어진다.
  out.push('', `> 출처: \`${path}\` · 이벤트 ${events.length}개 · 마지막 \`${finalPhase}\`. 이 표는 그 기록에서 만든 것이고, 손으로 고치면 대조가 깨진다.`)

  const table = out.join('\n') + '\n'
  if (!has('out')) {
    process.stdout.write(table)
    process.exit(0)
  }
  // 표를 셸로 받아 옮기지 않게 파일로 쓴다(`assemble-report.mjs`가 읽는다). 표준 출력에는 쓴 자리만 낸다.
  let written
  try {
    written = writeOutFile(flag('out'), table)
  } catch (error) {
    die(`--out에 타임라인 표를 쓰지 못했다: ${flag('out')} — ${error.message}`)
  }
  process.stdout.write(`${JSON.stringify(written)}\n`)
  process.exit(0)
}

const phase = flag('phase')
if (!phase) die('--phase is required')
// 표에 없는 이름은 거부한다. 표에 없는 일을 남겨야 하면 이름을 짓지 말고 가장
// 가까운 단계의 `--set` 필드로 적는다 — 이름이 정말 부족하면 표를 고치는 것이
// 순서다 (C-9).
if (!PHASES.has(phase)) {
  die(`--phase ${JSON.stringify(phase)}는 C-9의 닫힌 목록에 없다. 쓸 수 있는 이름: ${[...PHASES.keys()].join(', ')}`)
}

/**
 * 값을 받는 세 가지 길.
 *
 * `--data`만 있던 때, 실제 실행에서 두 번 연속 깨졌다. Windows 경로의
 * 백슬래시와 한글이 섞인 JSON을 PowerShell 명령줄로 넘기려다 이렇게 됐다:
 *
 *   --data must be JSON, got "{\"path\":\"C:\\\\\\\\Users\\\\\\\\<user>\\\\..."
 *   --data must be JSON, got "{yellow:25,verdict:MERGE BLOCKED,...}"
 *
 * 두 번째는 따옴표가 통째로 사라져 JSON도 아니게 된 모습이다. 기록을 남기라고
 * 만든 도구가 **기록을 못 남기게 하는 셸 문제**를 갖고 있었던 것이고, 그 사이에
 * 다음 단계가 먼저 기록돼 이벤트 순서까지 뒤집혔다.
 *
 * 그래서 셸 인용을 아예 통과하지 않는 길을 둔다.
 *
 *   --set lines=694 --set verdict=MERGE_BLOCKED     따옴표도 중괄호도 없다
 *   --data-file payload.json                        중첩 값이 필요할 때
 *   --data '{"lines":694}'                          종전 방식, bash에서는 그대로
 *
 * 셋을 함께 주면 --data → --data-file → --set 순으로 덮어쓴다. 명령줄에 직접
 * 쓴 것이 파일보다 뒤에 오는 이유는, 급히 한 값만 바꿔 다시 돌리는 쪽이
 * 파일을 고치는 쪽보다 흔하기 때문이다.
 */
// `--data-file`은 PowerShell이 쓴 파일(BOM, UTF-16)도 받는다 — 공용 리더(`lib/read-text.mjs`)를 쓴다.

const parseObject = (raw, where) => {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    die(`${where} must be JSON, got ${JSON.stringify(String(raw).slice(0, 120))}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) die(`${where} must be a JSON object`)
  return parsed
}

const data = (() => {
  const merged = {}

  const raw = flag('data')
  if (raw) Object.assign(merged, parseObject(raw, '--data'))

  // 바깥의 `path`는 사이드카 파일을 가리킨다. 같은 이름을 쓰면 바로 아래에서
  // 다른 뜻으로 읽히므로 이름을 나눈다.
  const dataFile = flag('data-file')
  if (dataFile) {
    if (!existsSync(dataFile)) die(`--data-file not found: ${dataFile}`)
    Object.assign(merged, parseObject(readTextFile(dataFile), '--data-file'))
  }

  for (const pair of flagAll('set')) {
    const at = pair.indexOf('=')
    if (at < 1) die(`--set must be key=value, got ${JSON.stringify(pair)}`)
    const key = pair.slice(0, at)
    const value = pair.slice(at + 1)
    // 숫자로 **되돌아오는** 값만 숫자로 둔다. 왕복이 같지 않으면 문자열이다.
    //
    // 처음에는 Number()로 읽히기만 하면 숫자로 바꿨는데, 그것이 식별자를
    // 망가뜨렸다: `module=01`이 `1`이 되고 `taskId=001`도 `1`이 됐다. 모듈
    // 번호와 task ID는 세는 값이 아니라 가리키는 값이라, 앞의 0이 사라지면
    // 무엇을 가리키는지가 사라진다. `1e3`·`0x10`도 원문과 다른 것으로 바뀐다.
    //
    // `String(Number(v)) === v`는 그 셋을 전부 걸러내면서 694·41·1.5는 통과시킨다.
    const asNumber = Number(value)
    merged[key] = value === 'true' ? true
      : value === 'false' ? false
      : value === 'null' ? null
      : value !== '' && Number.isFinite(asNumber) && String(asNumber) === value ? asNumber
      : value
  }

  return merged
})()

{
  const spec = PHASES.get(phase)
  // 중첩이어야 하는 값이 스칼라로 오면 거부한다. `--set counts=total=5,verify=2`는
  // 첫 `=`에서만 잘리므로 값 전체가 문자열 하나로 남고, 그렇게 기록된 다섯 수치는
  // 다시 꺼낼 수 없다. 실제로 한 실행의 `script.done`이 그 모습으로 남았다.
  const flattened = spec.structured.filter(key => key in data && (data[key] === null || typeof data[key] !== 'object'))
  if (flattened.length) {
    die(`\`${phase}\`의 ${flattened.join(', ')}는 중첩 값이다. \`--set\`은 첫 =에서만 자르므로 값이 문자열 하나로 남는다 — \`--data-file <경로>\`로 넘겨라`)
  }
  // `render.start`의 지적 수는 routed 출력(`prepare-verification.mjs --out`)의 `counts.total`이다 — 중복 제거 뒤의
  // 후보 수. 그 파일이 있으면 여기서 센다(`dispatch.end`의 수치와 같다). 2026-11-10 full 실행은 findings 없이 남겼고
  // (full SKILL이 무엇을 넘길지 말하지 않았다) 경고만 받고 지나가 `--check`가 FAIL이 됐다. 렌더 뒤에는 이 줄을 다시
  // 남길 수 없으므로(C-9), 셀 재료도 넘긴 값도 없으면 `run.end`처럼 거부한다 — 다시 부르면 된다.
  if (phase === 'render.start') {
    const routedPath = join(timingDir, `${run}.routed.json`)
    let total
    if (existsSync(routedPath)) {
      try {
        total = readJsonFile(routedPath).counts?.total
      } catch {
        total = undefined
      }
    }
    if (Number.isInteger(total)) {
      if (data.findings !== undefined && data.findings !== total) {
        process.stderr.write(`경고: \`render.start\`에 넘긴 findings ${data.findings} → routed 출력의 counts.total ${total}. 기록으로 센 값을 남긴다(${routedPath})\n`)
      }
      data.findings = total
    } else if (data.findings === undefined) {
      die(`\`render.start\`에 findings가 없다 — 남기지 않았다. 렌더 뒤에는 이 줄을 다시 남길 수 없다. routed 출력(${routedPath})을 읽지 못했으니 \`--set findings=<routed 출력의 counts.total>\`을 붙여 다시 부른다`)
    }
  }
  // 빠진 필수 필드는 경고만 한다. 줄을 거부하면 그 단계가 통째로 사라지는데,
  // 필드 하나 빠진 기록이 없는 기록보다 낫다. `--check`가 종료 전에 다시 짚는다.
  // `dispatch.end`의 수치는 아래에서 이 스크립트가 센다 — 빠졌다고 경고하지 않는다.
  const absent = spec.required
    .filter(key => !(phase === 'dispatch.end' && DISPATCH_COUNT_KEYS.includes(key)))
    .filter(key => data[key] === undefined)
  // `run.end`는 예외다. 그 뒤에는 아무것도 덧붙이지 않으므로(C-9) 빠진 판정을 다음 줄로 고칠 길이 없다 —
  // 2026-10-12 실행은 verdict 없이 남긴 뒤 두 번째 `run.end`로 정정해 기록의 끝이 둘이 됐다. 거부해도 단계는
  // 사라지지 않는다 — 같은 명령을 verdict와 함께 다시 부르면 된다.
  if (phase === 'run.end' && absent.includes('verdict')) {
    die('`run.end`에 verdict가 없다 — 남기지 않았다. run.end 뒤에는 아무것도 덧붙이지 않으므로 빠진 판정을 고칠 수 없다. `--set verdict=<리포트의 판정>`을 붙여 다시 부른다')
  }
  // `applied`는 적용한 **번호 모듈** 수다 — Props·수학·예외·정확성 패스는 세지 않는다(C-9). 그래서 후보 수를
  // 넘을 수 없다. 2026-10-12 실행은 특수 패스까지 22로 적어(후보 20) `--check`가 "22인데 19개"라는 거짓 경고를
  // 냈다. 디스패치 전에 남기는 줄이라 거부해도 다시 부르면 된다.
  if (phase === 'modules.planned' && Number.isInteger(data.applied) && Number.isInteger(data.candidates) && data.applied > data.candidates) {
    die(`\`modules.planned\`의 applied ${data.applied}가 candidates ${data.candidates}보다 크다 — 남기지 않았다. applied는 적용한 번호 모듈만 센다(Props·수학·예외·정확성 패스는 빼고 센다)`)
  }
  // 지침 파일이 비교를 막았다는 이유에는 그 파일 경로를 남긴다. 2026-12-21 sidiz 리포트는 사용자 홈의 전역 지침을
  // "저장소 지침"이라고 적었다 — 경로가 기록에 있으면 조립이 그대로 옮긴다. 거부해도 같은 명령을 source와 함께 다시 부르면 된다.
  if (phase === 'tool.uncompared' && data.reasonCode === 'instructions') {
    if (typeof data.source !== 'string' || !data.source.trim()) {
      die('`tool.uncompared`의 reasonCode instructions에는 source(비교를 막은 지침 파일의 경로)가 필요하다 — 남기지 않았다. `--set source=<지침 파일의 절대 경로>`를 붙여 다시 부른다')
    }
    if (!existsSync(data.source)) die(`\`tool.uncompared\`의 source ${JSON.stringify(data.source)}가 없다 — 남기지 않았다. 비교를 막은 지침 파일의 실제 경로(절대 경로)를 준다`)
  }
  if (absent.length) {
    process.stderr.write(`경고: \`${phase}\`에 ${absent.join(', ')}가 없다 (C-9 표가 요구한다)\n`)
  }
  for (const { key, value, allowed } of outsideClosedValues(phase, data)) {
    process.stderr.write(`경고: \`${phase}\`의 ${key} ${JSON.stringify(value)}는 C-9의 닫힌 목록에 없다. 쓸 수 있는 값: ${allowed.join(', ')}\n`)
  }
  // 실패를 기록하려는 줄을 실패 이름 때문에 버리지는 않는다. 이름만 짚는다.
  if (data.failureClass !== undefined && !FAILURE_CLASSES.has(data.failureClass)) {
    process.stderr.write(`경고: failureClass ${JSON.stringify(data.failureClass)}는 C-9의 닫힌 목록에 없다. 쓸 수 있는 값: ${[...FAILURE_CLASSES].join(', ')}\n`)
  }
  const undeclared = undeclaredKeys(phase, data)
  if (undeclared.length) {
    const usable = [...spec.required, ...spec.structured, ...(spec.allowed ?? []), ...ALWAYS_ALLOWED]
    process.stderr.write(`경고: \`${phase}\`의 ${undeclared.join(', ')}는 C-9의 닫힌 목록에 없다. 쓸 수 있는 이름: ${usable.join(', ')}\n`)
  }
}

const { events } = readLines()

// 리포트를 쓴 기록(`render.wrote`)은 조립이 남긴다(full · fast, 2.31.9부터). 받기 전에 두 가지를 맞춰 본다:
//   - `path`의 파일이 지금 `sha256`과 같은가 — 조립한 리포트가 맞는가
//   - `verdict`가 이 실행의 렌더 결과 · 스냅숏에서 다시 고른 판정과 같은가
// 2.31.8까지는 조립이 낸 판정을 오케스트레이터가 옮겨 적었고, 조립은 `partial`을 냈는데 `render.wrote`와 `run.end`에
// 둘 다 `blocking`을 적으면 검사를 지나갔다(PR #126 리뷰에서 재현). 손으로 남긴 `render.wrote`도 같은 검사를 받는다.
if (phase === 'render.wrote' && assemblesReport(events.find(event => event?.phase === 'run.start'))) {
  const start = events.find(event => event?.phase === 'run.start')
  const by = '리포트와 이 줄은 assemble-report.mjs가 쓴다 — 손으로 남기지 말고 조립을 다시 돌린다'
  if (typeof data.sha256 !== 'string' || typeof data.verdict !== 'string') die(`\`render.wrote\`에 sha256과 verdict가 없다 — ${by}`)
  const reportPath = String(data.path)
  if (!existsSync(reportPath)) die(`\`render.wrote\`의 path ${reportPath}에 리포트가 없다 — ${by}`)
  const actual = sha256Of(reportPath)
  if (actual !== data.sha256) die(`\`render.wrote\`의 sha256이 ${reportPath}의 지금 해시(${actual.slice(0, 12)})와 다르다 — 조립한 리포트가 아니다. ${by}`)
  const recomputed = recomputedVerdict({ dir, run, runId: start.runId })
  if (recomputed.problem) die(`\`render.wrote\`의 판정을 기록에서 다시 고르지 못했다 — ${recomputed.problem}`)
  if (recomputed.verdict !== data.verdict) die(`\`render.wrote\`의 verdict ${JSON.stringify(data.verdict)}가 렌더 결과 · 스냅숏에서 다시 고른 판정 ${JSON.stringify(recomputed.verdict)}과 다르다 — ${by}`)
}

// `run.end`는 이 구간에서 조립이 남긴 판정만 받는다. 판정은 조립이 렌더 결과와 스냅숏에서 고른다 — 오케스트레이터가 다시
// 고르면 리포트의 판정과 기록의 판정이 갈린다. 조립한 뒤에 리포트를 고쳤으면 기록의 판정이 그 리포트의 것이 아니다.
if (phase === 'run.end' && typeof data.verdict === 'string') {
  const lastResume = events.map(event => event?.phase).lastIndexOf('run.resume')
  const wrote = events.slice(lastResume + 1).filter(event => event?.phase === 'render.wrote').at(-1)
  if (typeof wrote?.verdict === 'string' && wrote.verdict !== data.verdict) {
    die(`\`run.end\`의 verdict ${JSON.stringify(data.verdict)}가 리포트를 조립한 판정(render.wrote의 ${JSON.stringify(wrote.verdict)})과 다르다 — 남기지 않았다. \`--set verdict=${wrote.verdict}\`로 다시 부른다`)
  }
  if (typeof wrote?.sha256 === 'string' && typeof wrote.path === 'string') {
    const now = existsSync(wrote.path) ? sha256Of(wrote.path) : null
    if (now !== wrote.sha256) {
      die(`${wrote.path}이 조립한 리포트와 다르다(${now ? `지금 해시 ${now.slice(0, 12)}` : '파일 없음'} · 조립 ${wrote.sha256.slice(0, 12)}) — 남기지 않았다. 조립한 뒤에 리포트를 고치지 않는다 — 틀을 고쳐 assemble-report.mjs를 다시 돌린 뒤 \`run.end\`를 남긴다`)
    }
  }
}

// full 워크플로우의 producer 결과는 받는 즉시 `<run>.<모듈>.json`으로 남는다 —
// `prepare-verification.mjs --collect`가 그 파일에서 입력을 모은다. 2026-09-30 실행은
// 결과를 대화에만 들고 있다가 context 압축으로 잃었고, 세션 기록을 긁어 다시
// 조립하다 인용 하나를 망가뜨렸다. `module.done`은 모델이 반드시 남기는 줄이므로
// 파일이 없다는 사실을 여기서 알린다. 줄은 그대로 남긴다 — 경고일 뿐이다.
if (phase === 'module.done' && data.status === 'ok' && typeof data.module === 'string') {
  const workflow = events.find(event => event.phase === 'run.start')?.workflow
  const resultPath = join(timingDir, `${run}.${data.module}.json`)
  if (workflow === 'full' && !existsSync(resultPath)) {
    process.stderr.write(`경고: ${data.module}의 결과 파일이 없다: ${resultPath} — producer가 돌려준 JSON을 module.done보다 먼저 그대로 저장한다. prepare-verification.mjs --collect가 그 파일을 읽는다\n`)
  }
}

// numbered `module.done`이 한 줄도 없으면 셀 재료가 없다. 0으로 덮지 않고 넘긴
// 값을 둔다 — 디스패치 기록이 없다는 사실은 `--check`가 따로 짚는다.
const dispatchRecord = phase === 'dispatch.end' ? dispatchCounts(events) : null
if (dispatchRecord && dispatchRecord.counts.attemptsTotal > 0) {
  const { countable, counts } = dispatchRecord
  if (countable) {
    const off = DISPATCH_COUNT_KEYS
      .filter(key => data[key] !== undefined && data[key] !== counts[key])
      .map(key => `${key} ${data[key]} → 기록으로 세면 ${counts[key]}`)
    if (off.length) {
      process.stderr.write(`경고: \`dispatch.end\`에 넘긴 수치가 기록과 다르다: ${off.join(' / ')}. numbered 모듈만 센 기록의 값을 남긴다\n`)
    }
    Object.assign(data, counts)
  } else {
    process.stderr.write('경고: `module.done`의 status가 닫힌 목록 밖이라 `dispatch.end`를 기록으로 셀 수 없다. 넘긴 수치를 그대로 남긴다\n')
  }
}

// 모듈 리뷰 · 검증 · 종합이 끝날 때의 대상(`head` · `worktree`)을 여기서 잰다. 스냅숏은 시작과 끝만 견줘 「검토 도중 대상이
// 바뀌었다」고만 말할 수 있었다 — 2026-12-22 storage-mesh-sort 실행은 종합이 끝난 뒤에 커밋이 들어왔는데, 리포트는 지적이
// 시작 때 코드에서 나왔는지 가르지 못했다. 리뷰를 시작한 저장소 폴더(`run.start`의 `repoPath`)를 잰다 — 이 줄을 부른 폴더가
// 아니다. 같은 저장소의 다른 worktree(비교할 트리)는 root commit이 같아, 부른 폴더를 재면 그쪽 HEAD가 남았다(PR #127 리뷰).
// 그 폴더가 지금도 같은 저장소(root commit이 `repoRoot`와 같다)일 때만 잰다. 폴더를 남기지 않은 예전 기록과 재지 못한
// 때에는 남기지 않는다. 넘긴 값은 버린다 — 잰 값과 주장한 값을 같은 자리에 두지 않는다(아래 MEASURED와 같은 이유).
//
// 시작 때와 다르면 그때 바뀐 파일(시작 때의 작업 트리와 견준다, `changedSince`)도 남긴다. 스냅숏은 끝의 대상만 견주므로, 단계
// 끝에 바뀌어 있다가 스냅숏 전에 되돌아오면 무엇이 바뀌었는지 남지 않았다(PR #127 리뷰).
const TARGET_CHECKPOINTS = new Set(['dispatch.end', 'crossverify.end', 'synthesis.end'])
const CHECKPOINT_FILE_LIMIT = 1000
if (TARGET_CHECKPOINTS.has(phase)) {
  if ('target' in data) {
    process.stderr.write(`참고: \`${phase}\`에 넘긴 target은 버린다 — 이 스크립트가 지금 대상을 잰다\n`)
    delete data.target
  }
  const start = events.find(event => event?.phase === 'run.start')
  if (typeof start?.repoPath === 'string' && typeof start.repoRoot === 'string') {
    try {
      if (repoIdentity(start.repoPath).root === start.repoRoot) {
        const exclude = runOutputs(dir, run)
        const { head, worktree } = currentTarget(start.repoPath, { exclude })
        data.target = { head, worktree }
        if (head !== start.head || worktree !== start.worktree) {
          let files = null
          try {
            const recordPath = join(dir, '.timing', `${run}.target.json`)
            const record = existsSync(recordPath) ? readJsonFile(recordPath) : null
            files = changedSince(start.repoPath, start.head, { exclude, startEntries: startEntriesOf(record, start) }).files
          } catch {
            // 바뀐 파일을 재지 못했다 — 모른다고 남긴다
          }
          // 목록이 상한을 넘으면 잘라 두고 수를 함께 남긴다 — 스냅숏은 잘린 목록을 합치지 않는다
          Object.assign(data.target, files === null ? { files: null, fileCount: null } : { files: files.slice(0, CHECKPOINT_FILE_LIMIT), fileCount: files.length })
        }
      }
    } catch {
      // 그 폴더가 없거나 git 저장소가 아니다 — 대상을 모르면 남기지 않는다
    }
  }
}

// 끝난 타임라인에 새 실행을 이어붙이지 않는다.
//
// 파일 이름은 리포트 basename이고 그것은 날짜까지만 담는다. 같은 날 같은
// 브랜치를 두 번 리뷰하면 **두 실행이 한 파일에 섞인다** — 단계가 두 벌씩
// 들어가고, 합계는 두 실행의 합이 되고, 어느 줄이 어느 실행인지 가릴 수 없다.
// 토큰을 줄이려면 같은 대상을 반복해서 재야 하므로, 하필 그 용도에서 가장
// 먼저 깨진다.
if (phase === 'run.start' && events.length && events[events.length - 1].phase === 'run.end') {
  die(`이미 끝난 타임라인이다(${path}). 새 실행은 다른 --run 이름으로 남겨라 — 같은 파일에 이어붙이면 두 실행이 섞인다`)
}

mkdirSync(timingDir, { recursive: true })
// 시각·순번·경과를 **여기서** 만든다. 호출자가 같은 이름으로 값을 넘겨도
// 버린다 — 측정한 값과 주장한 값이 같은 자리에 있으면, 나중에 읽는 사람이
// 둘을 구분할 방법이 없다.
const MEASURED = new Set(['at', 'seq', 'sinceStartSec', 'phase'])
const claimed = Object.fromEntries(Object.entries(data).filter(([key]) => !MEASURED.has(key)))
// 순번은 지금까지 쓴 줄 수로 정한다. 두 프로세스가 같은 순간 읽고 쓰면 같은 번호가 두 줄에 붙는다 — 2026-10-06·
// 10-13 실행의 기록에 그런 줄이 있다. 그래서 잠금 안에서 다시 읽고, 번호를 정하고, 덧붙인다.
let line
try {
  line = withFileLock(`${path}.lock`, () => {
    const current = readLines().events
    const at = new Date()
    const startedAt = current.length ? new Date(current[0].at) : at
    const text = JSON.stringify({
      at: at.toISOString(),
      seq: current.length + 1,
      sinceStartSec: Math.round((at.getTime() - startedAt.getTime()) / 1000),
      phase,
      ...claimed,
    })
    appendFileSync(path, text + '\n', 'utf8')
    return text
  })
} catch (error) {
  die(`${phase}를 남기지 못했다 — ${error.message}`)
}
process.stdout.write(line + '\n')
