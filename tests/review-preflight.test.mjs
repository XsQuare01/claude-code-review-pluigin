import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 리뷰가 시작되기 전에 시작됐다는 사실부터 남기는 관문을 고정한다.
//
// 왜 있는가: C-9는 첫 sub-agent보다 먼저 `run.start`를 남기라고 하지만 그것은
// 기억해야 하는 지시였다. 2026-09-08의 한 실행(357개 파일, 3시간 28분)은 계약
// 문서를 읽고도 타임라인을 한 줄도 남기지 않았다 — 컨텍스트 압축 때문이 아니라
// (첫 producer보다 55분 뒤에야 압축이 일어났다) 시작 단계에서 건너뛴 것이다.
// 그래서 기록을 모델이 출력을 필요로 하는 자리로 옮겼다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'review-preflight.mjs')
const RULES = join(ROOT, 'review-rules')
const RUN = 'code-review-full-feat-x-2026-09-08'

const freshDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * 일회용 저장소를 만들어 그 안에서 잰다.
 *
 * 이 저장소의 `main`을 base로 쓰면 **테스트가 주변 상태에 의존한다.** 실제로 CI의
 * 체크아웃에는 로컬 `main` ref가 없어서, 로컬에서 통과한 네 건이 거기서 전부
 * 깨졌다. 범위를 재는 스크립트를 검증하는 테스트가 재는 대상 저장소를 스스로
 * 만들지 않으면, 통과 여부가 "지금 어느 브랜치가 있는가"에 달린다.
 *
 * 커밋이 둘이라 base와 HEAD 사이에 파일 하나가 바뀐 상태가 된다. 한 번 만들어
 * 재사용하되 테스트는 읽기만 한다.
 */
let scratch = null
const scratchRepo = () => {
  if (scratch) return scratch
  const dir = mkdtempSync(join(tmpdir(), 'preflight-repo-'))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: dir, stdio: 'ignore' })
  git('init', '-q')
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  writeFileSync(join(dir, 'b.txt'), 'b\n')
  git('add', '-A')
  git('commit', '-qm', 'change')
  scratch = { dir, base }
  return scratch
}
process.on('exit', () => {
  if (scratch) rmSync(scratch.dir, { recursive: true, force: true })
})

const preflight = (dir, extra = []) => {
  const repo = scratchRepo()
  return spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--rules', RULES, '--workflow', 'full',
    '--repo', repo.dir, '--base', repo.base, '--host', 'test', ...extra,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

const linesOf = dir => readFileSync(join(dir, '.timing', `${RUN}.jsonl`), 'utf8')
  .split('\n').filter(Boolean).map(line => JSON.parse(line))

test('--model을 주면 run.start에 남고, 주지 않으면 필드가 없다 — 두 실행을 견줄 때 모델이 같았는지 본다', t => {
  const withModel = freshDir(t)
  assert.equal(preflight(withModel, ['--model', 'model-x']).status, 0)
  assert.equal(linesOf(withModel).find(line => line.phase === 'run.start').model, 'model-x')
  const without = freshDir(t)
  assert.equal(preflight(without).status, 0)
  assert.equal('model' in linesOf(without).find(line => line.phase === 'run.start'), false)
})

test('후보 수를 catalog에서 세고, 후보가 아닌 모듈은 이유와 함께 낸다', t => {
  // 한 리포트가 후보를 20개가 아니라 21개로 적었다 — synthesis 전용 모듈을
  // 후보로 세면서. 세는 일을 스크립트로 옮기면 그 오류가 생길 자리가 없다.
  const out = preflight(freshDir(t))
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /후보 모듈 +20개/)
  assert.match(out.stdout, /후보 아님 +00 — 공통 컨텍스트 전용/)
  assert.match(out.stdout, /후보 아님 +10 — post-verification-synthesis/)
  assert.match(out.stdout, /특수 패스 +props math exception/)
})

test('run.start를 사이드카에 남긴다', t => {
  const dir = freshDir(t)
  assert.equal(preflight(dir).status, 0)
  const [first] = linesOf(dir)
  assert.equal(first.phase, 'run.start')
  assert.equal(first.candidates, 20)
  assert.equal(first.host, 'test')
  assert.equal(first.workflow, 'full')
  assert.equal(typeof first.changedFiles, 'number')
  assert.match(first.version, /^\d+\.\d+\.\d+$/)
  // 규칙 경로와 버전은 서로 다른 설치에서 올 수 있다(C-1의 홈 사본). 둘을 각각
  // 남겨야 그 어긋남이 사이드카에 보인다.
  assert.equal(first.rules, RULES)
})

test('run.start에 무엇을 리뷰하는지를 남긴다 — 실행 ID, HEAD, 작업 트리, 저장소, 규칙 내용', t => {
  // 브랜치와 merge-base만으로는 두 실행이 같은 대상을 봤는지 말할 수 없다. 같은 HEAD에서
  // 작업 트리만 바뀐 두 실행이 기록상 똑같았다(#88 PR 0).
  const dir = freshDir(t)
  const repo = scratchRepo()
  const out = preflight(dir)
  assert.equal(out.status, 0, out.stderr)
  const [first] = linesOf(dir)
  assert.match(first.runId, /^[0-9a-f-]{36}$/)
  assert.equal(first.head, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim())
  assert.equal(first.base, repo.base)
  assert.equal(first.worktree, 'clean')
  assert.equal(first.dirtyFiles, 0)
  assert.equal(first.repoRoot, repo.base)
  assert.equal(first.repo, undefined, '원격이 없으면 필드를 비워 둔다 — 없는 값을 지어 넣지 않는다')
  assert.match(first.rulesDigest, /^sha256:[0-9a-f]{64}$/)
  assert.ok(out.stdout.includes(first.runId), out.stdout)
  assert.match(out.stdout, /작업 트리 +clean/)
})

