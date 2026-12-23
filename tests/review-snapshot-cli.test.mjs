import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseSnapshot, renderSnapshotMarkdown } from '../scripts/lib/review-snapshot.mjs'

// `review-snapshot.mjs`를 실제 실행 순서대로 돌린다 — preflight가 남긴 `run.start` 위에
// 모듈 기록·routed·판정·producer 결과를 쌓고, 스냅숏을 쓰게 한다. 모델은 부르지 않는다.
// 이 테스트가 증명하는 것은 스크립트 사이의 배선이지, 리뷰가 무엇을 찾는지가 아니다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PREFLIGHT = join(ROOT, 'scripts', 'review-preflight.mjs')
const SCRIPT = join(ROOT, 'scripts', 'review-snapshot.mjs')
const RULES = join(ROOT, 'review-rules')
const RUN = 'code-review-full-feat-x-2026-10-06'

const CATALOG = JSON.parse(readFileSync(join(RULES, 'catalog.json'), 'utf8'))
const ALL = [
  ...CATALOG.modules
    .filter(module => module.role === 'module' && module.workflows.includes('full') && module.phaseByWorkflow?.full !== 'post-verification-synthesis')
    .map(module => module.path.replace(/\.md$/, '')),
  'props', 'math', 'exception',
]

const candidate = extra => ({
  candidateId: '04-3#1', ruleId: '04-3', impact: 'high', confidence: 'high', category: 'data-loss',
  eligibility: 'VERIFY', route: 'bundle', source: '04-state',
  location: { kind: 'verified', path: 'a.txt', line: 1, quote: 'a' },
  locationCheck: 'location-ok',
  content: { title: '제목', body: '본문' },
  memberInstanceIds: ['i1'],
  ...extra,
})

/**
 * 대상 저장소와 리포트 디렉터리를 만들고 preflight로 실행을 시작한다.
 * 모듈은 전부 `ok`로 끝나고 결과 파일이 있다. `04-state`에 열린 질문이 하나 있다.
 */
const startedRun = (t, { candidates = [candidate()], verdicts = [{ candidateId: '04-3#1', disposition: 'upheld', reason: 'r' }], before } = {}) => {
  const repo = mkdtempSync(join(tmpdir(), 'snapshot-repo-'))
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-dir-'))
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: repo, stdio: 'ignore' })
  git('init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  before?.(repo)
  const started = spawnSync(process.execPath, [
    PREFLIGHT, '--dir', dir, '--run', RUN, '--rules', RULES, '--workflow', 'full',
    '--repo', repo, '--base', 'HEAD', '--host', 'test',
  ], { encoding: 'utf8' })
  assert.equal(started.status, 0, started.stderr)

  const timing = join(dir, '.timing')
  const sidecar = join(timing, `${RUN}.jsonl`)
  for (const name of ALL) {
    const openQuestions = name === '04-state'
      ? [{ title: '열린 질문', body: 'b', location: { kind: 'unverified', reason: 'r' }, reason: '범위 미확인' }]
      : []
    writeFileSync(join(timing, `${RUN}.${name}.json`), JSON.stringify({ schemaVersion: 1, findings: [], openQuestions }))
    fs.appendFileSync(sidecar, `${JSON.stringify({ at: new Date().toISOString(), phase: 'module.done', module: name, attempt: 1, status: 'ok' })}\n`)
  }
  // 재현 근거 CLI는 routed 출력이 이 실행의 것인지(collected.runId) 본다 — prepare-verification --collect의 출력처럼 싣는다
  const runId = fs.readFileSync(sidecar, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).find(event => event.phase === 'run.start').runId
  writeFileSync(join(timing, `${RUN}.routed.json`), JSON.stringify({ candidates, collected: { sources: ALL, excludedFailed: [], runId } }))
  if (verdicts) writeFileSync(join(timing, `${RUN}.verdicts.json`), JSON.stringify({ verdicts }))
  return { repo, dir, timing }
}

const snapshot = (dir, repo, extra = []) => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', RUN, '--rules', RULES, '--repo', repo, ...extra,
], { encoding: 'utf8' })

const savedSnapshot = timing => parseSnapshot(readFileSync(join(timing, `${RUN}.snapshot.json`), 'utf8'))

