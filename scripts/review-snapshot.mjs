#!/usr/bin/env node
// 한 실행의 결과 스냅숏을 남긴다 — 무엇을 리뷰했고, 어디까지 끝냈고, 무엇을 찾았는가.
//
// 왜 있는가(#88 PR 0): 그 답이 리포트 Markdown·타임라인·중간 파일 여럿에 흩어져 있어,
// 이전 실행과 비교하려면 매번 다시 조립해야 했다. 조립하는 쪽마다 "끝난 모듈"과
// "검토하지 않은 범위"를 다르게 읽으면 같은 실행이 비교마다 다른 실행이 된다. 그
// 판단을 여기서 한 번 하고 파일로 남긴다(판단 자체는 `lib/review-snapshot.mjs`).
//
// 리포트의 `실행 계획`에 붙일 블록을 stdout으로 낸다. 그 블록은 **방금 저장한 파일을
// 다시 읽어서** 그린다 — 리포트와 JSON이 다른 것을 말할 길을 남기지 않는다.
//
// Usage:
//
//   review-snapshot.mjs --dir <리포트 디렉터리> --run <리포트 basename> --rules <RULES_DIR> \
//     --verification-state <ran|disabled> [--repo <리뷰를 시작한 저장소 폴더>] [--routed <경로>] [--verdicts <경로> | --no-verdicts] [--out <경로>]
//
//   --out  리포트에 붙일 블록을 그 파일에 UTF-8로 쓰고, 표준 출력에는 쓴 경로·sha256·줄 수만 낸다
//
//   review-snapshot.mjs --show <스냅숏 경로>     저장된 스냅숏을 검사하고 같은 블록을 낸다
//
// routed와 판정은 기본으로 `<dir>/.timing/<run>.routed.json`·`.verdicts.json`을 읽는다 —
// SKILL이 그 자리에 쓰라고 한다. 스냅숏은 `<dir>/.timing/<run>.snapshot.json`에 쓴다.
//
// 종료 코드: 0 성공 / 1 `--show`가 읽을 수 없는 스냅숏 / 2 사용법·입력 문제(스냅숏을 쓰지 않았다)

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, relative } from 'node:path'