test('리포트 디렉터리가 저장소 안이어도 작업 트리를 바꾼 것으로 세지 않는다', t => {
  // 기본 저장 위치 `./review-reports/`는 대상 저장소 안이다. preflight가 쓰는 타임라인이
  // 대상을 바꾼 것으로 보이면, 그 뒤의 어떤 비교도 같은 실행을 다른 대상으로 읽는다.
  const repoDir = mkdtempSync(join(tmpdir(), 'preflight-dirty-'))
  t.after(() => rmSync(repoDir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: repoDir, stdio: 'ignore' })
  git('init', '-q')
  writeFileSync(join(repoDir, 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const reports = join(repoDir, 'review-reports')
  const run = (dir, name) => spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', name, '--rules', RULES, '--workflow', 'full',
    '--repo', repoDir, '--base', 'HEAD', '--host', 'test',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(run(reports, 'code-review-full-first-2026-10-12').status, 0)
  const second = run(reports, 'code-review-full-second-2026-10-12')
  assert.equal(second.status, 0, second.stderr)
  const read = name => JSON.parse(readFileSync(join(reports, '.timing', `${name}.jsonl`), 'utf8').split('\n')[0])
  assert.equal(read('code-review-full-second-2026-10-12').worktree, 'clean')

  // 커밋하지 않은 변경은 대상이다. diff에는 없지만 파일을 읽는 단계는 그 내용을 본다.
  writeFileSync(join(repoDir, 'a.txt'), 'edited\n')
  const dirty = run(reports, 'code-review-full-third-2026-10-12')
  assert.equal(dirty.status, 0, dirty.stderr)
  assert.match(read('code-review-full-third-2026-10-12').worktree, /^sha256:/)
  assert.equal(read('code-review-full-third-2026-10-12').dirtyFiles, 1)
  assert.match(dirty.stdout, /커밋하지 않은 변경 1개/)
})

test('선택 패스는 켰는지를 run.start에 남긴다 — 기본은 꺼짐이다', t => {
  // correctness 패스는 full에서 켰을 때만 돈다(#88 PR 1). 켰는지를 기록이 말하지 않으면,
  // 결과가 없는 것이 "안 켰다"인지 "켰는데 실패했다"인지 가를 수 없다.
  const off = freshDir(t)
  const outOff = preflight(off)
  assert.equal(outOff.status, 0, outOff.stderr)
  assert.equal(linesOf(off)[0].correctness, 'off')
  assert.match(outOff.stdout, /특수 패스 +props math exception —/)
  assert.match(outOff.stdout, /선택 패스 +correctness 꺼짐/)

  const on = freshDir(t)
  const outOn = preflight(on, ['--correctness', 'on'])
  assert.equal(outOn.status, 0, outOn.stderr)
  assert.equal(linesOf(on)[0].correctness, 'on')
  assert.match(outOn.stdout, /선택 패스 +correctness 켜짐/)
})

test('시간·호출 한도와 죽은 시도로 볼 시간을 run.start에 남긴다 — 주지 않은 한도는 없다', t => {
  // 작업 대장(C-12)이 이 값으로 디스패치를 멈춘다. 주지 않은 한도를 기본값으로 지어 넣으면 사용자가
  // 정하지 않은 이유로 리뷰가 멈춘다.
  const none = freshDir(t)
  assert.equal(preflight(none).status, 0)
  const plain = linesOf(none)[0]
  assert.equal(plain.maxTasks, undefined)
  assert.equal(plain.maxDurationSec, undefined)
  assert.equal(plain.staleAfterSec, 1200)

  const limited = freshDir(t)
  const out = preflight(limited, ['--max-duration', '30m', '--max-tasks', '40', '--stale-after', '15m', '--continues', 'run-before'])
  assert.equal(out.status, 0, out.stderr)
  const start = linesOf(limited)[0]
  assert.deepEqual([start.maxDurationSec, start.maxTasks, start.staleAfterSec, start.continues], [1800, 40, 900, 'run-before'])
  assert.match(out.stdout, /한도 +호출 40개 · 시간 30분/)
  assert.match(out.stdout, /이어 받음 +앞 실행 run-before/)
})

// 이전 리뷰와 비교하는 실행(C-13). 같은 저장소의 읽을 수 있는 스냅숏만 받는다.
const previousSnapshot = (dir, overrides = {}) => {
  const repo = scratchRepo()
  const root = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim()
  const snapshot = {
    schemaVersion: 1, kind: 'review-snapshot', createdAt: '2026-10-06T00:00:00.000Z',
    run: { runId: 'run-before', name: 'n', workflow: 'full', pluginVersion: 'v', rules: 'r', rulesDigest: `sha256:${'a'.repeat(64)}`, host: 'h', startedAt: 'x' },
    target: { repo: null, repoRoot: root, branch: 'b', base: 'main', mergeBase: repo.base, head: repo.base, worktree: 'clean', dirtyFiles: 0 },
    drift: [], status: 'complete', scope: { modules: [], counts: { applied: 0, ok: 0, failed: 0, missing: 0, skipped: 0, unknown: 0 } },
    verification: { state: 'ran' }, findings: [], openQuestions: [], inputs: [], notes: [],
    ...overrides,
  }
  const path = join(dir, `before-${Object.keys(overrides).join('-') || 'plain'}.snapshot.json`)
  writeFileSync(path, JSON.stringify(snapshot))
  return path
}

test('--previous는 이전 리뷰의 스냅숏을 해시와 함께 run.start에 남긴다', t => {
  const dir = freshDir(t)
  const path = previousSnapshot(dir)
  const out = preflight(dir, ['--previous', path])
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stderr, /닫힌 목록에 없다/)
  const start = linesOf(dir)[0]
  assert.equal(start.previousRunId, 'run-before')
  assert.match(start.previousSha256, /^[0-9a-f]{64}$/)
  assert.ok(start.previousSnapshot.endsWith('before-plain.snapshot.json'))
  assert.match(out.stdout, /이전 리뷰 +run-before/)
})

test('--previous는 읽을 수 없거나 계약에 맞지 않는 스냅숏이면 시작하지 않는다 — 이전 지적 0건으로 읽지 않는다', t => {
  const dir = freshDir(t)
  assert.equal(preflight(dir, ['--previous', join(dir, 'missing.json')]).status, 2)
  const broken = join(dir, 'broken.json')
  writeFileSync(broken, '{"schemaVersion":1,"kind":"review-snapshot"')
  const out = preflight(dir, ['--previous', broken])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--previous의 스냅숏을 쓸 수 없다/)
  const other = previousSnapshot(dir, { run: { runId: 'r', name: 'n', workflow: 'fast', pluginVersion: 'v', rules: 'r', rulesDigest: `sha256:${'a'.repeat(64)}`, host: 'h', startedAt: 'x' } })
  assert.match(preflight(dir, ['--previous', other]).stderr, /같은 워크플로우의 리뷰와만 비교한다/)
})

