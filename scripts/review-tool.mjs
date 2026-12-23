#!/usr/bin/env node
// lint·typecheck·test 같은 도구를 돌리고, 시작과 끝을 스크립트가 직접 남긴다(C-6·C-9).
//
// 왜 있는가: 도구의 시작·끝을 오케스트레이터가 남기면, 그 시각은 도구가 돈 시각이 아니라 오케스트레이터가
// 깨어난 시각이다. 2026-10-12 실행(OpenCode)은 세 도구의 `tool.start`를 같은 초에, `tool.done`을 6분 뒤 같은
// 초에 남겨 세 도구가 모두 416초로 기록됐다 — 어느 도구가 얼마나 걸렸는지 기록에 없다. 이 스크립트가 돌리기
// 직전과 끝난 직후에 남기므로, 몇 개를 함께 불러도 도구마다 실제 시각이 남는다.
//
// Usage:
//   review-tool.mjs --dir D --run R --name <lint|typecheck|test|…> [--repo .] [--timeout 1800] [--attempt N] -- <명령> [인자…]
//   review-tool.mjs … --shell -- "<셸 명령 문자열 하나>"     (Windows의 npm처럼 셸이 필요한 명령)
//   review-tool.mjs … --repo <비교할 트리> --compares <실패한 호출의 callId> --tree <merge-base|merged|base-tip> -- <명령>
//       실패한 호출을 다른 트리에서 다시 돌리는 비교 호출이다. 어느 실패의 비교인지와 어떤 트리인지를 기록에 남긴다 —
//       흐름(review-flow)은 이 둘이 있는 호출만 비교로 센다. `treeSha`로는 합친 트리와 base 끝을 가를 수 없다
//
// 명령은 수정 옵션 없이 준다(C-6, 00-9) — 이 스크립트는 명령을 고치지 않는다. 출력은 호출마다
// `.timing/<run>.tool.<name>.<callId>.log`에 남기고, 표준 출력에는 callId·종료 코드·걸린 시간·로그 경로·끝부분
// 줄을 JSON으로 낸다. baseline은 그 트리를 `--repo`로 주고 같은 `--name`으로 돌린다 — 로그가 따로 남고
// `treeSha`로 갈린다. 실패 수와 baseline 대비는 그 로그로 리포트의 `도구 실행 결과`에 적는다. 시간 상한을
// 넘기면 도구가 띄운 프로세스까지 끊는다. 도구가 실패해도 이 스크립트는 0으로 끝난다 — 실패는 기록할
// 결과이지 이 스크립트의 실패가 아니다.
//
//   review-tool.mjs … --detach -- <명령>          띄우고 바로 돌아온다. 끝(`tool.done`)은 띄운 프로세스가 남긴다
//   review-tool.mjs … --detach --queue -- <명령>  띄우고 바로 돌아오되, 이 실행에서 앞서 띄운 도구가 끝난 뒤에 시작한다
//       부른 순서대로 하나씩 돈다. 띄울 때는 `tool.queued`를, 실제로 시작할 때 `tool.start`를 남긴다 — 걸린 시간에
//       차례를 기다린 시간이 섞이지 않는다
//   review-tool.mjs --dir D --run R --wait [--timeout 3600] [--out <파일>]   이 실행에서 띄운 도구가 모두 끝나기를 기다린다
//       `--out`: 같은 결과를 그 파일에도 쓴다. 흐름(review-flow)은 이 파일로 결과를 받았는지 본다 — 도구가 끝난 것과
//       오케스트레이터가 결과를 받아 읽은 것은 다르다(PR #117 리뷰: 일찍 끝난 도구는 결과 읽기 지시가 통째로 빠졌다)
//       기존 구현 검색(`--name reuse-search`, C-6C)은 기다리지 않고 `notWaited`로만 알린다 — 도구가 아니다
//
// 왜 `--detach`인가: 한 차례에 띄운 호출이 전부 끝나야 다음 차례로 넘어가는 호스트(OpenCode)에서 도구를 모듈
// 리뷰와 같은 차례에 돌리면, 모듈이 끝나도 가장 긴 도구가 끝날 때까지 다음 모듈을 띄우지 못한다. 2026-10-13의
// 두 실행에서 `npm test`가 그렇게 4분과 6.5분을 막았다. 띄워 두고 돌아오면 그 차례는 모듈만 기다린다.
//
// 왜 `--queue`인가: 대상 저장소가 로컬 검사를 한 번에 하나만 돌리라고 정해 두면(michelo.studio `AGENTS.md` —
// 함께 띄우면 메모리가 모자라 검사가 멈춘다) 오케스트레이터는 도구를 하나 띄우고 끝나기를 기다린 뒤 다음을 띄운다.
// 2026-12-09의 두 실행이 그렇게 첫 리뷰어를 1,567초와 631초에 띄웠다(도구를 기다린 시간 1,283초 · 237초). 차례를
// 이 스크립트가 지키면 오케스트레이터는 셋을 연달아 띄우고 바로 모듈 리뷰로 간다.
//
// 실패하면 출력에서 실패한 자리를 읽어(`failures`) 이 변경이 바꾼 파일·바꾸지 않은 파일·저장소가 추적하지 않는
// 파일로 가른다(`scripts/lib/tool-failures.mjs`). 결과는 호출마다 `.timing/<run>.tool.<name>.<callId>.json`에도
// 남는다 — `--wait`가 거기서 모은다.

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { writeTextAtomic } from './lib/atomic-write.mjs'
import { readJsonFile } from './lib/read-text.mjs'
import { withFileLock } from './lib/file-lock.mjs'
import { TOOL_COMPARISON_TREES, replacementOf, toolPackageRoots } from './lib/flow-steps.mjs'
import { packageManagerOf } from './lib/package-manager.mjs'
import { REUSE_TOOL_NAME } from './lib/reuse-state.mjs'
import { logPhase, readEvents, recordPhase, requireStartedTimeline } from './lib/run-record.mjs'
import { currentTarget, runOutputs } from './lib/run-identity.mjs'
import { classifyFailures, failureCounts, failureLocations, outputSummary } from './lib/tool-failures.mjs'
import { windowsCommandLine } from './lib/windows-arg.mjs'

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const argv = process.argv.slice(2)
const separator = argv.indexOf('--')
const flags = separator === -1 ? argv : argv.slice(0, separator)
let command = separator === -1 ? [] : argv.slice(separator + 1)