test('스냅숏을 쓰고, 리포트 블록은 저장된 JSON에서 만든 것과 같다', t => {
  const { repo, dir, timing } = startedRun(t)
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  const saved = savedSnapshot(timing)
  assert.equal(saved.error, undefined, saved.error)
  assert.equal(saved.value.status, 'complete')
  assert.equal(saved.value.target.worktree, 'clean')
  assert.equal(saved.value.target.head, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim())
  assert.deepEqual(saved.value.drift, [])
  assert.equal(saved.value.findings[0].disposition, 'upheld')
  assert.equal(saved.value.openQuestions.length, 1)
  assert.deepEqual(saved.value.inputs.map(input => input.role).filter((role, at, all) => all.indexOf(role) === at), ['timeline', 'routed', 'verdicts', 'result'])
  // 리포트에 붙이는 블록은 저장된 파일로 다시 만들 수 있다
  assert.equal(out.stdout, `${renderSnapshotMarkdown(saved.value)}\n`)

  // 같은 실행을 다시 돌리면 같은 자리를 바꾼다
  const again = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(again.status, 0, again.stderr)
})

test('preflight 뒤에 작업 트리가 바뀌면 스냅숏이 그 사실을 남긴다', t => {
  const { repo, dir, timing } = startedRun(t)
  writeFileSync(join(repo, 'a.txt'), 'edited after preflight\n')
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  const saved = savedSnapshot(timing).value
  assert.equal(saved.target.worktree, 'clean', '대상은 시작할 때 기록한 값이다')
  assert.deepEqual(saved.drift.map(entry => entry.field), ['worktree'])
  assert.match(out.stdout, /검토 도중 대상이 바뀌었다/)
})

// 2026-12-22 storage-mesh-sort 실행: 리포트가 무엇이 바뀌었는지 말하지 않았다. 스크립트가 시작한 커밋 뒤로 바뀐 파일과 리뷰 범위를 읽어 싣는다.
test('preflight 뒤에 커밋이 들어오면 바뀐 파일 · 커밋 수 · 그 파일의 지적을 스냅숏에 싣는다', t => {
  const { repo, dir, timing } = startedRun(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' })
  writeFileSync(join(repo, 'a.txt'), 'committed during review\n')
  git('commit', '-qam', 'during review')
  writeFileSync(join(repo, 'c.txt'), 'new\n')
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  const saved = savedSnapshot(timing).value
  assert.deepEqual(saved.drift.map(entry => entry.field), ['head', 'worktree'])
  assert.deepEqual(
    [saved.driftDetail.files, saved.driftDetail.newCommits, saved.driftDetail.findings, saved.driftDetail.inScope, saved.driftDetail.verified],
    [['a.txt', 'c.txt'], 1, ['04-3#1'], [], false],
  )
  assert.match(out.stdout, /바뀐 파일 2개\(시작 때의 작업 트리\(커밋하지 않은 변경 포함\)와 지금 작업 트리를 견줬다\): `a\.txt` · `c\.txt` — 리뷰 범위 안 0개\. 그 파일에 있는 지적: `04-3` `a\.txt:1`\./)
})

// PR #127 리뷰 2: 시작한 커밋과 지금을 견주면, 시작 때 고쳐 둔 파일을 도중에 되돌린 것이 「바뀐 파일 0개 — 다시 리뷰할 파일은
// 없다」로 나왔다. 스냅숏은 preflight가 남긴 시작 때의 작업 트리(`target.json`)와 지금을 견준다.
test('시작 때 고쳐 둔 파일을 도중에 되돌리면 그 파일을 바뀐 파일로 싣는다 — 시작 때 상태를 모르면 모른다고 적는다', t => {
  const { repo, dir, timing } = startedRun(t, { before: repo => writeFileSync(join(repo, 'a.txt'), 'dirty at start\n') })
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  const saved = savedSnapshot(timing).value
  assert.deepEqual(saved.drift.map(entry => entry.field), ['worktree'])
  assert.deepEqual([saved.driftDetail.files, saved.driftDetail.findings], [['a.txt'], ['04-3#1']])
  assert.doesNotMatch(out.stdout, /다시 리뷰할 파일은 없다/)
  // 시작 때 상태 파일이 없으면(예전 실행) 바뀐 파일을 모른다고 적는다 — 시작한 커밋과 견준 0개를 싣지 않는다
  rmSync(join(timing, `${RUN}.target.json`))
  assert.equal(snapshot(dir, repo, ['--verification-state', 'ran']).status, 0)
  assert.equal(savedSnapshot(timing).value.driftDetail.files, null)
})

// PR #127 리뷰 5: `--repo`를 주지 않으면 부른 폴더를 쟀다. 리뷰를 시작한 저장소 폴더(`run.start`의 `repoPath`)를 잰다.
test('--repo를 주지 않으면 리뷰를 시작한 저장소 폴더를 잰다', t => {
  const { repo, dir, timing } = startedRun(t)
  writeFileSync(join(repo, 'a.txt'), 'edited after preflight\n')
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--run', RUN, '--rules', RULES, '--verification-state', 'ran'], { cwd: dir, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(savedSnapshot(timing).value.drift.map(entry => entry.field), ['worktree'])
})

test('검증 대상이 있는데 판정 파일이 없으면 멈춘다 — 검증 실패로 조용히 채우지 않는다', t => {
  const { repo, dir, timing } = startedRun(t, { verdicts: null })
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /판정 파일이 없다/)
  // 검증자가 하나도 결과를 내지 못했다는 것을 호출자가 말하면 그대로 남긴다
  const declared = snapshot(dir, repo, ['--verification-state', 'ran', '--no-verdicts'])
  assert.equal(declared.status, 0, declared.stderr)
  assert.equal(savedSnapshot(timing).value.findings[0].disposition, 'verification-unavailable')
})