test('읽지 못하는 한도는 거부한다 — 잘못 읽은 한도는 한도가 없는 것보다 나쁘다', t => {
  for (const extra of [['--max-duration', '0'], ['--max-duration', '30 minutes'], ['--max-tasks', '0'], ['--max-tasks', '2.5'], ['--stale-after', 'soon']]) {
    const out = preflight(freshDir(t), extra)
    assert.equal(out.status, 2, extra.join(' '))
    assert.match(out.stderr, new RegExp(extra[0]))
  }
})

test('호스트가 시간 상한을 어디까지 지킬 수 있는지 함께 낸다', t => {
  const out = preflight(freshDir(t), ['--max-duration', '1h'])
  assert.equal(out.status, 0, out.stderr)
  // preflight 헬퍼는 --host test로 시작한다. 모르는 호스트에는 아무 능력도 가정하지 않는다.
  assert.match(out.stdout, /알려지지 않은 호스트 — 아무 능력도 가정하지 않는다/)
  assert.match(out.stdout, /멈추지 못한다/)
})

test('선택 패스가 없는 워크플로우에서 켜면 거부한다', t => {
  const dir = freshDir(t)
  const repo = scratchRepo()
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--rules', RULES, '--workflow', 'props',
    '--repo', repo.dir, '--base', repo.base, '--host', 'test', '--correctness', 'on',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /correctness/)
  assert.equal(preflight(freshDir(t), ['--correctness', 'maybe']).status, 2)
})