// `call-id`는 `--detach`가 띄운 프로세스에 넘기는 값이다 — 부모가 이미 잡아 둔 로그와 `tool.start`를 이어 쓴다.
const VALUE_FLAGS = new Set(['dir', 'run', 'name', 'repo', 'package-root', 'allow-folder', 'timeout', 'attempt', 'call-id', 'out', 'compares', 'tree'])
const BOOL_FLAGS = new Set(['shell', 'detach', 'wait', 'queue'])
const values = new Map()
for (let at = 0; at < flags.length; at += 1) {
  const arg = flags[at]
  if (!arg.startsWith('--')) die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싸고, 명령은 -- 뒤에 둔다`)
  const name = arg.slice(2)
  if (values.has(name)) die(`--${name}이 두 번 왔다`)
  if (BOOL_FLAGS.has(name)) {
    values.set(name, true)
    continue
  }
  if (!VALUE_FLAGS.has(name)) die(`unknown flag ${arg}`)
  const value = flags[at + 1]
  if (value === undefined || value.startsWith('--')) die(`${arg} needs a value`)
  values.set(name, value)
  at += 1
}

const dir = values.get('dir')
const run = values.get('run')
const sidecar = requireStartedTimeline(dir, run)

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const resultPathOf = (tool, id) => join(dir, '.timing', `${run}.tool.${tool}.${id}.json`)
// 띄운 쪽이 적는 pid. 띄우는 동안은 띄우는 프로세스의 것, 띄운 뒤에는 띄워진 프로세스의 것이다 — 띄워진 프로세스가
// 결과 파일을 쓰기 전에도 살아 있는지 알 수 있다. 띄워진 프로세스는 이 파일을 쓰지 않는다(두 쪽이 쓰면 덮어쓴다).
const pidPathOf = (tool, id) => join(dir, '.timing', `${run}.tool.${tool}.${id}.pid`)
// 지금 도는 차례를 가진 호출(`--queue`) — 한 번에 하나만 가진다.
const slotPath = join(dir, '.timing', `${run}.tool.slot`)
const readJsonOrNull = path => {
  try {
    return readJsonFile(path)
  } catch {
    return null
  }
}
const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM' // 있지만 신호를 보낼 권한이 없다
  }
}

/** 결과 파일 — 띄운 프로세스가 차례를 기다리는 동안(`queued`)과 도는 동안(`running`) 제 pid를, 끝나면 결과를 담는다. */
function readResult(tool, id) {
  try {
    return readJsonFile(resultPathOf(tool, id))
  } catch {
    return null // 아직 없거나 쓰는 중이다
  }
}
const STARTUP_GRACE_MS = 30000
/**
 * 끝나지 않은 호출이 아직 살아 있는가. 결과 파일의 pid, 없으면 띄운 쪽이 적어 둔 pid가 살아 있으면 `alive`다.
 * 둘 다 없을 때만(`--detach` 없이 돌린 호출이 결과 파일을 쓰기 전) 시작한 지 30초까지 `alive`로 본다.
 *
 * 시각만으로 판정하지 않는 이유: 띄워진 프로세스가 30초 넘게 늦게 깨어나면 뒤의 도구가 그것을 사라졌다고 보고 먼저
 * 시작했고, 늦게 깨어난 도구가 이어서 시작해 둘이 함께 돌았다(PR #119 리뷰 — typecheck 시작 → lint 시작 순으로 기록됐다).
 */
function liveness(call, since) {
  const result = readResult(call.name, call.callId)
  if ((result?.status === 'running' || result?.status === 'queued') && Number.isInteger(result.pid)) {
    return alive(result.pid) ? { alive: true } : { alive: false, reason: `프로세스(pid ${result.pid})가 끝을 남기지 못하고 사라졌다` }
  }
  const launched = readJsonOrNull(pidPathOf(call.name, call.callId))
  if (Number.isInteger(launched?.pid)) {
    return alive(launched.pid) ? { alive: true } : { alive: false, reason: `띄운 프로세스(pid ${launched.pid})가 시작을 남기기 전에 사라졌다` }
  }
  if (Date.now() - Date.parse(since) < STARTUP_GRACE_MS) return { alive: true }
  return { alive: false, reason: '시작은 기록됐지만 도는 흔적(결과 파일)이 없다' }
}
/** 이 실행이 띄운 호출 — `tool.queued`(차례를 기다리는 중)와 `tool.start`를 callId로 하나로 본다. 띄운 순서다. */
function launchedCalls(events) {
  const calls = new Map()
  for (const event of events) {
    if ((event?.phase !== 'tool.start' && event?.phase !== 'tool.queued') || typeof event.callId !== 'string' || typeof event.name !== 'string') continue
    if (!calls.has(event.callId)) calls.set(event.callId, { name: event.name, callId: event.callId, at: event.at, seq: event.seq })
  }
  return [...calls.values()]
}

/**
 * 이 실행에서 시작한 도구가 모두 끝나기를 기다린다. 끝은 기록의 `tool.done`(같은 `callId`)이다.
 *
 * 끝을 남기지 못하고 사라진 도구는 기다리지 않는다 — 결과 파일의 `pid`가 살아 있지 않거나, 시작한 지 30초가
 * 지나도록 결과 파일이 생기지 않았으면 `lost`다. 그 도구는 다시 돌린다.
 */
function waitForTools(limitSec) {
  const deadline = Date.now() + limitSec * 1000
  for (;;) {
    const events = readEvents(sidecar)
    const ended = new Map(events.filter(event => event?.phase === 'tool.done' && typeof event.callId === 'string').map(event => [event.callId, event]))
    // 돌지 않은 호출을 다시 돌렸으면(또는 돌리지 않기로 했으면) 무엇이 대신했는지 함께 낸다 — 흐름이 이것으로 기다림을 끝낸다.
    const gone = (call, reason) => {
      const replacedBy = replacementOf(events, call.callId)
      return { ...call, reason, ...(replacedBy ? { replacedBy } : {}) }
    }
    const done = []
    const running = []
    const lost = []
    const notWaited = []
    for (const start of launchedCalls(events)) {
      const call = { name: start.name, callId: start.callId }
      // 기존 구현 검색(C-6C)은 lint·test가 아니다 — 상태는 reuse.* 기록이 말하고, 05를 위한 기다림은 review-reuse.mjs wait가 한다.
      // 여기서 기다리면 도구 결과를 쓰려다 검색까지 기다리고, 유실된 검색을 05가 돈 뒤에 다시 돌리라고 안내하게 된다.
      if (start.name === REUSE_TOOL_NAME) {
        notWaited.push({ ...call, reason: '기존 구현 검색은 도구가 아니다 — 상태는 reuse.* 기록과 스냅숏이 말하고, 05를 위한 기다림은 review-reuse.mjs wait가 한다' })
        continue
      }
      if (ended.has(start.callId)) {
        // 띄우지 못한 호출의 끝이다 — 돌지 않았으므로 결과가 아니라 다시 돌릴 대상이다.
        if (ended.get(start.callId).launched === false) {
          lost.push(gone(call, '프로세스를 띄우지 못했다 — 돌지 않았다'))
          continue
        }
        const result = readResult(start.name, start.callId)
        // 끝(`tool.done`)을 남긴 직후, 결과 파일을 쓰기 전일 수 있다 — 끝을 남긴 지 5초까지는 결과 파일을 기다린다.
        // 기다리지 않으면 방금 끝난 도구가 종료 코드 없이 "결과 파일이 없다"로 나간다.
        if (result?.status !== 'done' && Date.now() - Date.parse(ended.get(start.callId).at) < 5000) {
          running.push(call)
          continue
        }
        done.push(result?.status === 'done' ? result.output : { ...call, note: '결과 파일이 없다 — 로그를 본다' })
        continue
      }
      const state = liveness(call, start.at)
      if (state.alive) running.push(call)
      else lost.push(gone(call, state.reason))
    }
    if (!running.length || Date.now() > deadline) return { done, running, lost, timedOut: running.length > 0, ...(notWaited.length ? { notWaited } : {}) }
    sleep(1000)
  }
}

// 띄워 둔 도구를 기다린다. 리포트의 `도구 실행 결과`를 쓰기 전에 부른다.
if (values.get('wait') === true) {
  if (command.length || values.has('name') || values.has('detach') || values.has('queue')) die('--wait는 --dir·--run(·--timeout·--out)만 받는다 — 이 실행에서 시작한 도구가 모두 끝나기를 기다린다')
  const limitSec = Number(values.get('timeout') ?? 3600)
  if (!Number.isFinite(limitSec) || limitSec <= 0) die('--timeout은 양수(초)다')
  const outcome = waitForTools(limitSec)
  const text = `${JSON.stringify(outcome, null, 2)}\n`
  if (values.has('out')) {
    try {
      writeTextAtomic(values.get('out'), text)
    } catch (error) {
      die(`--out에 결과를 쓰지 못했다: ${values.get('out')} — ${error.message}`)
    }
  }
  process.stdout.write(text)
  // 다시 돌렸거나 돌리지 않기로 한 호출은 더 할 일이 없다 — 남은 것만 알리고, 남은 것이 있을 때만 실패로 끝난다.
  const toRerun = outcome.lost.filter(call => !call.replacedBy)
  if (toRerun.length) process.stderr.write(`끝을 남기지 못한 도구가 있다: ${toRerun.map(call => `${call.name}(${call.callId})`).join(', ')} — 그 도구는 --detach 없이 다시 돌린다\n`)
  if (outcome.timedOut) process.stderr.write(`${limitSec}초 안에 끝나지 않은 도구가 있다: ${outcome.running.map(call => `${call.name}(${call.callId})`).join(', ')}\n`)
  process.exit(toRerun.length || outcome.timedOut ? 1 : 0)
}

const name = values.get('name')
if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) die('--name <도구 이름>이 필요하다(lint·typecheck·test·build처럼 소문자와 -)')
const repo = values.get('repo') ?? process.cwd()
let shell = values.get('shell') === true

// 패키지 루트에서 돌린다. 2026-12-09 실행은 오케스트레이터가 test를 `npm --prefix apps/frontend exec -- vitest …`로 짜서
// 저장소 루트에서 돌렸다 — 설정의 경로 별칭이 풀리지 않아 실패했고, 루트에 node_modules가 생겼다. 같은 버전의 다음
// 실행은 `npm --prefix apps/frontend run test`로 통과했다. 실행 폴더와 명령을 이 스크립트가 정하면 호출마다 달라지지 않는다.
const packageRoot = values.get('package-root')?.replaceAll('\\', '/').replace(/(?<=.)\/+$/, '') || undefined
let runCwd = repo
let skipNoScript = false
if (values.has('package-root')) {
  if (!packageRoot || isAbsolute(packageRoot) || packageRoot.split('/').includes('..')) die(`--package-root는 저장소 안의 폴더를 저장소 루트 기준으로 준다(받은 값 ${JSON.stringify(values.get('package-root'))})`)
  runCwd = resolve(repo, packageRoot)
  const manifestPath = join(runCwd, 'package.json')
  if (!existsSync(manifestPath)) die(`--package-root ${packageRoot}: 그 폴더에 package.json이 없다(${manifestPath})`)
  if (!command.length) {
    let scripts
    try {
      scripts = readJsonFile(manifestPath)?.scripts ?? {}
    } catch (error) {
      die(`--package-root ${packageRoot}: package.json을 읽지 못했다 — ${error.message}`)
    }
    if (typeof scripts[name] === 'string' && scripts[name].trim() !== '') {
      command = [`${packageManagerOf(runCwd, repo)} run ${name}`]
      shell = true
    } else {
      skipNoScript = true
    }
  }
}
// 목록 밖의 폴더는 대상 저장소 지시가 그 폴더를 정해 두었을 때만 `--allow-folder "<지시 파일과 내용>"`으로 받는다(검사를
// 저장소 루트에서 돌리게 한 저장소 — `turbo run lint` 등). 근거는 기록에 남는다. 2.31.3은 `--package-root`만 주면 받았다 —
// 오케스트레이터가 지시 없이 `--package-root .`를 붙여 `npm --prefix apps/frontend exec -- vitest`를 부르면 2026-12-09의
// 17:14 호출과 같은 틀린 결과가 다시 난다.
// 도구는 패키지 루트에서만 돈다. 2026-12-09 실행은 `npx vitest run …`을 저장소 루트에서 돌렸다 — 설치본을 찾지 못한 npx가
// 다른 버전을 내려받아 돌렸고, 그 저장소의 설정을 읽지 않아 테스트 21개 중 15개가 변경과 관계없이 실패했다. preflight가
// 남긴 범위가 있을 때만 본다(없으면 이 스크립트를 따로 부른 것이다). 비교할 트리도 git 작업 트리이므로 같은 방법으로 본다.
// 기존 구현 검색은 플러그인 자신의 스크립트를 저장소 루트에서 돌리는 호출이라 보지 않는다.
const folderReason = typeof values.get('allow-folder') === 'string' ? values.get('allow-folder').trim() : undefined
if (values.has('allow-folder') && !folderReason) die('--allow-folder에는 그 폴더에서 돌리라고 정한 대상 저장소 지시를 적는다(예: "AGENTS.md: lint는 저장소 루트에서 turbo run lint")')
if (name !== REUSE_TOOL_NAME && !folderReason) {
  let scope = null
  try {
    scope = readJsonFile(join(dir, '.timing', `${run}.scope.json`))
  } catch {
    // preflight를 거치지 않았다
  }
  if (Array.isArray(scope?.packageRoots)) {
    const allowed = toolPackageRoots(scope.packageRoots, scope.files)
    let prefix = null
    try {
      prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: runCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().replace(/\/+$/, '') || '.'
    } catch {
      // git 작업 트리가 아니다 — 아래에서 트리를 읽지 못해 멈춘다
    }
    if (prefix !== null && !allowed.includes(prefix)) {
      die(`실행 폴더 ${prefix}는 도구를 돌릴 패키지 루트(${allowed.join(', ') || '없음'})가 아니다 — --package-root <그 목록의 폴더>를 준다. 대상 저장소 지시가 이 폴더에서 돌리라고 정해 두었을 때만 --allow-folder "<지시 파일과 내용>"을 함께 준다(비교 호출은 --repo <비교할 트리> --package-root <패키지 루트>). 저장소 루트에서 npm --prefix … exec나 npx로 도구를 부르지 않는다`)
    }
  }
}
if (!command.length && !skipNoScript) die('돌릴 명령을 -- 뒤에 준다 — --package-root <폴더>를 주면 그 package.json의 스크립트를 돌린다')
if (shell && command.length !== 1) {
  die(`--shell은 셸 명령 문자열 하나를 받는다(받은 인자 ${command.length}개) — 인자 배열을 이어 붙이면 인자 안의 공백이 다시 쪼개진다`)
}
const timeoutSec = Number(values.get('timeout') ?? 1800)
if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) die('--timeout은 양수(초)다')
// 타이머의 상한(2^31-1ms)을 넘기면 Node는 1ms로 바꿔 버린다 — 도구가 시작하자마자 끊긴다.
if (timeoutSec * 1000 > 2 ** 31 - 1) die('--timeout은 2147483초(약 24일)보다 짧아야 한다')
const attempt = values.has('attempt') ? Number(values.get('attempt')) : 1
if (!Number.isInteger(attempt) || attempt < 1) die('--attempt는 1 이상의 정수다')
// 차례를 기다리는 호출은 띄워 두는 호출이다 — 부른 쪽이 기다리면 차례를 스크립트에 맡기는 뜻이 없다.
const queue = values.get('queue') === true
if (queue && values.get('detach') !== true && !values.has('call-id')) die('--queue는 --detach와 함께 준다 — 띄우고 바로 돌아오며, 앞서 띄운 도구가 끝난 뒤에 시작한다')

// 비교 호출: 어느 실패한 호출을, 어떤 트리에서 다시 돌리는가. 둘은 함께 온다.
const compares = values.get('compares')
const tree = values.get('tree')
if ((compares === undefined) !== (tree === undefined)) die('--compares <실패한 호출의 callId>와 --tree <' + TOOL_COMPARISON_TREES.join('|') + '>는 함께 준다')
if (compares !== undefined) {
  if (!TOOL_COMPARISON_TREES.includes(tree)) die(`--tree는 ${TOOL_COMPARISON_TREES.join(' · ')} 중 하나다(받은 값 ${JSON.stringify(tree)})`)
  const target = readEvents(sidecar).find(event => event?.phase === 'tool.start' && event.callId === compares)
  if (!target) die(`--compares ${compares}: 이 실행에 그 callId로 시작한 도구가 없다`)
  if (target.name !== name) die(`--compares ${compares}는 ${target.name} 호출이다 — 비교는 같은 --name으로 돌린다(받은 이름 ${name})`)
  if (target.compares !== undefined) die(`--compares ${compares}는 그 자신이 비교 호출이다 — 처음 실패한 호출의 callId를 준다`)
}
// 돌린 명령. 같은 이름의 호출이 여럿일 때(패키지 루트마다 test) 어느 범위의 결과인지 가른다.
const commandText = shell ? command[0] : command.join(' ')
const comparison = { ...(compares === undefined ? {} : { compares, tree }), ...(packageRoot ? { packageRoot } : {}), ...(folderReason ? { folderReason } : {}) }

// 스크립트가 없으면 돌리지 않는다. 이유는 이 스크립트가 남긴다 — 오케스트레이터가 package.json을 읽고 따로 적지 않는다.
if (skipNoScript) {
  const where = `${packageRoot === '.' ? '' : `${packageRoot}/`}package.json`
  logPhase(dir, run, 'tool.skipped', { name, reasonCode: 'no-script', reason: `${where}에 ${name} 스크립트가 없다` })
  process.stdout.write(`${JSON.stringify({ name, skipped: true, reasonCode: 'no-script', packageRoot }, null, 2)}
`)
  process.exit(0)
}

// 어느 대상에서 잰 결과인지(C-9 `treeSha` · `worktree`). preflight · 스냅숏과 같은 함수로 잰다 — 커밋만 보면 커밋하지
// 않은 변경이 빠진다. 이 실행이 쓰는 기록 폴더(`.timing/`)와 리포트는 대상이 아니다. 재지 못하면 돌리지 않는다 — 출처
// 없는 수치가 된다.
const measureTarget = () => {
  const { head, worktree } = currentTarget(repo, { exclude: runOutputs(dir, run) })
  return { head, worktree }
}
const readTarget = () => {
  try {
    return measureTarget()
  } catch (error) {
    return die(`도구를 돌릴 트리를 읽지 못했다(--repo ${repo}): ${String(error.stderr || error.message).trim()}`)
  }
}
// 차례를 기다린 호출은 시작하기 직전에 다시 읽는다 — 기다리는 동안 커밋이 바뀌면 도구는 새 커밋에서 도는데 결과는
// 띄울 때의 커밋으로 적혔다(PR #119 리뷰).
let target = readTarget()
let treeSha = target.head

// 시간 상한을 넘기면 **도구가 띄운 프로세스까지** 끊는다. 직접 띄운 프로세스만 끊으면(`spawnSync`의 timeout이
// 그렇다) `npm test`의 셸이나 러너만 죽고 그 아래 실제 도구는 계속 돈다 — Windows에서 `--shell --timeout 1`로
// 띄운 도구가 4초 뒤에도 파일을 만들었다. 끊었다고 기록한 도구가 다음 시도와 겹쳐 돌면 두 시도의 출력과
// 자원이 섞인다.
// - Windows: `taskkill /T /F`로 그 프로세스와 그 아래를 함께 끊는다
// - 그 밖: 도구를 제 프로세스 그룹으로 띄우고 그룹 전체에 신호를 보낸다(SIGTERM, 그래도 남으면 SIGKILL).
//   그룹을 따로 두면 호스트가 이 스크립트의 그룹에 보낸 종료 신호가 도구에 닿지 않으므로, 이 스크립트가 받은
//   종료 신호를 도구의 그룹에 넘긴다. 그때는 `tool.done`을 남기지 않는다 — 시작만 남은 도구가 "돌렸고 끝내지
//   못했다"는 기록이다(C-9)
// 신호를 무시한 프로세스가 출력 파이프를 붙잡고 있으면 끝(close)이 오지 않는다 — 기다림에도 상한을 둔다.
const WINDOWS = process.platform === 'win32'
const KILL_GRACE_MS = 5000
const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP']

const runTool = () => new Promise(resolve => {
  // npx는 설치본을 찾지 못하면 터미널이 없을 때 묻지 않고 내려받는다. 리뷰 중에는 내려받지 않고 실패하게 한다
  // (`npx canceled due to missing packages and no YES option`) — 내려받은 다른 버전이 돌면 결과가 그 프로젝트의 것이 아니다.
  // 그것만으로는 모자라다 — 한 번 내려받은 패키지는 npm 캐시의 `_npx`에 남아, 다음부터는 묻지도 내려받지도 않고 돈다.
  // 2026-12-14에 이 머신에서 확인했다: 12-09에 내려받은 vitest 5.1.2가 `npm_config_yes=false`인데도 저장소 루트에서 돌았다.
  // 캐시를 이 스크립트만 쓰는 폴더로 돌리면 npx는 그 폴더의 `_npx`만 보므로, 그 프로젝트에 설치된 것만 돈다. 스크립트가
  // `npm install`을 부르는 저장소는 그 설치가 이 폴더를 캐시로 쓴다(느려질 뿐 결과는 같다).
  const npxCache = join(tmpdir(), 'review-tool-npm-cache')
  mkdirSync(npxCache, { recursive: true })
  const options = { cwd: runCwd, env: { ...process.env, npm_config_yes: 'false', npm_config_cache: npxCache }, windowsHide: true, detached: !WINDOWS, stdio: ['ignore', 'pipe', 'pipe'] }
  const child = shell ? spawn(command[0], { ...options, shell: true }) : spawn(command[0], command.slice(1), options)
  const stdout = []
  const stderr = []
  child.stdout.on('data', chunk => stdout.push(chunk))
  child.stderr.on('data', chunk => stderr.push(chunk))
  let timedOut = false
  let spawnError = null
  let settled = false
  const timers = []
  const later = (fn, ms) => timers.push(setTimeout(fn, ms))
  const killTree = signal => {
    if (child.pid === undefined) return
    if (WINDOWS) {
      // 이미 끝난 pid에는 다시 보내지 않는다 — 그 번호를 다른 프로세스가 받았을 수 있다.
      if (child.exitCode === null && child.signalCode === null) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      }
      return
    }
    try {
      process.kill(-child.pid, signal)
    } catch {
      // 그룹이 이미 비었다
    }
  }
  const onSignal = signal => {
    killTree(signal)
    process.exit(128 + (constants.signals[signal] ?? 0))
  }
  const finish = (code, signal) => {
    if (settled) return
    settled = true
    timers.forEach(clearTimeout)
    for (const signal of FORWARDED) process.off(signal, onSignal)
    resolve({ code, signal, timedOut, spawnError, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
  }
  for (const signal of FORWARDED) process.on(signal, onSignal)
  child.on('error', error => {
    spawnError = `${error.code ?? ''} ${error.message}`.trim()
    if (child.pid === undefined) finish(null, null) // 띄우지도 못했다
  })
  child.on('close', (code, signal) => finish(code, signal))
  later(() => {
    timedOut = true
    killTree('SIGTERM')
    later(() => {
      killTree('SIGKILL')
      later(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        child.unref()
        finish(child.exitCode, child.signalCode)
      }, KILL_GRACE_MS)
    }, KILL_GRACE_MS)
  }, timeoutSec * 1000)
})

// 로그는 **호출마다** 따로 둔다. 도구 이름과 시도 번호로만 지었더니 baseline 트리와 현재 트리에서 같은 `lint`를
// 돌린 두 호출이 같은 파일을 써, 나중 호출이 baseline 로그를 지웠다 — C-6의 "기존 실패 대비 신규 실패"를 다시 볼
// 근거가 없어진다. 돌리기 전에 파일을 배타적으로 만들어 이름을 잡아 두므로 함께 돈 호출끼리도 겹치지 않는다.
// 그 이름의 `callId`를 `tool.start`·`tool.done`에도 적어, 기록의 한 쌍과 로그 하나가 이어진다.
const childCall = values.get('call-id')
if (childCall !== undefined && !/^[0-9a-f]{8}$/.test(childCall)) die('--call-id는 --detach가 넘기는 값이다')
const { callId, logPath } = (() => {
  if (childCall !== undefined) {
    const path = join(dir, '.timing', `${run}.tool.${name}.${childCall}.log`)
    if (!existsSync(path)) die(`--call-id ${childCall}의 로그 자리가 없다(${path}) — --detach가 잡아 둔 자리에서만 이어 쓴다`)
    return { callId: childCall, logPath: path }
  }
  for (;;) {
    const id = randomBytes(4).toString('hex')
    const path = join(dir, '.timing', `${run}.tool.${name}.${id}.log`)
    try {
      closeSync(openSync(path, 'wx'))
      return { callId: id, logPath: path }
    } catch (error) {
      if (error.code !== 'EEXIST') die(`도구 로그를 만들지 못했다(${path}): ${error.message}`)
    }
  }
})()

const extra = attempt > 1 ? { attempt } : {}
const resultPath = resultPathOf(name, callId)

// 떼어 띄우고 그 pid를 돌려준다(띄우지 못했으면 undefined).
//
// Windows에서는 Node로 바로 띄우지 않는다. Node는 자식을 띄울 때 상속 가능한 핸들을 모두 물려주는데, 이 스크립트를
// PowerShell이 불렀으면 이 스크립트의 표준 출력은 PowerShell이 물려준 호스트의 출력 통로다. `stdio: 'ignore'`로
// 띄워도 그 통로가 자식에게 넘어가, 통로가 닫히기를 기다리는 호스트(OpenCode의 셸 도구)는 도구가 끝날 때까지
// 돌아오지 못한다. 2026-11-25 실행은 그렇게 셸 호출 하나가 24분을 쥐었다. 그래서 PowerShell의 `Start-Process`로
// 띄운다 — 셸 실행(ShellExecute)으로 띄운 프로세스는 핸들을 물려받지 않는다. 중간의 PowerShell은 띄우고 바로
// 끝나므로 통로를 쥐는 것은 그 짧은 동안뿐이다. 인자·작업 폴더는 환경 변수로 넘긴다 — PowerShell 명령 문자열에
// 경로를 넣으면 공백·따옴표·한글을 다시 감싸야 한다. 환경은 Start-Process가 그대로 물려준다.
function launchDetached(args, cwd) {
  if (!WINDOWS) {
    const child = spawn(process.execPath, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true })
    if (child.pid === undefined) return undefined
    child.unref()
    return child.pid
  }
  const launcher = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$p = Start-Process -FilePath $env:REVIEW_TOOL_NODE -ArgumentList $env:REVIEW_TOOL_ARGS -WorkingDirectory $env:REVIEW_TOOL_CWD -WindowStyle Hidden -PassThru; [Console]::Out.Write($p.Id)',
  ], {
    env: { ...process.env, REVIEW_TOOL_NODE: process.execPath, REVIEW_TOOL_ARGS: windowsCommandLine(args), REVIEW_TOOL_CWD: cwd },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60000,
  })
  const pid = Number(String(launcher.stdout ?? '').trim())
  if (launcher.status !== 0 || !Number.isInteger(pid) || pid <= 0) {
    process.stderr.write(`Start-Process로 띄우지 못했다(종료 ${launcher.status}): ${String(launcher.stderr || launcher.error?.message || '').trim()}\n`)
    return undefined
  }
  return pid
}

// 띄우고 돌아온다. `tool.start`는 띄우기 전에 여기서 남긴다 — 띄운 프로세스가 아주 빨리 끝나도 끝이 시작보다
// 앞에 오지 않는다. 끝(`tool.done`)과 로그·결과 파일은 띄운 프로세스가 남긴다.
if (values.get('detach') === true) {
  if (childCall !== undefined) die('--detach와 --call-id는 함께 쓰지 않는다')
  const pidPath = pidPathOf(name, callId)
  writeTextAtomic(pidPath, `${JSON.stringify({ pid: process.pid, role: 'launcher' })}\n`)
  // 띄웠다는 줄을 남기지 못하면 띄우지 않고 실패로 돌아간다. 이 줄이 차례를 정하고(`tool.queued`), `--wait`가 기다릴 호출을
  // 정한다 — 줄 없이 띄우면 띄워진 프로세스는 제 자리를 찾지 못해 돌지 않고, `--wait`는 그 도구가 있는 줄 모르고 성공한다.
  const launchPhase = queue ? 'tool.queued' : 'tool.start'
  try {
    recordPhase(dir, run, launchPhase, { name, callId, ...(queue ? {} : { detached: true }), command: commandText, ...comparison, ...extra })
  } catch (error) {
    rmSync(pidPath, { force: true })
    rmSync(logPath, { force: true })
    die(`${launchPhase}를 남기지 못해 ${name}을 띄우지 않았다 — 다시 부른다: ${String(error.stderr || error.message).trim()}`)
  }
  // 명령을 package.json에서 정했으면 띄운 프로세스에는 그 명령과 --shell을 그대로 넘긴다
  const forwarded = [...flags.filter(arg => arg !== '--detach'), ...(shell && !flags.includes('--shell') ? ['--shell'] : [])]
  const pid = launchDetached([fileURLToPath(import.meta.url), ...forwarded, '--call-id', callId, '--', ...command], process.cwd())
  if (pid === undefined) {
    // 돌지 않았다는 끝이다(`launched: false`). `--wait`는 이 호출을 결과가 아니라 다시 돌릴 대상(`lost`)으로 내고,
    // 타임라인 검사는 시작 없는 끝으로 짚지 않는다.
    logPhase(dir, run, 'tool.done', { name, exit: null, treeSha, callId, launched: false, ...comparison, ...extra })
    rmSync(pidPath, { force: true })
    die(`${name}을 띄우지 못했다 — --detach 없이 다시 돌린다`)
  }
  writeTextAtomic(pidPath, `${JSON.stringify({ pid, role: 'runner' })}\n`)
  process.stdout.write(`${JSON.stringify({ name, callId, detached: true, ...(queue ? { queued: true } : {}), pid, log: logPath, result: resultPath }, null, 2)}\n`)
  process.exit(0)
}

// 차례를 기다린다(`--detach --queue`가 띄운 프로세스). 이 호출보다 먼저 띄운 도구가 끝을 남기거나 사라질 때까지다.
// 앞선 도구마다 제 시간 상한이 있으므로 이 기다림은 끝난다. 기존 구현 검색은 로컬 검사가 아니므로 기다리지 않는다.
if (queue && childCall !== undefined) {
  writeTextAtomic(resultPath, `${JSON.stringify({ status: 'queued', name, callId, pid: process.pid })}\n`)
  for (;;) {
    const events = readEvents(sidecar)
    const ended = new Set(events.filter(event => event?.phase === 'tool.done' && typeof event.callId === 'string').map(event => event.callId))
    const calls = launchedCalls(events)
    const mine = calls.findIndex(call => call.callId === callId)
    if (mine === -1) die(`--call-id ${callId}의 tool.queued가 기록에 없다 — --detach --queue가 띄운 자리에서만 이어 쓴다`)
    const ahead = calls.slice(0, mine).filter(call => call.name !== REUSE_TOOL_NAME && !ended.has(call.callId) && liveness(call, call.at).alive)
    if (!ahead.length) break
    sleep(1000)
  }
  // 도는 차례를 잡는다. 위의 기다림은 순서를 정하고, 이 자리가 한 번에 하나만 돌게 한다 — 앞 호출을 사라졌다고
  // 잘못 본 경우에도 그 호출과 이 호출이 함께 돌지 않는다. 차례를 가진 프로세스가 죽었으면 넘겨받는다.
  for (;;) {
    const taken = withFileLock(`${slotPath}.lock`, () => {
      const holder = readJsonOrNull(slotPath)
      if (holder && holder.callId !== callId && Number.isInteger(holder.pid) && alive(holder.pid)) return false
      writeTextAtomic(slotPath, `${JSON.stringify({ name, callId, pid: process.pid })}\n`)
      return true
    })
    if (taken) break
    sleep(1000)
  }
  process.on('exit', () => {
    try {
      if (readJsonOrNull(slotPath)?.callId === callId) rmSync(slotPath, { force: true })
    } catch {
      // 남아도 이 프로세스가 죽은 것을 다음 호출이 pid로 안다
    }
  })
  target = readTarget()
  treeSha = target.head
  logPhase(dir, run, 'tool.start', { name, callId, detached: true, queued: true, command: commandText, ...comparison, ...extra })
} else if (childCall === undefined) {
  logPhase(dir, run, 'tool.start', { name, callId, command: commandText, ...comparison, ...extra })
}
// 도는 동안의 결과 파일 — `--wait`가 이 pid로 살아 있는지 본다.
writeTextAtomic(resultPath, `${JSON.stringify({ status: 'running', name, callId, pid: process.pid })}\n`)
const startedAt = Date.now()
const result = await runTool()
const durationSec = Math.round((Date.now() - startedAt) / 100) / 10
const { timedOut, spawnError } = result
// 끊은 도구에는 제 종료 코드가 없다 — Windows에서 끊긴 프로세스가 내는 1은 taskkill의 것이다.
const exit = !timedOut && typeof result.code === 'number' ? result.code : null
const { stdout, stderr } = result
// 끝날 때 대상을 다시 잰다. 도는 동안 커밋이나 파일이 바뀌었으면 이 결과는 어느 코드의 것인지 정할 수 없다 — 2026-12-22
// storage-mesh-sort 실행은 test가 도는 동안 같은 worktree에 커밋이 들어갔는데, 시작할 때의 커밋만 남아 리포트가 그 결과를
// 「리뷰 대상」의 것으로 적었다. 다시 재지 못해도 결과는 남긴다 — 도구는 이미 돌았다. 다만 재지 못했다는 것도 남긴다
// (`remeasureFailed`): 경고만 내던 때에는 결과에 표시가 없어 리포트가 「리뷰 대상 | 통과」로 적었다(PR #127 리뷰 — 도구가
// 작업 트리 안에 따로 git 저장소를 만들면 그 폴더의 내용 id를 매기지 못해 재지 못한다).
let changedDuringRun
let remeasureFailed = false
try {
  const after = measureTarget()
  if (after.head !== target.head || after.worktree !== target.worktree) changedDuringRun = after
} catch (error) {
  remeasureFailed = true
  process.stderr.write(`경고: 도구가 끝난 뒤 대상을 다시 재지 못했다(--repo ${repo}) — 도는 동안 바뀌었는지 모른다: ${String(error.stderr || error.message).trim()}\n`)
}
const targetFields = { worktree: target.worktree, ...(changedDuringRun ? { changedDuringRun } : {}), ...(remeasureFailed ? { remeasureFailed } : {}) }

// 실패한 자리를 가른다(C-6). 변경 목록은 preflight가 남긴 `scope.json`(리뷰 대상, 테스트·mock으로 뺀 파일, 검토 안 함)이다.
let failures = null
// 기존 구현 검색의 실패는 검색 스크립트가 reuse.done에 남긴다 — 그 오류 문장의 `경로:줄`은 도구가 실패한 자리가 아니다(C-6C)
if (exit !== 0 && name !== REUSE_TOOL_NAME) {
  let changed = null
  // 패키지 루트에서도 실패 경로를 찾는다 — `npm --prefix <앱>`처럼 다른 폴더에서 돈 도구는 그 폴더 기준으로 찍는다
  let packageRoots = []
  try {
    const scope = readJsonFile(join(dir, '.timing', `${run}.scope.json`))
    changed = [...(scope.files ?? []), ...(scope.outside ?? []), ...(scope.excluded ?? []).map(entry => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean)]
    packageRoots = (scope.packageRoots ?? []).map(entry => entry?.root).filter(root => typeof root === 'string')
  } catch {
    // 변경 목록이 없으면 추적 여부만 가른다
  }
  failures = classifyFailures(failureLocations(`${stdout.toString('utf8')}\n${stderr.toString('utf8')}`), { repo, changed, packageRoots })
}
const failureFiles = failureCounts(failures)
logPhase(dir, run, 'tool.done', { name, exit, treeSha, ...targetFields, callId, ...comparison, ...extra, ...(failureFiles ? { failureFiles } : {}) })

const header = [
  shell ? `$ ${command[0]}` : `$ ${JSON.stringify(command)}`,
  `# cwd ${runCwd} · HEAD ${treeSha}`,
  `# exit ${exit} · signal ${result.signal ?? 'none'} · timedOut ${timedOut} · ${durationSec}s${spawnError ? ` · spawnError ${spawnError}` : ''}`,
  '--- stdout ---',
  '',
].join('\n')
writeFileSync(logPath, Buffer.concat([Buffer.from(header, 'utf8'), stdout, Buffer.from('\n--- stderr ---\n', 'utf8'), stderr]))

const tail = `${stdout.toString('utf8')}\n${stderr.toString('utf8')}`.split(/\r?\n/).filter(line => line.trim() !== '').slice(-30)
// 맺음 줄(테스트 파일·테스트 수, lint 문제 수, tsc 오류 수). 통과한 도구에도 붙인다 — 리포트가 "통과"만 적지 않게 한다.
// vitest는 요약을 표준 출력에, 처리되지 않은 오류를 표준 오류에 내므로 `tail`(끝 30줄)에는 요약이 없을 수 있다
const summary = name === REUSE_TOOL_NAME ? null : outputSummary(`${stdout.toString('utf8')}\n${stderr.toString('utf8')}`)
const output = {
  name, callId, command: commandText, ...comparison, exit, timedOut, signal: result.signal ?? null, ...(spawnError ? { spawnError } : {}), durationSec, treeSha, ...targetFields, log: logPath,
  ...(failures ? { failures } : {}), ...(summary ? { summary } : {}), tail,
}
writeTextAtomic(resultPath, `${JSON.stringify({ status: 'done', output })}\n`)
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