test('검증 대상이 없으면 판정 파일이 없어도 된다', t => {
  const { repo, dir } = startedRun(t, { candidates: [candidate({ eligibility: 'SKIP-VERIFY', route: 'none' })], verdicts: null })
  assert.equal(snapshot(dir, repo, ['--verification-state', 'ran']).status, 0)
})

test('검증을 끈 실행에 판정 파일을 주면 거부한다', t => {
  const { repo, dir, timing } = startedRun(t)
  const out = snapshot(dir, repo, ['--verification-state', 'disabled', '--verdicts', join(timing, `${RUN}.verdicts.json`)])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /disabled/)
  assert.equal(snapshot(dir, repo, ['--verification-state', 'disabled']).status, 0)
})

test('--verification-state가 없으면 추측하지 않고 멈춘다', t => {
  const { repo, dir } = startedRun(t)
  const out = snapshot(dir, repo)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--verification-state/)
})

test('routed 출력이나 수집한 결과 파일이 없으면 멈춘다', t => {
  const { repo, dir, timing } = startedRun(t)
  rmSync(join(timing, `${RUN}.props.json`))
  const missingResult = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(missingResult.status, 2)
  assert.match(missingResult.stderr, /props/)
  rmSync(join(timing, `${RUN}.routed.json`))
  const missingRouted = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(missingRouted.status, 2)
  assert.match(missingRouted.stderr, /routed/)
})

test('시작되지 않은 실행에는 스냅숏을 만들지 않는다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-empty-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = snapshot(dir, dir, ['--verification-state', 'ran'])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /run\.start/)
})

test('--show는 저장된 스냅숏을 검사하고 같은 블록을 낸다. 잘린 파일은 거부한다', t => {
  const { repo, dir, timing } = startedRun(t)
  const written = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(written.status, 0, written.stderr)
  const path = join(timing, `${RUN}.snapshot.json`)
  const shown = spawnSync(process.execPath, [SCRIPT, '--show', path], { encoding: 'utf8' })
  assert.equal(shown.status, 0, shown.stderr)
  assert.equal(shown.stdout, written.stdout)

  const text = readFileSync(path, 'utf8')
  writeFileSync(path, text.slice(0, Math.floor(text.length / 2)))
  const truncated = spawnSync(process.execPath, [SCRIPT, '--show', path], { encoding: 'utf8' })
  assert.equal(truncated.status, 1)
  assert.match(truncated.stderr, /JSON이 아니다/)
  assert.equal(truncated.stdout, '')
})

test('모르는 플래그와 남은 토큰은 거부한다', t => {
  const { repo, dir } = startedRun(t)
  assert.equal(snapshot(dir, repo, ['--verification-state', 'ran', '--bogus', 'x']).status, 2)
  assert.equal(snapshot(dir, repo, ['--verification-state', 'ran', 'stray']).status, 2)
})

test('재현 근거 파일이 있으면 지적에 요약을 싣고 그 파일들의 해시를 남긴다', t => {
  const { repo, dir, timing } = startedRun(t)
  const evidence = args => spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-evidence.mjs'), ...args], { cwd: repo, encoding: 'utf8' })
  const executed = evidence(['exec', '--dir', dir, '--run', RUN, '--candidate', '04-3#1', '--expect-exit', '1', '--', process.execPath, '-e', 'process.exit(1)'])
  assert.equal(executed.status, 0, executed.stderr)
  const input = join(dir, 'entries.json')
  writeFileSync(input, JSON.stringify({ entries: [{ candidateId: '04-3#1', method: 'executed', condition: 'c', expected: 'e', executions: [JSON.parse(executed.stdout).id] }] }))
  const noted = evidence(['note', '--dir', dir, '--run', RUN, '--input', input])
  assert.equal(noted.status, 0, noted.stderr)

  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  const saved = savedSnapshot(timing).value
  assert.deepEqual(saved.findings[0].evidence, { method: 'executed', valid: true, headOutcome: 'reproduced', headUsable: true, comparison: 'base-unmeasured' })
  const roles = saved.inputs.map(entry => entry.role)
  assert.ok(roles.includes('evidence'))
  assert.ok(roles.includes('execution'))
})