// 검증 준비와 흐름(review-flow)이 같은 값을 읽도록 교차검증 모드를 기록에 남긴다(PR #117 리뷰: 다시 낸 명령에서 off가 빠졌다)
test('full은 교차검증 모드를 run.start에 남긴다 — 기본은 selective, 다른 워크플로우에는 줄 수 없다', t => {
  const plain = freshDir(t)
  assert.equal(preflight(plain).status, 0)
  assert.equal(linesOf(plain)[0].verify, 'selective')
  const off = freshDir(t)
  const outOff = preflight(off, ['--verify', 'off'])
  assert.equal(outOff.status, 0, outOff.stderr)
  assert.equal(linesOf(off)[0].verify, 'off')
  assert.equal(preflight(freshDir(t), ['--verify', 'none']).status, 2)
  const repo = scratchRepo()
  const props = spawnSync(process.execPath, [
    SCRIPT, '--dir', freshDir(t), '--run', RUN, '--rules', RULES, '--workflow', 'props',
    '--repo', repo.dir, '--base', repo.base, '--host', 'test', '--verify', 'off',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(props.status, 2)
  assert.match(props.stderr, /--verify/)
})

test('--dry-run은 계산만 하고 쓰지 않는다', t => {
  const dir = freshDir(t)
  const out = preflight(dir, ['--dry-run'])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /--dry-run, 쓰지 않았다/)
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.jsonl`)), false)
})

test('--run이 .md로 끝나면 시작하지 않고 basename을 알려 준다', t => {
  // 2026-09-30의 한 실행은 리포트 파일 이름을 그대로 넘겨 기록이 전부 `….md.jsonl`로
  // 남았다. 끝에 가서 `--check`가 이름이 다르다고 짚었지만, 그때는 바꿀 수 없다.
  const dir = freshDir(t)
  const repo = scratchRepo()
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', `${RUN}.md`, '--rules', RULES, '--workflow', 'full',
    '--repo', repo.dir, '--base', repo.base, '--host', 'test',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.ok(out.stderr.includes(`"${RUN}"`), out.stderr)
  assert.equal(existsSync(join(dir, '.timing')), false)
})

test('이미 시작된 타임라인에 두 번째 시작을 얹지 않는다', t => {
  // 한 파일에 두 실행이 섞이면 어느 줄이 어느 실행인지 가릴 수 없다.
  const dir = freshDir(t)
  assert.equal(preflight(dir).status, 0)
  const again = preflight(dir)
  assert.equal(again.status, 2)
  assert.match(again.stderr, /이미 시작된 타임라인이다/)
  // 첫 실행이 남긴 시작과 범위만 있다 — 두 번째 시작은 없다
  assert.deepEqual(linesOf(dir).map(line => line.phase), ['run.start', 'scope.done'])
})

test('없는 규칙 경로는 거부한다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--rules', join(dir, 'nope'), '--workflow', 'full', '--repo', scratchRepo().dir,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--rules not found/)
})

test('해석되지 않는 base는 조용히 HEAD로 바꾸지 않는다', t => {
  // 범위가 조용히 달라지면 리뷰가 무엇을 봤는지 리포트만 보고 알 수 없다.
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', freshDir(t), '--run', RUN, '--rules', RULES, '--workflow', 'full',
    '--repo', scratchRepo().dir, '--base', 'no-such-ref-here',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /맞춰볼 수 없다/)
})

test('인용을 빠뜨려 남은 토큰은 거부한다', t => {
  const dir = freshDir(t)
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', dir, '--run', RUN, '--rules', RULES, '--workflow', 'full', '--repo', scratchRepo().dir, '--host', '검토', '완료',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /unexpected argument/)
})

test('catalog에 없는 워크플로우는 거부한다', t => {
  const out = spawnSync(process.execPath, [
    SCRIPT, '--dir', freshDir(t), '--run', RUN, '--rules', RULES, '--workflow', 'nope', '--repo', scratchRepo().dir,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /catalog\.json에 없다/)
})

test('같은 플래그가 두 번 오면 거부한다', t => {
  // 값을 읽는 쪽은 첫 번째만 본다. 두 번째를 조용히 버리면 넘긴 값과 쓰인 값이
  // 다른데 아무도 모른다 — 실제로 이 테스트를 쓰다가 그 상태를 만들었다.
  const out = preflight(freshDir(t), ['--base', 'HEAD'])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /두 번 왔다/)
})

// ── 쌓인 PR의 기준(C-4) ────────────────────────────────────────────────────
//
// 다른 PR 위에 쌓은 PR은 base가 아래 PR의 브랜치다. `--base`를 주지 않으면 preflight가 지금 브랜치의 열린
// PR의 base를 기준으로 잡는다 — main을 기준으로 잡으면 아래 PR의 변경까지 리뷰한다.

const stackedRepo = t => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-stacked-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: dir, encoding: 'utf8' }).trim()
  const commit = file => {
    writeFileSync(join(dir, file), `${file}\n`)
    git('add', '-A')
    git('commit', '-qm', file)
  }
  git('init', '-q')
  commit('a.txt')
  git('switch', '-q', '-c', 'lower')
  commit('lower.txt')
  git('switch', '-q', '-c', 'upper')
  commit('upper.txt')
  git('update-ref', 'refs/remotes/origin/lower', git('rev-parse', 'lower'))
  git('branch', '-D', 'lower')
  return { dir, git }
}

const preflightIn = (repo, dir, extra) => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', RUN, '--rules', RULES, '--workflow', 'full', '--repo', repo.dir, '--host', 'test', ...extra,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

test('--base 없이 쌓인 PR에서 시작하면 그 PR의 base를 기준으로 잡고, 무엇을 기준으로 했는지 남긴다', t => {
  const repo = stackedRepo(t)
  const dir = freshDir(t)
  const pr = join(dir, 'pr.json')
  writeFileSync(pr, JSON.stringify({ number: 96, baseRefName: 'lower', headRefName: 'upper', state: 'OPEN', url: 'u' }), 'utf8')
  const out = preflightIn(repo, dir, ['--pr-json', pr])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /base {10}origin\/lower \(PR #96의 base — 기본 브랜치가 아니라 `lower` 위에 쌓인 PR이다/)
  assert.match(out.stdout, /변경 파일 {5}1개/)
  const [start] = linesOf(dir)
  assert.deepEqual([start.base, start.baseSource, start.prNumber, start.prBase, start.changedFiles], ['origin/lower', 'pr', 96, 'lower', 1])
  assert.equal(start.mergeBase, repo.git('rev-parse', 'origin/lower'))
})

test('PR을 보지 않으면 지금까지처럼 main을 기준으로 잡고, 사용자가 준 --base는 그대로 쓴다', t => {
  const repo = stackedRepo(t)
  const dir = freshDir(t)
  assert.equal(preflightIn(repo, dir, ['--no-pr']).status, 0)
  const [start] = linesOf(dir)
  assert.deepEqual([start.base, start.baseSource, start.changedFiles, 'prNumber' in start], ['main', 'default', 2, false])
  const other = freshDir(t)
  assert.equal(preflightIn(repo, other, ['--base', 'origin/lower']).status, 0)
  assert.deepEqual([linesOf(other)[0].base, linesOf(other)[0].baseSource], ['origin/lower', 'user'])
})

test('PR의 base를 찾을 수 없으면 시작하지 않는다 — 기록도 남기지 않는다', t => {
  const repo = stackedRepo(t)
  const dir = freshDir(t)
  const pr = join(dir, 'pr.json')
  writeFileSync(pr, JSON.stringify({ number: 96, baseRefName: 'gone', state: 'OPEN' }), 'utf8')
  const out = preflightIn(repo, dir, ['--pr-json', pr])
  assert.equal(out.status, 2)
  assert.match(out.stderr, /git fetch origin gone/)
  assert.equal(existsSync(join(dir, '.timing', `${RUN}.jsonl`)), false)
})

// ── 2.21.0 실행(2026-10-12) 후속 ─────────────────────────────────────────
//
// 그 실행은 이름을 `full-code-review-2026-10-12`로 지어 C-7의 형식을 벗어났고, 리포트를 대상 저장소 루트에
// 썼으며, `scope.done`에 테스트·mock 249개를 빼고도 `excluded: 0`을 적었다.

const SCOPE_PATHS = ['src/app.ts', 'src/app.test.ts', 'src/__tests__/b.ts', 'src/__mocks__/api.ts', 'src/ui/Button.spec.tsx', 'src/mockData/x.json', 'src/mockery.ts']

const scopeRepo = (t, paths = SCOPE_PATHS) => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-scope-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  for (const path of paths) {
    mkdirSync(join(dir, dirname(path)), { recursive: true })
    writeFileSync(join(dir, path), `${path}\n`)
  }
  git('add', '-A')
  git('commit', '-qm', 'change')
  return { dir, base }
}

const preflightAt = (repo, dir, run, extra = []) => spawnSync(process.execPath, [
  SCRIPT, '--dir', dir, '--run', run, '--rules', RULES, '--workflow', 'full', '--repo', repo.dir, '--base', repo.base, '--host', 'test', ...extra,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

// PR #127 리뷰 2 · 5: 스냅숏은 시작한 커밋과 지금을 견줘, 시작 때 고쳐 둔 파일을 도중에 되돌린 것을 놓쳤다. 단계 끝의 대상은
// 그 줄을 부른 폴더에서 재서, 같은 저장소의 다른 worktree(비교할 트리)에서 부르면 그쪽을 쟀다. preflight가 시작 때 작업
// 트리의 자리별 상태(target.json)와 리뷰를 시작한 저장소 폴더(repoPath)를 남긴다.
test('preflight가 시작 때 작업 트리의 자리별 상태와 리뷰를 시작한 저장소 폴더를 남긴다', t => {
  const repo = scopeRepo(t)
  const dir = freshDir(t)
  writeFileSync(join(repo.dir, 'src', 'app.ts'), 'dirty at start\n')
  writeFileSync(join(repo.dir, 'extra.ts'), 'untracked at start\n')
  const out = preflightAt(repo, dir, RUN)
  assert.equal(out.status, 0, out.stderr)
  const start = linesOf(dir).find(line => line.phase === 'run.start')
  assert.equal(realpathSync(start.repoPath), realpathSync(repo.dir))
  const record = JSON.parse(readFileSync(join(dir, '.timing', `${RUN}.target.json`), 'utf8'))
  assert.deepEqual([record.runId, record.head, record.worktree], [start.runId, start.head, start.worktree])
  assert.deepEqual(record.entries.map(([path]) => path), ['extra.ts', 'src/app.ts'])
})

test('실행 이름이 C-7의 code-review-{workflow}- 형식이 아니면 시작하지 않고 예를 보인다', t => {
  const repo = scopeRepo(t)
  const dir = freshDir(t)
  const out = preflightAt(repo, dir, 'full-code-review-2026-10-12')
  assert.equal(out.status, 2)
  assert.match(out.stderr, /"code-review-full-"로 시작하지 않는다\. 예: code-review-full-main-\d{4}-\d{2}-\d{2}/)
  assert.equal(existsSync(join(dir, '.timing', 'full-code-review-2026-10-12.jsonl')), false)
})

test('preflight가 C-5의 이름 규칙으로 범위를 세어 scope.done과 목록 파일로 남긴다', t => {
  const repo = scopeRepo(t)
  const dir = freshDir(t)
  const out = preflightAt(repo, dir, RUN)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /리뷰 파일 {5}2개 \(제외 5개 — 테스트·mock, C-5\)/)
  const [start, scope] = linesOf(dir)
  assert.deepEqual([start.phase, start.changedFiles], ['run.start', 7])
  // 검토 안 함이 없어도 0을 남긴다 — 없는 필드는 "세지 않았다"로 읽힌다(C-9)
  assert.deepEqual([scope.phase, scope.files, scope.excluded, scope.outside], ['scope.done', 2, 5, 0])
  assert.doesNotMatch(out.stdout, /검토 안 함/)
  const list = JSON.parse(readFileSync(join(dir, '.timing', `${RUN}.scope.json`), 'utf8'))
  assert.deepEqual(list.files.sort(), ['src/app.ts', 'src/mockery.ts'])
  assert.equal(list.excluded.length, 5)
  assert.equal(list.runId, start.runId)
})

test('모노레포에서 React 규칙이 다루지 않는 언어의 파일을 검토 안 함으로 가르고 패키지 루트를 알린다', t => {
  // 2026-10-28 점검: michelo.studio의 한 범위에서 리뷰 대상 285개 중 `.py`가 94개였다(46개는 백엔드 테스트)
  const repo = scopeRepo(t, [
    'pyproject.toml',
    'apps/frontend/package.json',
    'apps/frontend/src/app.tsx',
    'apps/backend/pyproject.toml',
    'apps/backend/api/routes.py',
    'apps/backend/tests/test_routes.py',
    'manuals/export.py',
  ])
  const dir = freshDir(t)
  const out = preflightAt(repo, dir, RUN)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /리뷰 파일 {5}3개 \(제외 0개 — 테스트·mock, C-5\)/)
  assert.match(out.stdout, /검토 안 함 {4}4개 — React 규칙이 다루지 않는 언어: apps\/backend\(pyproject\.toml\) 3개 · 그 밖의 소스 1개\. 지적 대상이 아니고 리포트에 검토 안 함으로 남는다\(C-5\)/)
  // 루트에는 package.json이 없다 — 루트의 pyproject.toml은 리뷰 대상이지만 어느 패키지에도 속하지 않는다
  assert.match(out.stdout, /패키지 루트 {3}apps\/frontend\(2개\) — 프로필은 저장소 루트가 아니라 이 폴더에서 판정한다\(C-3\)/)
  const scope = linesOf(dir).find(line => line.phase === 'scope.done')
  assert.deepEqual([scope.files, scope.excluded, scope.outside, scope.otherApps], [3, 0, 4, [{ root: 'apps/backend', manifest: 'pyproject.toml', files: 3 }]])
  const list = JSON.parse(readFileSync(join(dir, '.timing', `${RUN}.scope.json`), 'utf8'))
  assert.deepEqual(list.files.sort(), ['apps/frontend/package.json', 'apps/frontend/src/app.tsx', 'pyproject.toml'])
  assert.deepEqual(list.outside.sort(), ['apps/backend/api/routes.py', 'apps/backend/pyproject.toml', 'apps/backend/tests/test_routes.py', 'manuals/export.py'])
  assert.deepEqual(list.packageRoots, [{ root: 'apps/frontend', files: 2 }])
  assert.deepEqual(list.otherApps, [{ root: 'apps/backend', manifest: 'pyproject.toml', files: 3 }])
})

test('git이 인용해 내는 이름(한글·공백)도 실제 경로로 남기고 이름 규칙을 그 경로에 적용한다', t => {
  // `git diff --name-only`는 ASCII 밖의 이름을 `"src/\355\225\234…"`처럼 따옴표와 8진수로 인용해 낸다
  // (core.quotePath). 그 문자열을 그대로 쓰면 목록의 경로를 열 수 없고, 첫 디렉터리가 `"__tests__`가 되어
  // 테스트 파일이 빠지지 않았다 — producer가 받는 범위가 틀린다.
  const repo = scopeRepo(t, ['src/한글.ts', '__tests__/한글.ts', 'src/그림 목록.tsx'])
  const dir = freshDir(t)
  const out = preflightAt(repo, dir, RUN)
  assert.equal(out.status, 0, out.stderr)
  const list = JSON.parse(readFileSync(join(dir, '.timing', `${RUN}.scope.json`), 'utf8'))
  assert.deepEqual(list.files.sort(), ['src/그림 목록.tsx', 'src/한글.ts'])
  assert.deepEqual(list.excluded, ['__tests__/한글.ts'])
  for (const path of [...list.files, ...list.excluded]) assert.ok(existsSync(join(repo.dir, path)), path)
})

test('리뷰 대상이 하나도 없으면 아무것도 쓰지 않고 멈춘다 — 다른 언어 앱만 바꾼 PR에 리뷰어를 띄우지 않는다', t => {
  // michelo.studio의 백엔드 핀 PR(#66)은 `apps/backend`의 두 파일만 바꿨다. 리뷰어를 띄우면 빈 범위에서 "지적 없음"
  // 리포트가 나오고, 그 리포트는 백엔드를 검토한 것처럼 읽힌다. 테스트만 바꾼 변경도 지적할 파일이 없다
  for (const paths of [['apps/backend/pyproject.toml', 'apps/backend/uv.lock'], ['src/a.test.ts']]) {
    const repo = scopeRepo(t, paths)
    const dir = freshDir(t)
    const out = preflightAt(repo, dir, RUN)
    assert.equal(out.status, 2, out.stdout)
    assert.match(out.stderr, /리뷰 대상이 없다 — 변경 파일 \d+개가 전부 테스트·mock\(\d+개\)이거나 검토 안 함\(\d+개\)이다/)
    assert.match(out.stderr, /리뷰어를 띄우지 않고 리포트도 쓰지 않는다/)
    assert.equal(existsSync(join(dir, '.timing')), false)
  }
})

test('리포트 디렉터리가 대상 저장소의 루트면 아무것도 쓰지 않고 멈추며 자리를 정하는 순서를 보인다', t => {
  // 2026-10-12에 세 실행 중 둘이 루트에 썼다. 사용자는 전역 지시로 문서 폴더를 정해 두고 있었다.
  const repo = scopeRepo(t)
  for (const extra of [[], ['--dry-run']]) {
    const out = preflightAt(repo, repo.dir, RUN, extra)
    assert.equal(out.status, 2, out.stdout)
    assert.match(out.stderr, /대상 저장소의 루트다/)
    assert.match(out.stderr, /1\. 사용자가 이번 요청에서 정한 곳[\s\S]*2\. 사용자·프로젝트 지시 파일[\s\S]*3\. 둘 다 없으면 .*review-reports/)
    assert.equal(existsSync(join(repo.dir, '.timing')), false)
  }
})

test('리포트 디렉터리가 저장소 안이고 무시 목록에 없으면 알리고 시작한다 — 사용자 지시가 먼저라고 덧붙인다', t => {
  const repo = scopeRepo(t)
  const out = preflightAt(repo, join(repo.dir, 'review-reports'), RUN)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /리포트 위치 {3}리포트 디렉터리\(review-reports\)가 대상 저장소 안에 있고 무시 목록에 없다/)
  assert.match(out.stdout, /사용자·프로젝트 지시에 문서 저장 위치가 있으면 그쪽이 먼저다/)
})

