#!/usr/bin/env node
// 리뷰가 시작되기 전에, 시작됐다는 사실부터 남긴다.
//
// 왜 이 스크립트가 있는가: C-9는 첫 sub-agent보다 먼저 `run.start`를 남기라고
// 하지만, 그것은 **기억해야 하는 지시**였다. 2026-09-08의 한 실행(357개 파일,
// 3시간 28분)은 계약 문서를 읽고도 타임라인을 한 줄도 남기지 않았다. 컨텍스트
// 압축 때문이 아니다 — 첫 producer보다 55분 뒤에야 압축이 일어났다. 시작 단계에서
// 그냥 건너뛴 것이고, 그것을 막는 장치가 없었다.
//
// 그래서 기록을 **모델이 출력을 필요로 하는 자리**로 옮긴다. `리뷰 기준`과
// `실행 계획`에 적을 값(버전, 규칙 경로, 후보 모듈, 변경 규모)을 이 스크립트만
// 낼 수 있게 하면, 기록을 건너뛰는 경로가 사라진다. 기억해야 하는 단계는
// 건너뛰이고, 결과를 받아야 하는 단계는 건너뛰이지 않는다.
//
// 후보 수를 여기서 세는 두 번째 이유: 한 리포트가 후보를 20개가 아니라 21개로
// 적었다 — synthesis 전용 모듈(`10-principles.md`)을 후보로 세면서. 산술을 모델이
// 눈으로 세지 않는다는 이 저장소의 원칙이 모듈 수에도 그대로 적용된다.
//
// Usage:
//
//   review-preflight.mjs --dir <리포트 디렉터리> --run <리포트 basename> \
//     --rules <RULES_DIR> --workflow full [--base <사용자가 정한 base>] [--host claude-code] [--model <모델 ID>] [--repo .] \
//     [--correctness on|off] [--max-duration 30m] [--max-tasks 40] [--stale-after 20m] [--continues <runId>] \
//     [--previous <이전 스냅숏>] [--pr-json <gh pr view 출력>] [--no-pr] [--verify selective|exhaustive|off]
//
//   --base      사용자가 리뷰 범위를 정했을 때만 준다. 주지 않으면 지금 브랜치의 열린 PR의 base를 쓰고
//               (다른 PR 위에 쌓인 PR이면 그 브랜치), PR이 없으면 main → master → origin/HEAD다(C-4)
//   --pr-json   gh를 쓸 수 없는 호스트에서 `gh pr view --json number,baseRefName,headRefName,state,url`의 출력
//   --no-pr     PR을 보지 않는다
//   --max-duration·--max-tasks  이 실행의 시간·호출 한도(C-12). 작업 대장(review-tasks.mjs)이 지킨다
//   --stale-after               끝을 받지 못한 시도를 죽은 것으로 볼 시간(기본 20m)
//   --continues                 대상이 바뀌어 이어 가지 못한 앞 실행의 ID
//   --previous                  비교할 이전 리뷰의 스냅숏(C-13). 같은 저장소의 것만 받는다
//   --dry-run  계산만 하고 타임라인에 쓰지 않는다
//
// 값에 공백이 있으면 감싼다. `--dir "C:\Users\...\바탕 화면\Docs"`

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { durationLimitScope, hostCapabilities } from './lib/hosts.mjs'
import { baseDrift, baseLine, changedFilesSince, dependencyFilesOf, reviewBaseOf } from './lib/review-base.mjs'
import { parseSnapshot } from './lib/review-snapshot.mjs'
import { currentTarget, newRunId, repoIdentity, rulesDigest, runOutputs } from './lib/run-identity.mjs'
import { runNameProblem } from './lib/run-name.mjs'
import { writeTextAtomic } from './lib/atomic-write.mjs'
import { manifestsAt, outsideSummary, scopeOf } from './lib/review-scope.mjs'
import { readJsonFile } from './lib/read-text.mjs'
import { DEFAULT_STALE_AFTER_SEC, parseDuration } from './lib/task-ledger.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TIMELINE = join(ROOT, 'scripts', 'review-timeline.mjs')

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const VALUE_FLAGS = new Set(['dir', 'run', 'rules', 'workflow', 'base', 'host', 'model', 'repo', 'correctness', 'max-duration', 'max-tasks', 'stale-after', 'continues', 'previous', 'pr-json', 'language', 'verify'])
const BOOL_FLAGS = new Set(['dry-run', 'no-pr'])
{
  const argv = process.argv.slice(2)
  const seen = new Set()
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    // 값에 공백이 있으면 셸이 거기서 쪼갠다. 남은 토큰을 조용히 무시하면 잘린
    // 값으로 계산하고 아무도 모른다 — review-timeline.mjs와 같은 이유로 시끄럽게 실패시킨다.
    if (!arg.startsWith('--')) die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싸라`)
    const name = arg.slice(2)
    if (BOOL_FLAGS.has(name)) continue
    if (!VALUE_FLAGS.has(name)) die(`unknown flag ${arg}`)
    // 같은 플래그가 두 번 오면 거부한다. 값을 읽는 쪽은 첫 번째만 보므로,
    // 두 번째를 조용히 버리면 **넘긴 값과 쓰인 값이 다른데 아무도 모른다.**
    if (seen.has(name)) die(`--${name}이 두 번 왔다. 값을 읽는 쪽은 첫 번째만 본다`)
    seen.add(name)
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) die(`${arg} needs a value`)
    at += 1
  }
}

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? fallback : process.argv[at + 1]
}
const has = name => process.argv.includes(`--${name}`)

const dir = flag('dir')
const run = flag('run')
const rules = flag('rules')
const workflow = flag('workflow')
// 사용자가 정한 base. 없으면 아래에서 PR의 base나 기본값으로 정한다(C-4, `lib/review-base.mjs`).
const requestedBase = flag('base')
if (has('no-pr') && flag('pr-json') !== undefined) die('--no-pr와 --pr-json을 함께 줄 수 없다')
// host는 **harness 이름**이다(claude-code / opencode / …). 기존 기록이 한 번은
// OS를, 한 번은 harness를 적어 두 실행을 나란히 놓을 수 없었다. OS가 필요하면
// `--set os=win32`로 따로 싣는다.
const host = flag('host', 'unknown')
// 오케스트레이터가 자기 모델 ID를 알면 적는다. 같은 변경을 두 번 돌린 기록을 견줄 때(`compare-runs.mjs`)
// 지적이 다른 까닭이 모델인지 가르는 첫 값인데, 2026-12-16의 두 실행에는 어디에도 남아 있지 않았다.
// 모르면 주지 않는다 — 지어낸 이름은 없는 것보다 나쁘다.
const model = flag('model')
const repo = flag('repo', process.cwd())
// 선택 패스(catalog의 `optIn`)를 켰는지. 기본은 꺼짐이다 — correctness 패스는 검출 효과와
// 추가 비용을 확인하기 전까지 명시적으로 켜서 쓴다(#88). 켰는지를 여기서 기록해야, 결과가
// 없는 것이 "켜지 않았다"인지 "켰는데 실패했다"인지 뒤의 스크립트가 가를 수 있다.
const correctness = flag('correctness', 'off')
// 교차검증 모드(full만). 기록에 남겨 검증 준비와 흐름(review-flow)이 같은 값을 읽는다 — 사용자가 고른 off가 다시 낸 명령에서 빠지지 않게.
const verifyMode = flag('verify')
// 리뷰 결과의 언어. 사용자가 다른 언어를 정했을 때만 준다 — 주지 않으면 한국어이고 기록에 남기지 않는다(00-rule).
// 작업 대장은 이 값이 ko가 아니면 지적의 한국어 검사를 하지 않는다
const language = flag('language')
if (language !== undefined && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(language)) die(`--language는 언어 코드다(예: en, ja, zh-CN) — 받은 값: ${language}`)
if (verifyMode !== undefined && workflow !== 'full') die(`--verify는 교차검증을 하는 full에서만 쓴다 — ${JSON.stringify(workflow)}에는 없다`)
if (verifyMode !== undefined && !['selective', 'exhaustive', 'off'].includes(verifyMode)) die(`--verify는 selective, exhaustive, off 중 하나다 (받은 값: ${JSON.stringify(verifyMode)})`)
if (!['on', 'off'].includes(correctness)) die(`--correctness는 on 또는 off다 (받은 값: ${JSON.stringify(correctness)})`)

// 한도(C-12). 주지 않으면 한도가 없다 — 없는 한도를 기본값으로 지어 넣으면 사용자가 정하지 않은
// 이유로 리뷰가 멈춘다. 읽지 못하는 값은 거부한다: 잘못 읽은 한도는 한도가 없는 것보다 나쁘다.
const limitOf = (name, read, form) => {
  const raw = flag(name)
  if (raw === undefined) return null
  const value = read(raw)
  if (value === null) die(`--${name}는 ${form}이다 (받은 값: ${JSON.stringify(raw)})`)
  return value
}
const maxDurationSec = limitOf('max-duration', parseDuration, '양의 시간(90, 90s, 30m, 2h)')
const maxTasks = limitOf('max-tasks', raw => (/^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : null), '양의 정수')
const staleAfterSec = limitOf('stale-after', parseDuration, '양의 시간(90, 90s, 30m, 2h)') ?? DEFAULT_STALE_AFTER_SEC
const continues = flag('continues')

// 비교할 이전 리뷰(C-13). 읽을 수 없는 스냅숏을 "이전 지적 0건"으로 읽으면 이전 지적이 전부 해결된
// 것처럼 보인다 — 읽지 못하면 시작하지 않는다. 해시를 남겨 두어, 비교하는 단계가 같은 파일을 읽는지 본다.
const previous = (() => {
  const path = flag('previous')
  if (path === undefined) return null
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    die(`--previous의 스냅숏을 읽지 못했다: ${path} — ${error.message}`)
  }
  const parsed = parseSnapshot(text)
  if (parsed.error) die(`--previous의 스냅숏을 쓸 수 없다: ${path} — ${parsed.error}`)
  return { path: resolve(path), sha256: createHash('sha256').update(text).digest('hex'), snapshot: parsed.value }
})()

if (!dir || !run || !rules || !workflow) {
  die('usage: review-preflight.mjs --dir <리포트 디렉터리> --run <리포트 basename> --rules <RULES_DIR> --workflow <이름> [--base <base>] [--host 이름]')
}
const runProblem = runNameProblem(run)
if (runProblem) die(runProblem)
if (!existsSync(rules)) die(`--rules not found: ${rules}`)

// 이미 시작된 실행에 두 번째 시작을 얹지 않는다. 그러면 한 파일에 두 실행이
// 섞여, 어느 줄이 어느 실행인지 가릴 수 없다.
const sidecar = join(dir, '.timing', `${run}.jsonl`)
if (existsSync(sidecar) && /"phase":"run\.start"/.test(readFileSync(sidecar, 'utf8'))) {
  die(`이미 시작된 타임라인이다(${sidecar}). 새 실행은 다른 --run 이름으로 남겨라`)
}

/** 플러그인 버전은 **스크립트가 사는 곳**에서 읽는다. */
//
// RULES_DIR은 홈 사본으로 해석될 수 있고(C-1의 3번 경로), 그때 버전과 규칙이
// 서로 다른 설치에서 온다. 둘을 각각 기록해야 그 어긋남이 사이드카에 보인다.
const version = (() => {
  const path = join(ROOT, '.claude-plugin', 'plugin.json')
  if (!existsSync(path)) return 'unknown'
  try {
    return readJsonFile(path).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
})()

const catalog = (() => {
  const path = join(rules, 'catalog.json')
  if (!existsSync(path)) die(`catalog.json not found in --rules: ${path}`)
  try {
    return readJsonFile(path)
  } catch (error) {
    die(`catalog.json is not valid JSON: ${error.message}`)
  }
})()

const modules = catalog.modules ?? []
const forWorkflow = modules.filter(module => (module.workflows ?? []).includes(workflow))
if (!forWorkflow.length) die(`--workflow ${JSON.stringify(workflow)}에 해당하는 모듈이 catalog.json에 없다`)

// 후보에서 빠지는 둘을 **이유와 함께** 낸다. 빠진 사실만 남기면 나중에
// "안 돌았다"와 "후보가 아니었다"를 구분할 수 없다 (C-8).
const commonContext = forWorkflow.filter(module => module.role === 'common-context')
const deferred = forWorkflow.filter(module =>
  module.role === 'module' && module.phaseByWorkflow?.[workflow] === 'post-verification-synthesis')
// 압축 규칙(`role: digest`)은 그 워크플로우의 리뷰어 하나다 — fast의 후보는 그것 하나다. 그 리뷰어가 같은 패스에서 보는
// 특수 패스(`absorbs`)는 따로 띄우지 않으므로 특수 패스 줄에 넣지 않고 그렇다고 따로 적는다.
const candidates = forWorkflow.filter(module =>
  (module.role === 'module' && module.phaseByWorkflow?.[workflow] !== 'post-verification-synthesis') || module.role === 'digest')
const absorbed = new Set(forWorkflow.filter(module => module.role === 'digest').flatMap(module => module.absorbs ?? []))
const optedIn = module => (module.optIn ?? []).includes(workflow)
const specialists = forWorkflow.filter(module => module.role === 'specialist' && !optedIn(module) && !absorbed.has(module.id))
const optional = forWorkflow.filter(module => module.role === 'specialist' && optedIn(module))
if (correctness === 'on' && !optional.some(module => module.id === 'correctness')) {
  die(`--correctness on은 correctness 선택 패스가 있는 워크플로우에서만 쓴다 — ${JSON.stringify(workflow)}에는 없다`)
}

const git = args => {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    return { error: String(error.stderr || error.message).trim() }
  }
}

const branch = (() => {
  const out = git(['rev-parse', '--abbrev-ref', 'HEAD'])
  return typeof out === 'string' ? out : 'unknown'
})()

// 리뷰 범위의 기준. 사용자가 정한 범위 → 지금 브랜치의 열린 PR의 base → main·master·origin/HEAD 순이다.
// 다른 PR 위에 쌓은 PR을 main 기준으로 리뷰하면 아래 PR의 변경까지 리뷰한다(C-4).
const chosenBase = reviewBaseOf(repo, { requested: requestedBase, prJson: flag('pr-json'), noPr: has('no-pr') })
if (chosenBase.error) die(chosenBase.error)
const base = chosenBase.ref
const mergeBase = chosenBase.mergeBase

// 실행 이름은 C-7의 리포트 이름을 따른다 — `code-review-{workflow}-{브랜치}-{날짜}`. 2026-10-12 실행은
// `full-code-review-2026-10-12`로 시작해 워크플로우 접두와 브랜치가 빠졌다. 같은 날 다른 브랜치의 리뷰와
// 이름이 겹치고, 리포트만 가진 사람은 어느 브랜치의 리뷰인지 이름으로 알 수 없다.
{
  const prefix = `code-review-${workflow}-`
  if (!run.startsWith(prefix)) {
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const slug = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    die(`--run은 C-7의 리포트 이름(code-review-{workflow}-{브랜치}-{날짜})을 따른다 — ${JSON.stringify(run)}는 ${JSON.stringify(prefix)}로 시작하지 않는다. 예: ${prefix}${slug}-${today}`)
  }
}

const changed = (() => {
  try {
    return changedFilesSince(repo, mergeBase)
  } catch (error) {
    die(`변경 파일 목록을 읽지 못했다: ${String(error.stderr || error.message).trim()}`)
  }
})()

/** 패키지 루트의 package.json에 적힌 의존성 수(`dependencies` + `devDependencies`). 읽지 못하면 남기지 않는다 */
const dependencyCount = root => {
  try {
    const manifest = readJsonFile(join(repo, root, 'package.json'))
    return { dependencies: Object.keys(manifest?.dependencies ?? {}).length + Object.keys(manifest?.devDependencies ?? {}).length }
  } catch {
    return {}
  }
}

// 지적 대상으로 삼는 파일(C-5). 이름 규칙으로 빼는 테스트·mock 파일과 React 규칙이 다루지 않는 언어의 파일은
// 여기서 센다 — `scope.done`의 수다. 앱 경계는 HEAD 트리의 매니페스트로 정한다.
const scope = (() => {
  try {
    return scopeOf(changed, { manifests: manifestsAt(repo) })
  } catch (error) {
    die(`매니페스트 목록을 읽지 못했다: ${String(error.stderr || error.message).trim()}`)
  }
})()

// 지적할 파일이 없으면 시작하지 않는다(C-5). 다른 언어 앱만 바꾼 PR(michelo.studio의 백엔드 핀 PR #66)에 리뷰어를
// 띄우면 빈 범위에서 "지적 없음" 리포트가 나오고, 그 리포트는 백엔드를 검토한 것처럼 읽힌다. 아무것도 쓰기 전에 멈춘다.
// 변경이 아예 없는 범위는 여기서 가르지 않는다 — C-4가 정하는 경우다.
if (changed.length && !scope.files.length) {
  die([
    `리뷰 대상이 없다 — 변경 파일 ${changed.length}개가 전부 테스트·mock(${scope.excluded.length}개)이거나 검토 안 함(${scope.outside.length}개)이다(C-5).`,
    ...(scope.outside.length ? [`검토 안 함: React 규칙이 다루지 않는 언어 — ${outsideSummary({ outside: scope.outside.length, otherApps: scope.otherApps })}`] : []),
    '리뷰어를 띄우지 않고 리포트도 쓰지 않는다. 사용자에게 이 범위를 알리고 끝낸다 — 다른 언어 앱은 그 언어의 리뷰 도구로 따로 본다.',
  ].join('\n'))
}

// base가 merge-base 뒤로 앞서 나가 같은 파일을 바꿨는지(C-6). 리뷰 diff에는 보이지 않지만, 도구는 base를 따라잡지
// 않은 HEAD에서 돈다 — 실패가 이 변경이 아니라 따라잡지 않은 데서 올 수 있다. 어느 쪽인지는 합친 트리에서 다시 재야
// 가린다(C-6). 재지 못하면 알리기만 하고 계속한다.
const baseMoved = baseDrift(repo, base, mergeBase, changed)
// 목록은 기록에 20개까지만 싣는다. `--summary` 표가 `run.start` 한 줄에 이 값을 그대로 펼친다.
const OVERLAP_RECORDED = 20
// 의존성 매니페스트를 바꾼 변경이면 baseline은 그 트리에 따로 설치한 의존성으로 잰다(C-6).
const dependencyFiles = dependencyFilesOf(changed)

// 리포트를 어디에 쓰는가(C-7). **대상 저장소의 루트면 시작하지 않는다.** 2026-10-12에 세 실행 중 둘이 루트에
// 썼다 — 리포트와 `.timing`이 미추적 파일로 남아 함께 커밋될 수 있고, 한 실행은 그 파일들이 작업 트리 변경으로
// 세져 "검토 도중 대상이 바뀌었다"는 거짓 경보를 판정에 옮겼다. 사용자는 문서 폴더를 따로 정해 두고 있었다.
// 아무것도 쓰기 전에 멈추므로, 자리를 다시 정해 같은 명령을 부르면 된다. 루트가 아닌 저장소 안의 자리는
// 막지 않고 알리기만 한다 — 프로젝트가 그 자리를 정했을 수 있다.
const placement = (() => {
  const top = git(['rev-parse', '--show-toplevel'])
  if (typeof top !== 'string') return null
  const rel = relative(resolve(top), resolve(dir))
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  if (rel === '') {
    die([
      `--dir이 대상 저장소의 루트다(${top}) — 시작하지 않는다(C-7). 리포트와 .timing이 미추적 파일로 남아 함께 커밋될 수 있다.`,
      '리포트 자리는 이 순서로 정한다:',
      '  1. 사용자가 이번 요청에서 정한 곳',
      '  2. 사용자·프로젝트 지시 파일(전역 포함 CLAUDE.md·AGENTS.md)에 적힌 문서 저장 위치',
      `  3. 둘 다 없으면 ${join(top, 'review-reports')}`,
      '리포트와 .timing은 같은 디렉터리에 둔다 — 나중에 리포트만 옮기면 기록과 리포트가 서로를 못 찾는다.',
    ].join('\n'))
  }
  const ignored = typeof git(['check-ignore', '-q', join(resolve(dir), '.timing', `${run}.jsonl`)]) === 'string'
  if (ignored) return null
  return `리포트 디렉터리(${rel})가 대상 저장소 안에 있고 무시 목록에 없다 — 리포트와 .timing이 미추적 파일로 남는다. 커밋하지 않게 주의한다. 사용자·프로젝트 지시에 문서 저장 위치가 있으면 그쪽이 먼저다(C-7)`
})()

// 무엇을 리뷰하는지를 값으로 남긴다(#88 PR 0). 브랜치와 merge-base만으로는 두 실행이
// 같은 대상을 봤는지 말할 수 없다 — 같은 HEAD에서 작업 트리만 바뀐 두 실행이 기록상
// 똑같았다. 그런데 producer와 위치 대조는 작업 트리의 파일을 읽는다. 계산하지 못하면
// 시작하지 않는다 — 대상이 기록되지 않은 실행의 결과는 다른 실행과 이을 수 없다.
const identity = (() => {
  try {
    // 리포트 디렉터리는 뺀다. 기본 저장 위치는 대상 저장소 안이고, 이 실행이 거기 쓰는
    // 기록이 대상을 바꾼 것으로 보이면 안 된다.
    // 자리별 상태(`entries`)도 받는다 — 스냅숏이 검토 도중 바뀐 파일을 시작 때의 작업 트리와 견준다(`target.json`)
    const target = currentTarget(repo, { exclude: runOutputs(dir, run), withEntries: true })
    const { remote, root } = repoIdentity(repo)
    // 리뷰를 시작한 저장소 폴더. 같은 저장소의 다른 worktree는 root commit이 같아 `repoRoot`로 가를 수 없다 — 단계 끝의
    // 대상은 이 폴더에서 잰다(PR #127 리뷰: 비교할 트리에서 부른 `dispatch.end`가 그쪽 HEAD를 남겼다)
    const top = git(['rev-parse', '--show-toplevel'])
    if (typeof top !== 'string') throw new Error(top.error)
    return { runId: newRunId(), ...target, remote, root, repoPath: resolve(top), rulesDigest: rulesDigest(rules) }
  } catch (error) {
    die(`리뷰 대상을 식별하지 못했다: ${String(error.stderr || error.message).trim()}`)
  }
})()

// 다른 저장소의 리뷰와는 비교하지 않는다. 같은 경로·같은 규칙이라도 다른 코드다.
if (previous) {
  const before = previous.snapshot.target
  if (before.repoRoot !== identity.root) {
    die(`--previous의 스냅숏은 다른 저장소의 리뷰다(root commit ${before.repoRoot} ≠ ${identity.root}) — 비교하지 않는다`)
  }
  if (previous.snapshot.run.workflow !== workflow) {
    die(`--previous의 스냅숏은 ${previous.snapshot.run.workflow} 워크플로우의 것이다 — 같은 워크플로우의 리뷰와만 비교한다`)
  }
}

const logged = (() => {
  if (has('dry-run')) return { ok: true, skipped: true }
  // `--set`이 아니라 `--data`로 넘긴다. `--set`은 숫자로 되돌아오는 값을 숫자로 바꾸므로
  // `--base 1234` 같은 값의 타입이 넘긴 것과 달라질 수 있다. 셸을 거치지 않는 인자 배열이라
  // JSON이 깨질 자리는 없다.
  const data = {
    host,
    ...(model !== undefined && model.trim() !== '' ? { model: model.trim() } : {}),
    rules,
    version,
    branch,
    changedFiles: changed.length,
    candidates: candidates.length,
    workflow,
    mergeBase,
    runId: identity.runId,
    base,
    // 기준 ref의 끝 commit — 정한 순간의 값이다. 기존 구현 검색과 인용이 이 SHA에 묶인다.
    ...(chosenBase.baseHead ? { baseHead: chosenBase.baseHead } : {}),
    baseSource: chosenBase.source,
    ...(chosenBase.pr ? { prNumber: chosenBase.pr.number, prBase: chosenBase.pr.baseRefName } : {}),
    head: identity.head,
    worktree: identity.worktree,
    dirtyFiles: identity.dirtyFiles,
    ...(baseMoved ? { baseAhead: baseMoved.ahead } : {}),
    ...(baseMoved?.overlap.length ? { baseOverlapCount: baseMoved.overlap.length, baseOverlap: baseMoved.overlap.slice(0, OVERLAP_RECORDED) } : {}),
    ...(dependencyFiles.length ? { dependencyFiles } : {}),
    // full은 diff 밖의 기존 구현을 찾아 05에 넘긴다(05-7). 예정이라는 사실을 시작에 남겨, 계획했는데 돌리지 않은
    // 검색을 기록 검사가 짚게 한다 — 이 필드가 없는 예전 기록은 그 검사를 받지 않는다.
    ...(workflow === 'full' ? { reuseSearch: 'planned', resultBinding: 'required' } : {}),
    // full은 lint·typecheck·test를 기본으로 돌린다(C-6). 시작에 남겨, 돌리지도 이유를 남기지도 않은 실행을 기록 검사가 짚게 한다.
    ...(workflow === 'full' ? { toolRun: 'required' } : {}),
    // full의 모듈 프롬프트는 작업 대장이 파일로 만든다(full 스킬 `module-prompt.md`). 이 표시가 없는 예전 기록에는 만들지 않는다.
    ...(workflow === 'full' ? { modulePrompts: 'script' } : {}),
    // 원격이 없으면 필드를 비워 둔다. 없는 값을 지어 넣지 않는다.
    ...(identity.remote ? { repo: identity.remote } : {}),
    repoRoot: identity.root,
    repoPath: identity.repoPath,
    rulesDigest: identity.rulesDigest,
    // 선택 패스가 있는 워크플로우만 남긴다. 없는 워크플로우에 `off`를 적으면 "끌 수 있었는데
    // 껐다"로 읽힌다.
    ...(optional.some(module => module.id === 'correctness') ? { correctness } : {}),
    ...(workflow === 'full' ? { verify: verifyMode ?? 'selective' } : {}),
    // 사용자가 정한 리뷰 언어 — 정하지 않았으면(한국어) 남기지 않는다
    ...(language !== undefined && language !== 'ko' ? { language } : {}),
    ...(maxTasks !== null ? { maxTasks } : {}),
    ...(maxDurationSec !== null ? { maxDurationSec } : {}),
    staleAfterSec,
    ...(continues !== undefined ? { continues } : {}),
    ...(previous ? { previousSnapshot: previous.path, previousRunId: previous.snapshot.run.runId, previousSha256: previous.sha256 } : {}),
  }
  const args = [TIMELINE, '--dir', dir, '--run', run, '--phase', 'run.start', '--data', JSON.stringify(data)]
  try {
    execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    return { ok: false, error: String(error.stderr || error.message).trim() }
  }
  // 범위도 여기서 남긴다(C-5·C-9). 목록은 producer 프롬프트에 그대로 쓰도록 파일로 둔다.
  try {
    // 시작 때 작업 트리가 시작한 커밋과 달랐던 자리와 그 내용 id. 스냅숏과 단계 끝의 측정이 검토 도중 바뀐 파일을 이것과
    // 견준다 — 시작한 커밋과 견주면 시작 때 고쳐 둔 파일을 도중에 되돌린 것을 놓친다(PR #127 리뷰). 지문(`worktree`)은
    // 이 목록으로 다시 계산되므로, 읽는 쪽이 `run.start`와 같은 상태인지 확인한다.
    writeTextAtomic(join(dir, '.timing', `${run}.target.json`), `${JSON.stringify({
      schemaVersion: 1, runId: identity.runId, head: identity.head, worktree: identity.worktree, entries: identity.entries,
    })}\n`)
    writeTextAtomic(join(dir, '.timing', `${run}.scope.json`), `${JSON.stringify({
      schemaVersion: 1, runId: identity.runId, mergeBase, head: identity.head, files: scope.files, excluded: scope.excluded,
      outside: scope.outside, otherApps: scope.otherApps,
      // 의존성 수를 함께 남긴다 — 의존성이 없는 package.json은 아래 패키지로 넘겨 부르기만 하므로 도구를 돌릴 폴더에서 뺀다
      packageRoots: scope.packageRoots.map(entry => ({ ...entry, ...dependencyCount(entry.root) })),
    }, null, 2)}\n`)
    // 검토 안 함이 없어도 0을 남긴다 — 이 필드가 없는 기록은 가르지 않은 예전 실행이다
    execFileSync(process.execPath, [TIMELINE, '--dir', dir, '--run', run, '--phase', 'scope.done', '--data',
      JSON.stringify({
        files: scope.files.length, excluded: scope.excluded.length, outside: scope.outside.length,
        ...(scope.otherApps.length ? { otherApps: scope.otherApps } : {}),
      })], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    return { ok: false, error: `run.start는 남겼지만 범위를 남기지 못했다 — ${String(error.stderr || error.message).trim()}` }
  }
  return { ok: true, skipped: false }
})()

/** `base 앞섬` 줄. 같은 파일을 바꿨으면 도구 결과를 어떻게 읽어야 하는지까지 적는다. */
function baseMovedLine(moved) {
  if (!moved) return '재지 못했다 — base와 merge-base 사이의 커밋을 읽지 못했다'
  if (moved.ahead === 0) return '없음 — HEAD가 base를 따라잡았다'
  if (!moved.overlap.length) return `${base}이 merge-base 뒤로 ${moved.ahead}커밋 앞서 있다 — 이 브랜치가 바꾼 파일은 건드리지 않았다`
  const shown = moved.overlap.slice(0, 5).join(', ')
  return `${base}이 merge-base 뒤로 ${moved.ahead}커밋 앞서 있고, 이 브랜치와 같은 파일 ${moved.overlap.length}개를 바꿨다: ${shown}${moved.overlap.length > 5 ? ` 외 ${moved.overlap.length - 5}개` : ''} — lint·typecheck·test는 base를 따라잡지 않은 HEAD에서 돈다. 실패가 있으면 그것이 base를 따라잡지 않은 탓인지는 이 브랜치를 base에 합친 트리에서 다시 돌려 봐야 가릴 수 있다. 파일이 겹친다는 것만으로 이 변경의 실패가 아니라고 하지 않는다(C-6)`
}

const capabilities = hostCapabilities(host)
// 시작 시각 — run.start가 남긴 시각을 이 기계의 현지 시간과 시차로 낸다. 리포트의 `리뷰 시각`이 이 줄을 옮긴다.
// 2026-11-10 리포트 셋은 날짜만, UTC ISO 문자열로 제각각이었다. 기록하지 않은 실행(--dry-run)은 지금 시각이다.
const startedAt = (() => {
  if (logged.ok && !logged.skipped) {
    try {
      const first = readFileSync(sidecar, 'utf8').split('\n').find(Boolean)
      const at = first ? JSON.parse(first).at : undefined
      if (typeof at === 'string' && Number.isFinite(Date.parse(at))) return new Date(at)
    } catch {
      // 읽지 못하면 지금 시각으로 낸다 — 기록 실패는 아래 타임라인 줄이 따로 알린다
    }
  }
  return new Date()
})()
const localStamp = date => {
  const offset = -date.getTimezoneOffset()
  const pad = value => String(Math.abs(value)).padStart(2, '0')
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ')
  return `${local} ${offset < 0 ? '-' : '+'}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`
}
const out = [
  `플러그인      ${version}`,
  `규칙 경로     ${rules}`,
  `워크플로우    ${workflow}`,
  `브랜치        ${branch}`,
  `base          ${baseLine(chosenBase)}`,
  `merge-base    ${mergeBase}`,
  `base 앞섬     ${baseMovedLine(baseMoved)}`,
  `HEAD          ${identity.head}`,
  `작업 트리     ${identity.worktree === 'clean' ? 'clean' : `커밋하지 않은 변경 ${identity.dirtyFiles}개 (${identity.worktree})`}`,
  `실행 ID       ${identity.runId}`,
  `시작 시각     ${localStamp(startedAt)} — 리포트의 리뷰 시각에 그대로 옮긴다`,
  `변경 파일     ${changed.length}개`,
  `리뷰 파일     ${scope.files.length}개 (제외 ${scope.excluded.length}개 — 테스트·mock, C-5)${logged.ok && !logged.skipped ? ` · 목록 .timing/${run}.scope.json` : ''}`,
  ...(scope.outside.length ? [`검토 안 함    ${scope.outside.length}개 — React 규칙이 다루지 않는 언어: ${outsideSummary({ outside: scope.outside.length, otherApps: scope.otherApps })}. 지적 대상이 아니고 리포트에 검토 안 함으로 남는다(C-5)`] : []),
  ...(scope.packageRoots.length ? [`패키지 루트   ${scope.packageRoots.map(entry => `${entry.root}(${entry.files}개)`).join(', ')} — 프로필은 저장소 루트가 아니라 이 폴더에서 판정한다(C-3)`] : []),
  ...(dependencyFiles.length ? [`의존성 변경   ${dependencyFiles.join(', ')} — baseline은 그 트리에 그 트리의 의존성을 설치해 잰다. 지금 트리의 의존성을 같이 쓰면 baseline도 같은 실패를 내 "신규 0"으로 잘못 나온다(C-6)`] : []),
  // 계획을 언제 쓰는지는 호스트가 정한다. 띄운 작업이 다 끝나야 돌아오는 호스트에서는 웨이브가 도는 동안 오케스트레이터가
  // 아무것도 못 한다 — 2026-11-10 OpenCode 실행은 첫 웨이브 뒤에 계획을 써 05가 잡히고 두 번째 웨이브가 266초 늦었다.
  ...(workflow === 'full' ? [capabilities.perTaskNotification
    ? `기존 구현 검색 예정 — 05를 뺀 모듈을 먼저 띄우고, 그동안 검색 계획을 써 review-reuse.mjs로 후보를 모은다. 05는 검색이 끝난 뒤 띄운다(C-6C)`
    : `기존 구현 검색 예정 — 이 호스트는 띄운 작업이 다 끝나야 돌아온다. 첫 디스패치 전에 검색 계획을 써 review-reuse.mjs로 띄우고(기다리지 않는다), 그 뒤 05를 뺀 모듈을 띄운다. 05는 검색이 끝난 뒤 띄운다(C-6C)`] : []),
  ...(workflow === 'full' ? [`도구 실행     lint·typecheck·test를 기본으로 돌린다 — review-flow.mjs next가 준 줄(review-tool.mjs --package-root <폴더> --detach --queue)을 그대로 불러 연달아 띄우고(하나씩 차례로 돈다) 리포트 직전 --wait로 받는다. 돌리지 않는 도구는 이유(user-request·no-script·deps-missing·no-package-root)를 review-timeline.mjs --phase tool.skipped로 남긴다(C-6)`] : []),
  `리뷰 에이전트  첫 디스패치 전에 작업 도구의 에이전트 목록에서 react-code-review-plugin:rule-module-reviewer를 찾는다. 없으면 리뷰하지 않고 review-tasks.mjs cancel --all --reason agent-unavailable로 멈춘다 — 직접 리뷰하거나 다른 에이전트로 대신하지 않는다(C-6)`,
  '',
  `후보 모듈     ${candidates.length}개  ${candidates.map(module => module.id).join(' ')}`,
]
if (absorbed.size) {
  out.push(`함께 보는 기준 ${[...absorbed].join(' ')} — 압축 규칙의 리뷰어가 같은 패스에서 본다(따로 띄우지 않는다)`)
}
if (commonContext.length) {
  out.push(`후보 아님     ${commonContext.map(module => module.id).join(' ')} — 공통 컨텍스트 전용(독립 pass로 실행하지 않는다)`)
}
if (deferred.length) {
  out.push(`후보 아님     ${deferred.map(module => module.id).join(' ')} — post-verification-synthesis(검증 이후 한 번만 실행)`)
}
if (specialists.length) {
  out.push(`특수 패스     ${specialists.map(module => module.id).join(' ')} — 후보 수에 넣지 않는다`)
}
for (const module of optional) {
  const state = module.id === 'correctness' ? correctness : 'off'
  out.push(`선택 패스     ${module.id} ${state === 'on' ? '켜짐' : `꺼짐 — --${module.id} on일 때만 돈다`}`)
}
{
  const minutes = sec => (sec % 60 === 0 ? `${sec / 60}분` : `${sec}초`)
  out.push('')
  out.push(`한도          ${maxTasks === null && maxDurationSec === null ? '없음' : [maxTasks !== null ? `호출 ${maxTasks}개` : null, maxDurationSec !== null ? `시간 ${minutes(maxDurationSec)}` : null].filter(Boolean).join(' · ')} — 응답 없이 ${minutes(staleAfterSec)}이 지난 시도는 죽은 것으로 본다`)
  out.push(`호스트        ${capabilities.name}${capabilities.known ? '' : ' (알려지지 않은 호스트 — 아무 능력도 가정하지 않는다)'}: 작업별 완료 알림 ${capabilities.perTaskNotification ? '있음' : '없음'} · 작업 중지 ${capabilities.cancel ? '가능' : '불가'}`)
  if (maxDurationSec !== null) out.push(`              ${durationLimitScope(capabilities)}`)
  if (continues !== undefined) out.push(`이어 받음     앞 실행 ${continues} — 대상이 바뀌어 새 실행으로 시작했다`)
  if (previous) {
    const before = previous.snapshot
    out.push(`이전 리뷰     ${before.run.runId} (HEAD ${before.target.head.slice(0, 12)} · ${before.createdAt}) — 지적 ${before.findings.length}개와 이번 결과를 비교한다`)
    if (before.status !== 'complete') out.push(`              이전 리뷰는 ${before.status === 'partial' ? '부분 완료' : '실패'}였다 — 그때 검토하지 않은 모듈의 지적은 비교에서 신규로 쓰지 않는다`)
  }
}
if (placement) {
  out.push('')
  out.push(`리포트 위치   ${placement}`)
}
if (identity.worktree !== 'clean') {
  out.push('')
  out.push('작업 트리에 커밋하지 않은 변경이 있다. 리뷰 diff(merge-base..HEAD)에는 들어가지 않지만, 파일을 읽는 단계(위치 확인·추가 Read)는 그 내용을 본다. `리뷰 기준`에 이 사실을 적는다.')
}
out.push('')
out.push(logged.skipped
  ? '타임라인      --dry-run, 쓰지 않았다'
  : logged.ok
    ? `타임라인      run.start 기록 (${sidecar})`
    : `타임라인      **기록 실패** — ${logged.error}`)
if (!logged.ok) {
  out.push('')
  out.push('기록 실패는 리뷰 실패가 아니다. 리뷰는 계속하되, 리포트의 `실행 타임라인` 섹션에 남기지 못했다는 사실을 적어라 (C-9).')
}

process.stdout.write(out.join('\n') + '\n')
process.exit(logged.ok ? 0 : 1)