import { writeOutFile } from './lib/atomic-write.mjs'
import { requireStartedTimeline, readEvents } from './lib/run-record.mjs'
import { reuseContextOf } from './prepare-verification.mjs'
import { readJsonFile, readTextFile } from './lib/read-text.mjs'
import { changedSince, currentTarget, ruleDocDigests, rulesDigest, runOutputs, startEntriesOf } from './lib/run-identity.mjs'
import { buildSnapshot, parseSnapshot, renderSnapshotMarkdown, writeSnapshotAtomic } from './lib/review-snapshot.mjs'
import { assessEvidence, executionsDirOf, loadEvidence } from './lib/evidence.mjs'
import { collectVerdicts } from './lib/verdicts.mjs'

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const VALUE_FLAGS = new Set(['dir', 'run', 'rules', 'verification-state', 'repo', 'routed', 'verdicts', 'show', 'out'])
const BOOL_FLAGS = new Set(['no-verdicts'])
{
  const argv = process.argv.slice(2)
  const seen = new Set()
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    // 값에 공백이 있으면 셸이 거기서 쪼갠다. 남은 토큰을 조용히 무시하면 잘린 값으로
    // 돌고 아무도 모른다 — review-preflight.mjs와 같은 이유로 시끄럽게 실패시킨다.
    if (!arg.startsWith('--')) die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싸라`)
    const name = arg.slice(2)
    if (seen.has(name)) die(`--${name}이 두 번 왔다. 값을 읽는 쪽은 첫 번째만 본다`)
    seen.add(name)
    if (BOOL_FLAGS.has(name)) continue
    if (!VALUE_FLAGS.has(name)) die(`unknown flag ${arg}`)
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) die(`${arg} needs a value`)
    at += 1
  }
}

const flag = name => {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}
const has = name => process.argv.includes(`--${name}`)

const readText = (path, what) => {
  try {
    return readTextFile(path)
  } catch (error) {
    die(`${what}를 읽지 못했다: ${path} — ${error.message}`)
  }
}
const readJson = (path, what) => {
  const text = readText(path, what)
  try {
    return { text, value: JSON.parse(text) }
  } catch (error) {
    die(`${what}가 JSON이 아니다: ${path} — ${error.message}`)
  }
}
const digest = text => createHash('sha256').update(text).digest('hex')

if (flag('show') !== undefined) {
  if (process.argv.slice(2).length !== 2) die('--show는 다른 플래그와 함께 쓰지 않는다')
  const path = flag('show')
  const parsed = parseSnapshot(readText(path, '스냅숏'))
  if (parsed.error) {
    process.stderr.write(`${path}: ${parsed.error}\n`)
    process.exit(1)
  }
  process.stdout.write(`${renderSnapshotMarkdown(parsed.value)}\n`)
  process.exit(0)
}

const dir = flag('dir')
const run = flag('run')
const rules = flag('rules')
const verificationState = flag('verification-state')
if (!rules) die('--rules <RULES_DIR>가 필요하다 — 어느 모듈이 적용 대상인지가 catalog에서 나온다')
// 기본값이 없다. "검증을 껐다"와 "검증이 깨졌다"는 다른 사실이고(C-6B), 판정 파일이
// 있는지로 추측하면 둘 중 하나를 다른 것으로 남긴다 — render-findings.mjs와 같은 이유다.
if (!['ran', 'disabled'].includes(verificationState)) die('--verification-state는 ran 또는 disabled여야 한다')

const sidecar = requireStartedTimeline(dir, run)
const timing = join(dir, '.timing')
const relativeToDir = path => relative(dir, path).split('\\').join('/')
const events = readEvents(sidecar)
const inputs = [{ role: 'timeline', path: relativeToDir(sidecar), sha256: digest(readText(sidecar, '타임라인')) }]

const catalog = readJson(join(rules, 'catalog.json'), 'catalog.json').value

const routedPath = flag('routed') ?? join(timing, `${run}.routed.json`)
if (!existsSync(routedPath)) die(`routed 출력이 없다: ${routedPath} — prepare-verification.mjs --collect의 출력을 그 자리에 두거나 --routed로 넘긴다`)
const routed = readJson(routedPath, 'routed 출력')
inputs.push({ role: 'routed', path: relativeToDir(routedPath), sha256: digest(routed.text) })

// 판정. 검증을 끈 실행에 판정 파일을 주면 두 신호가 모순된다 — 조용히 무시하지 않는다.
const verdicts = new Map()
if (verificationState === 'disabled') {
  if (flag('verdicts') !== undefined || has('no-verdicts')) die('--verification-state disabled에는 판정이 없다 — --verdicts·--no-verdicts와 함께 줄 수 없다')
} else {
  if (flag('verdicts') !== undefined && has('no-verdicts')) die('--verdicts와 --no-verdicts를 함께 줄 수 없다')
  const verdictsPath = flag('verdicts') ?? join(timing, `${run}.verdicts.json`)
  const needsVerdicts = (routed.value.candidates ?? []).some(candidate => candidate?.eligibility === 'VERIFY')
  if (existsSync(verdictsPath) && !has('no-verdicts')) {
    const loaded = readJson(verdictsPath, '판정 파일')
    let list
    try {
      list = collectVerdicts(loaded.value)
    } catch (error) {
      die(`판정 파일에서 판정 목록을 찾지 못했다: ${verdictsPath} — ${error.message}`)
    }
    for (const verdict of list) verdicts.set(verdict.candidateId, { disposition: verdict.disposition, rebuttalKind: verdict.rebuttal?.kind })
    inputs.push({ role: 'verdicts', path: relativeToDir(verdictsPath), sha256: digest(loaded.text) })
  } else if (flag('verdicts') !== undefined) {
    die(`판정 파일이 없다: ${verdictsPath}`)
  } else if (needsVerdicts && !has('no-verdicts')) {
    // 판정이 없는 검증 대상은 `verification-unavailable`이 된다. 파일이 다른 자리에 있을
    // 뿐인데 그렇게 남기면, 검증이 돈 실행이 검증이 깨진 실행으로 기록된다.
    die(`판정 파일이 없다: ${verdictsPath} — tally-verdicts.mjs --collect가 쓴 파일을 --verdicts로 넘긴다. 검증자가 하나도 판정을 내지 못했으면 --no-verdicts를 준다(검증 대상 전부가 검증 실패로 남는다)`)
  }
}

// producer 결과의 openQuestions. routed 출력에는 실리지 않으므로 수집한 모듈의 결과 파일에서 읽는다.
const openQuestionsBySource = new Map()
for (const source of Array.isArray(routed.value.collected?.sources) ? routed.value.collected.sources : []) {
  const path = join(timing, `${run}.${source}.json`)
  if (!existsSync(path)) die(`수집한 모듈 ${source}의 결과 파일이 없다: ${path} — 스냅숏이 그 모듈의 열린 질문을 빠뜨린다`)
  const result = readJson(path, `${source} 결과`)
  if (!Array.isArray(result.value?.openQuestions)) die(`${path}에 openQuestions 배열이 없다`)
  openQuestionsBySource.set(source, result.value.openQuestions)
  inputs.push({ role: 'result', path: relativeToDir(path), sha256: digest(result.text) })
}

// 재현 근거(C-11). 파일이 있으면 읽는다 — 읽을 수 없으면 스냅숏을 쓰지 않는다. 깨진 근거 파일을
// "근거 없음"으로 읽으면, 실행으로 확인한 지적이 확인 안 한 지적과 같아진다.
let evidence = new Map()
const evidencePath = join(timing, `${run}.evidence.json`)
if (existsSync(evidencePath)) {
  const loaded = loadEvidence(evidencePath, { routedSha256: digest(routed.text) })
  if (loaded.error) die(`재현 근거 파일을 읽지 못했다 — ${loaded.error}`)
  const start = events.find(event => event?.phase === 'run.start')
  if (loaded.doc.run.runId !== start?.runId) die(`${evidencePath}는 다른 실행(${loaded.doc.run.runId})의 근거 파일이다`)
  for (const problem of loaded.problems) process.stderr.write(`경고: 근거 실행 기록 ${problem}\n`)
  evidence = assessEvidence(loaded.doc, loaded.executions, new Set((routed.value.candidates ?? []).map(candidate => candidate.candidateId)))
  inputs.push({ role: 'evidence', path: relativeToDir(evidencePath), sha256: digest(readText(evidencePath, '근거 파일')) })
  for (const { record } of loaded.executions.values()) {
    const recordPath = join(executionsDirOf(evidencePath), `${record.id}.json`)
    inputs.push({ role: 'execution', path: relativeToDir(recordPath), sha256: digest(readText(recordPath, '실행 기록')) })
  }
}

// 정확성 패스의 변경 의도 원문(`review-intent.mjs`). 검증자가 받은 원문이 무엇이었는지를 해시로 가리킨다.
const intentPath = join(timing, `${run}.intent.json`)
if (routed.value.collected?.intent && existsSync(intentPath)) {
  inputs.push({ role: 'intent', path: relativeToDir(intentPath), sha256: digest(readText(intentPath, '변경 의도 파일')) })
}

// 이전 리뷰와 비교한 실행(C-13)이면 그 스냅숏과 재확인 판정을 함께 가리킨다.
const rechecks = new Map()
if (routed.value.previous) {
  const previousPath = routed.value.previous.snapshot?.path
  if (typeof previousPath === 'string' && existsSync(previousPath)) {
    inputs.push({ role: 'previous', path: relativeToDir(previousPath), sha256: digest(readText(previousPath, '이전 스냅숏')) })
  }
  const requested = routed.value.previous.entries.some(entry => entry.recheckTask !== undefined)
  const rechecksPath = join(timing, `${run}.rechecks.json`)
  if (existsSync(rechecksPath)) {
    const loaded = readJson(rechecksPath, '재확인 판정 파일')
    let list
    try {
      list = collectVerdicts(loaded.value)
    } catch (error) {
      die(`재확인 판정 파일에서 판정 목록을 찾지 못했다: ${rechecksPath} — ${error.message}`)
    }
    for (const verdict of list) rechecks.set(verdict.candidateId, verdict)
    inputs.push({ role: 'rechecks', path: relativeToDir(rechecksPath), sha256: digest(loaded.text) })
  } else if (requested) {
    // 판정 파일이 없으면 재확인한 이전 지적이 모두 재확인 필요로 남는다. 해결로 읽지 않으므로 멈추지 않는다.
    process.stderr.write(`경고: 재확인 판정 파일이 없다: ${rechecksPath} — tally-verdicts.mjs --collect가 쓴다. 재확인을 맡긴 이전 지적은 재확인 필요로 남는다\n`)
  }
}

// 기존 구현 검색 결과(C-6C) — 검증 준비와 같은 함수로 읽는다. 다른 실행·다른 시도의 파일이면 쓰지 않고, 생략 수 없이
// 그린다(상태와 대상 수는 기록에서 나온다). 쓴 파일은 다른 입력처럼 해시를 남긴다.
const reuse = reuseContextOf(events, events.find(event => event?.phase === 'run.start') ?? {})
if (reuse?.warning) process.stderr.write(`경고: ${reuse.warning}\n`)
if (reuse?.context) inputs.push({ role: 'reuse-context', path: relativeToDir(reuse.path), sha256: digest(readText(reuse.path, '기존 구현 검색 결과')) })

// 지금의 대상. 시작할 때 기록한 값과 다르면 실행 도중 대상이 바뀐 것이다. `--repo`가 없으면 리뷰를 시작한 저장소 폴더
// (`run.start`의 `repoPath`)를 잰다 — 부른 폴더가 같은 저장소의 다른 worktree일 수 있다(PR #127 리뷰). 그 값이 없는 예전
// 기록만 부른 폴더를 잰다.
const started = events.find(event => event?.phase === 'run.start')
const repo = flag('repo') ?? (typeof started?.repoPath === 'string' ? started.repoPath : process.cwd())
let current
try {
  current = { ...currentTarget(repo, { exclude: runOutputs(dir, run) }), rulesDigest: rulesDigest(rules) }
} catch (error) {
  die(`리뷰 대상의 지금 상태를 읽지 못했다(--repo ${repo}): ${String(error.stderr || error.message).trim()}`)
}

// 검토 도중 대상(커밋 · 작업 트리)이 바뀌었으면 무엇이 바뀌었는지 잰다 — 시작 때의 작업 트리와 달라진 파일과 커밋 수, 리뷰 범위.
// 2026-12-22 storage-mesh-sort 실행의 리포트는 바뀌었다는 사실만 적었다. 재지 못해도 스냅숏은 쓴다 — 모른다고 적힌다.
//
// 시작 때의 작업 트리는 preflight가 남긴 자리별 상태(`target.json`)로 안다. 시작한 커밋과 견주면 시작 때 고쳐 둔 파일을 도중에
// 되돌린 것이 「바뀐 파일 0개」로 나왔다(PR #127 리뷰). 그 파일이 없거나 이 실행 · 시작 기록과 맞지 않으면 바뀐 파일을 모른다고
// 적는다. 단계 끝에 잰 대상이 시작 때와 달랐으면 끝이 같아도 리뷰 범위를 읽는다 — 단계 끝에 잰 파일과 겹치는지 본다.
let driftChanges = null
let scopeFiles = null
const finalMoved = started && (current.head !== started.head || current.worktree !== started.worktree)
const checkpointMoved = started && events.some(event => ['dispatch.end', 'crossverify.end', 'synthesis.end'].includes(event?.phase)
  && event.target && typeof event.target === 'object' && (event.target.head !== started.head || event.target.worktree !== started.worktree))
if (finalMoved) {
  try {
    const recordPath = join(timing, `${run}.target.json`)
    const record = existsSync(recordPath) ? readJsonFile(recordPath) : null
    const startEntries = startEntriesOf(record, started)
    if (!startEntries) process.stderr.write(`경고: 시작 때의 작업 트리 기록(${relative(dir, recordPath)})이 없거나 이 실행의 것이 아니다 — 바뀐 파일은 모른다고 적힌다\n`)
    driftChanges = changedSince(repo, started.head, { exclude: runOutputs(dir, run), startEntries })
  } catch (error) {
    process.stderr.write(`경고: 검토 도중 바뀐 파일을 재지 못했다(--repo ${repo}) — 리포트에 모른다고 적힌다: ${String(error.stderr || error.message).trim()}\n`)
  }
}
if (finalMoved || checkpointMoved) {
  const scopePath = join(timing, `${run}.scope.json`)
  try {
    const scope = existsSync(scopePath) ? readJsonFile(scopePath) : null
    if (scope?.runId === started.runId && Array.isArray(scope.files)) scopeFiles = scope.files
  } catch {
    // 범위 목록을 읽지 못하면 겹침을 적지 않는다(`inScope: null`)
  }
}

let snapshot
try {
  snapshot = buildSnapshot({
    name: run, events, catalog, routed: routed.value, verdicts, verificationState,
    openQuestionsBySource, inputs, current, now: new Date().toISOString(), evidence,
    ruleDocs: ruleDocDigests(rules, (catalog.modules ?? []).map(module => module.path).filter(Boolean)),
    rechecks,
    reuseContext: reuse?.context ?? null,
    driftChanges,
    scopeFiles,
  })
} catch (error) {
  die(`스냅숏을 만들지 못했다: ${error.message}`)
}

const path = join(timing, `${run}.snapshot.json`)
try {
  writeSnapshotAtomic(path, snapshot)
} catch (error) {
  die(`스냅숏을 쓰지 못했다: ${error.message}`)
}

// 방금 쓴 파일을 다시 읽어 그린다. 리포트에 붙는 블록이 저장된 JSON과 같은 것을 말한다.
const saved = parseSnapshot(readText(path, '스냅숏'))
if (saved.error) die(`쓴 스냅숏을 다시 읽지 못했다: ${saved.error}`)
for (const note of saved.value.notes) process.stderr.write(`참고: ${note}\n`)
const block = `${renderSnapshotMarkdown(saved.value)}\n`
if (flag('out') === undefined) {
  process.stdout.write(block)
} else {
  // 블록을 셸로 받아 옮기지 않게 파일로 쓴다(`assemble-report.mjs`가 읽는다). 스냅숏은 이미 썼으므로 실패해도 그대로다.
  let written
  try {
    written = writeOutFile(flag('out'), block)
  } catch (error) {
    die(`--out에 실행 계획 블록을 쓰지 못했다: ${flag('out')} — ${error.message}`)
  }
  process.stdout.write(`${JSON.stringify(written)}\n`)
}