test('리포트 디렉터리가 무시 목록에 있으면 위치를 알리지 않는다', t => {
  const repo = scopeRepo(t)
  writeFileSync(join(repo.dir, '.gitignore'), 'review-reports/\n')
  const out = preflightAt(repo, join(repo.dir, 'review-reports'), RUN)
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stdout, /리포트 위치/)
})

// ── 2.26.0 실행(2026-10-13) 후속 ─────────────────────────────────────────
//
// 그 실행의 PR은 SDK를 main과 같은 버전으로 올렸지만, main이 그 버전에 맞춰 고친 코드는 아직 받지 않았다. HEAD에서
// typecheck·test가 실패했고 리포트는 "baseline 미측정"으로만 남겼다. main은 merge-base 뒤로 4커밋 앞서 `package.json`을
// 바꿔 두었다 — 리뷰 diff에는 보이지 않는 사실이다.

const behindRepo = t => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-behind-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: dir, encoding: 'utf8' }).trim()
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, dirname(path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    git('add', '-A')
    git('commit', '-qm', message)
  }
  git('init', '-q')
  commit({ 'package.json': '{"dependencies":{"sdk":"0.1.29"}}\n', 'src/judge.ts': 'd.bbox\n' }, 'base')
  git('switch', '-q', '-c', 'feature')
  commit({ 'package.json': '{"dependencies":{"sdk":"0.1.30"}}\n', 'src/dialog.tsx': 'dialog\n' }, 'bump sdk with the ui change')
  git('switch', '-q', 'main')
  commit({ 'package.json': '{"dependencies":{"sdk":"0.1.30"}}\n', 'src/judge.ts': 'd.bbox_xyxy\n' }, 'bump sdk and migrate')
  commit({ 'src/other.ts': 'other\n' }, 'unrelated')
  git('switch', '-q', 'feature')
  return { dir, git }
}