test('재현 근거 파일을 읽을 수 없으면 스냅숏을 쓰지 않는다 — 근거 없음으로 읽지 않는다', t => {
  const { repo, dir, timing } = startedRun(t)
  writeFileSync(join(timing, `${RUN}.evidence.json`), '{"schemaVersion": 1, "kind": "review-evid')
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /근거/)
})

test('--out은 리포트 블록을 파일에 쓰고 쓴 자리만 낸다 — 블록은 저장된 스냅숏에서 만든 것과 같다', t => {
  // 2026-10-13 실행은 이 블록을 PowerShell 변수로 받아 리포트에 끼웠고, 한글이 깨진 리포트를 저장했다.
  const { repo, dir, timing } = startedRun(t)
  const path = join(timing, `${RUN}.plan.md`)
  const out = snapshot(dir, repo, ['--verification-state', 'ran', '--out', path])
  assert.equal(out.status, 0, out.stderr)
  assert.equal(readFileSync(path, 'utf8'), `${renderSnapshotMarkdown(savedSnapshot(timing).value)}\n`)
  assert.equal(JSON.parse(out.stdout).out, path)
})

// 기존 구현 검색(C-6C) — 끝(`reuse.done`)이 가리키는 결과 파일을 검증 준비와 같은 함수로 읽고, 입력으로 해시를 남긴다.
// 다른 실행의 결과 파일이면 생략 수를 싣지 않는다 — 상태와 대상 수는 기록에서 나오므로 그대로 그린다.
const withReuse = (t, docOverrides = {}) => {
  const run = startedRun(t)
  const sidecar = join(run.timing, `${RUN}.jsonl`)
  const start = readFileSync(sidecar, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).find(event => event.phase === 'run.start')
  const contextPath = join(run.timing, `${RUN}.reuse-context.json`)
  writeFileSync(contextPath, JSON.stringify({
    schemaVersion: 1, kind: 'reuse-context', runId: start.runId, searchId: 's1', head: start.head, status: 'partial',
    targets: [{ targetId: 't1', status: 'partial', candidates: [], limits: { reached: ['candidates'], omittedCandidates: 4, omittedHits: 0 } }],
    ...docOverrides,
  }))
  const at = new Date().toISOString()
  for (const event of [
    { phase: 'reuse.planned', searchId: 's1', scopeSha256: 'h', plan: 'p' },
    { phase: 'reuse.start', searchId: 's1', plan: 'p' },
    { phase: 'reuse.done', searchId: 's1', status: 'partial', reason: 'limits-or-errors', targets: { partial: 1 }, out: contextPath },
  ]) fs.appendFileSync(sidecar, `${JSON.stringify({ at, ...event })}\n`)
  return { ...run, contextPath }
}

test('검색 결과 파일을 읽어 생략 수를 싣고, 그 파일을 입력으로 해시와 함께 남긴다', t => {
  const { repo, dir, timing, contextPath } = withReuse(t)
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  const saved = savedSnapshot(timing)
  assert.equal(saved.error, undefined, saved.error)
  assert.deepEqual([saved.value.reuse.state, saved.value.reuse.status, saved.value.reuse.targets, saved.value.reuse.omitted],
    ['done', 'partial', { partial: 1 }, { candidates: 4, hits: 0, quotes: 0 }])
  const input = saved.value.inputs.find(entry => entry.role === 'reuse-context')
  assert.ok(input, JSON.stringify(saved.value.inputs.map(entry => entry.role)))
  assert.equal(join(dir, input.path), contextPath)
  assert.match(out.stdout, /검색 대상 1개 중 부분 완료 1 \(상한으로 생략한 후보 4개\)/)
})

test('다른 실행의 검색 결과 파일은 쓰지 않는다 — 경고를 내고 생략 수 없이 그린다', t => {
  const { repo, dir, timing } = withReuse(t, { runId: 'r-other' })
  const out = snapshot(dir, repo, ['--verification-state', 'ran'])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, /기존 구현 검색 결과의 runId/)
  const saved = savedSnapshot(timing).value
  assert.equal(saved.reuse.state, 'done')
  assert.equal('omitted' in saved.reuse, false)
  assert.equal(saved.inputs.some(entry => entry.role === 'reuse-context'), false)
})