test('base가 merge-base 뒤로 앞서 나가 같은 파일을 바꿨으면 알리고 run.start에 남긴다 — 의존성 매니페스트 변경도 함께', t => {
  const repo = behindRepo(t)
  const dir = freshDir(t)
  const out = preflightIn(repo, dir, ['--base', 'main'])
  assert.equal(out.status, 0, out.stderr)
  // 겹친다는 것은 근거가 아니다 — 원인은 합친 트리에서 다시 돌려 가린다(PR #105 리뷰: 같은 파일의 진짜 회귀도 겹친다)
  assert.match(out.stdout, /base 앞섬 {5}main이 merge-base 뒤로 2커밋 앞서 있고, 이 브랜치와 같은 파일 1개를 바꿨다: package\.json — lint·typecheck·test는 base를 따라잡지 않은 HEAD에서 돈다\. 실패가 있으면 그것이 base를 따라잡지 않은 탓인지는 이 브랜치를 base에 합친 트리에서 다시 돌려 봐야 가릴 수 있다\. 파일이 겹친다는 것만으로 이 변경의 실패가 아니라고 하지 않는다\(C-6\)/)
  assert.match(out.stdout, /의존성 변경 {3}package\.json — baseline은 그 트리에 그 트리의 의존성을 설치해 잰다/)
  const [start] = linesOf(dir)
  assert.deepEqual([start.baseAhead, start.baseOverlapCount, start.baseOverlap, start.dependencyFiles], [2, 1, ['package.json'], ['package.json']])
})

test('base를 따라잡았으면 앞섬이 없다고 적고, 같은 파일을 건드리지 않았으면 겹친 목록을 남기지 않는다', t => {
  const repo = behindRepo(t)
  const caught = freshDir(t)
  assert.equal(preflightIn(repo, caught, ['--base', 'feature']).status, 0)
  const [even] = linesOf(caught)
  assert.deepEqual([even.baseAhead, 'baseOverlap' in even], [0, false])
  // main에서 package.json을 바꾸지 않은 갈래 — 앞섰지만 겹치지 않는다.
  repo.git('switch', '-q', '-c', 'side', 'main~2')
  writeFileSync(join(repo.dir, 'src', 'side.ts'), 'side\n')
  repo.git('add', '-A')
  repo.git('commit', '-qm', 'side')
  const apart = freshDir(t)
  const out = preflightIn(repo, apart, ['--base', 'main'])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /base 앞섬 {5}main이 merge-base 뒤로 2커밋 앞서 있다 — 이 브랜치가 바꾼 파일은 건드리지 않았다/)
  assert.doesNotMatch(out.stdout, /의존성 변경/)
  const [start] = linesOf(apart)
  assert.deepEqual([start.baseAhead, 'baseOverlap' in start, 'dependencyFiles' in start], [2, false, false])
})

test('run.start에 base 끝 SHA(baseHead)와 기존 구현 검색 예정(reuseSearch)을 남긴다', t => {
  const repo = behindRepo(t)
  const dir = freshDir(t)
  const out = preflightIn(repo, dir, ['--base', 'main'])
  assert.equal(out.status, 0, out.stderr)
  const [start] = linesOf(dir)
  assert.equal(start.baseHead, repo.git('rev-parse', 'main'))
  // base가 앞서 나간 저장소다 — 끝 SHA는 merge-base와 다르다
  assert.notEqual(start.baseHead, start.mergeBase)
  assert.equal(start.reuseSearch, 'planned')
  assert.equal(start.resultBinding, 'required')
  assert.match(out.stdout, /기존 구현 검색 +예정 — /)
  // full은 도구를 기본으로 돌린다 — 건너뛰면 이유를 남긴다(C-6). 시작에 남겨 기록 검사가 묻게 한다
  assert.equal(start.toolRun, 'required')
  // 모듈 프롬프트는 작업 대장이 만든다 — 시작에 남겨, 이 표시가 없는 예전 기록과 가른다
  assert.equal(start.modulePrompts, 'script')
  assert.match(out.stdout, /도구 실행 +lint·typecheck·test를 기본으로 돌린다 .*tool\.skipped/)
  // 리뷰 에이전트가 없으면 멈춘다(C-6) — 첫 명령의 출력에서 알린다
  assert.match(out.stdout, /리뷰 에이전트 +첫 디스패치 전에 .*react-code-review-plugin:rule-module-reviewer.*cancel --all --reason agent-unavailable/)
})

// 2026-11-10 리포트 셋의 `리뷰 시각`은 날짜만, UTC ISO 문자열 둘로 제각각이었다. 틀이 무엇을 옮길지 말하지 않았다.
test('시작 시각을 run.start의 시각으로, 이 기계의 현지 시간과 시차로 낸다 — 리포트의 리뷰 시각이 옮길 값이다', t => {
  const repo = behindRepo(t)
  const dir = freshDir(t)
  const out = preflightIn(repo, dir, ['--base', 'main'])
  assert.equal(out.status, 0, out.stderr)
  const match = out.stdout.match(/^시작 시각 +(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) ([+-])(\d\d):(\d\d)/m)
  assert.ok(match, out.stdout)
  const [, y, mo, d, h, mi, s, sign, oh, om] = match
  const offsetMin = (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om))
  const asUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offsetMin * 60_000
  const [start] = linesOf(dir)
  assert.equal(asUtc, Math.floor(Date.parse(start.at) / 1000) * 1000)
})

// 2026-11-10 OpenCode 실행은 "첫 모듈들이 도는 동안 계획을 쓴다"를 따랐지만, 그 호스트는 띄운 작업이 다 끝나야
// 돌아온다. 계획은 첫 웨이브 뒤에 쓰였고 그동안 05가 잡혀 두 번째 웨이브가 266초 늦었다.
test('기존 구현 검색 예정 줄은 호스트에 맞는 순서를 말한다 — 작업별 알림이 없으면 첫 디스패치 전에 계획을 쓴다', t => {
  const repo = behindRepo(t)
  const withHost = host => spawnSync(process.execPath, [
    SCRIPT, '--dir', freshDir(t), '--run', RUN, '--rules', RULES, '--workflow', 'full', '--repo', repo.dir, '--host', host, '--base', 'main',
  ], { encoding: 'utf8' })
  const barrier = withHost('opencode')
  assert.equal(barrier.status, 0, barrier.stderr)
  assert.match(barrier.stdout, /기존 구현 검색 +예정 — 이 호스트는 띄운 작업이 다 끝나야 돌아온다\. 첫 디스패치 전에/)
  const notified = withHost('claude-code')
  assert.equal(notified.status, 0, notified.stderr)
  assert.match(notified.stdout, /기존 구현 검색 +예정 — 05를 뺀 모듈을 먼저 띄우고, 그동안 검색 계획을 써/)
})

test('사용자가 다른 언어를 요청하면 --language로 run.start에 남긴다 — 기본(한국어)은 남기지 않는다', t => {
  const repo = behindRepo(t)
  const plain = freshDir(t)
  assert.equal(preflightIn(repo, plain, ['--base', 'main']).status, 0)
  assert.equal('language' in linesOf(plain)[0], false)
  const english = freshDir(t)
  const out = preflightIn(repo, english, ['--base', 'main', '--language', 'en'])
  assert.equal(out.status, 0, out.stderr)
  assert.equal(linesOf(english)[0].language, 'en')
  assert.equal(preflightIn(repo, freshDir(t), ['--base', 'main', '--language', 'english!']).status, 2)
})
