import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  changedSince, currentTarget, normalizeRemote, repoIdentity, rulesDigest, newRunId, runOutputs, startEntriesOf, worktreeFingerprint,
} from '../scripts/lib/run-identity.mjs'

// 실행이 **무엇을** 리뷰했는지를 기록에서 가려내는 계산을 고정한다(#88 PR 0).
//
// 같은 HEAD라도 작업 트리가 다르면 producer가 읽은 파일 내용이 다르다 — 위치 확인은
// 작업 트리를 읽는다. HEAD만 보고 같은 대상으로 치면, 바뀐 트리에 이전 판정을 붙이는
// 길이 열린다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const RULES = join(ROOT, 'review-rules')

const git = (dir, ...args) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
  '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args,
], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const freshRepo = t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-identity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q')
  git(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  writeFileSync(join(dir, 'b.txt'), 'b\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'base')
  return dir
}

test('깨끗한 작업 트리는 clean이고 변경 0개다', t => {
  const repo = freshRepo(t)
  const target = currentTarget(repo)
  assert.equal(target.worktree, 'clean')
  assert.equal(target.dirtyFiles, 0)
  assert.equal(target.head, git(repo, 'rev-parse', 'HEAD'))
})

test('같은 HEAD의 다른 작업 트리는 다른 검토 대상이다', t => {
  const repo = freshRepo(t)
  writeFileSync(join(repo, 'a.txt'), 'first edit\n')
  const first = currentTarget(repo)
  writeFileSync(join(repo, 'a.txt'), 'second edit\n')
  const second = currentTarget(repo)
  assert.equal(first.head, second.head)
  assert.match(first.worktree, /^sha256:[0-9a-f]{64}$/)
  assert.notEqual(first.worktree, second.worktree)
  assert.equal(first.dirtyFiles, 1)
})

test('같은 내용으로 돌아오면 같은 fingerprint다 — 시각이나 순서가 섞이지 않는다', t => {
  const repo = freshRepo(t)
  writeFileSync(join(repo, 'a.txt'), 'edit\n')
  const first = currentTarget(repo)
  writeFileSync(join(repo, 'a.txt'), 'other\n')
  writeFileSync(join(repo, 'a.txt'), 'edit\n')
  assert.equal(currentTarget(repo).worktree, first.worktree)
  // 되돌리면 clean으로 돌아온다
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  assert.equal(currentTarget(repo).worktree, 'clean')
})

test('index는 보지 않는다 — 스테이징했다가 작업 트리를 HEAD로 되돌리면 clean이다', t => {
  // 리뷰가 읽는 것은 작업 트리다. index에만 남은 변경은 아무도 읽지 않는다.
  const repo = freshRepo(t)
  writeFileSync(join(repo, 'a.txt'), 'staged\n')
  git(repo, 'add', 'a.txt')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  assert.equal(currentTarget(repo).worktree, 'clean')
})

test('추적하지 않는 파일과 지운 파일도 대상에 들어간다', t => {
  const repo = freshRepo(t)
  writeFileSync(join(repo, 'new.txt'), 'n\n')
  const untracked = currentTarget(repo)
  assert.equal(untracked.dirtyFiles, 1)
  assert.notEqual(untracked.worktree, 'clean')
  rmSync(join(repo, 'new.txt'))
  unlinkSync(join(repo, 'b.txt'))
  const deleted = currentTarget(repo)
  assert.equal(deleted.dirtyFiles, 1)
  assert.notEqual(deleted.worktree, untracked.worktree)
})

test('무시되는 파일은 대상이 아니다', t => {
  const repo = freshRepo(t)
  writeFileSync(join(repo, '.gitignore'), 'build/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-qm', 'ignore')
  mkdirSync(join(repo, 'build'))
  writeFileSync(join(repo, 'build', 'out.js'), 'x\n')
  assert.equal(currentTarget(repo).worktree, 'clean')
})

test('리포트 디렉터리는 빼고 센다 — 실행이 스스로 쓰는 기록이 대상을 바꾸지 않는다', t => {
  // 기본 저장 위치 `./review-reports/`는 리뷰 대상 저장소 안이다. 타임라인과 스냅숏이
  // 거기 쌓이므로, 빼지 않으면 실행 도중 fingerprint가 실행 자신 때문에 바뀐다.
  const repo = freshRepo(t)
  const reports = join(repo, 'review-reports')
  mkdirSync(join(reports, '.timing'), { recursive: true })
  writeFileSync(join(reports, '.timing', 'run.jsonl'), '{}\n')
  writeFileSync(join(reports, 'old-report.md'), '# old\n')
  assert.equal(currentTarget(repo, { exclude: [reports] }).worktree, 'clean')
  assert.notEqual(currentTarget(repo).worktree, 'clean')
})

test('리포트를 저장소 루트에 써도 실행이 쓴 .timing과 리포트 파일은 대상의 변경이 아니다', t => {
  // 2026-10-12 실행은 리포트를 대상 저장소 루트에 썼다. 루트는 통째로 뺄 수 없어 아무것도 빠지지 않았고,
  // 실행이 쓴 `.timing/` 파일 100개와 리포트 파일 때문에 "검토 도중 대상이 바뀌었다"가 났다.
  const repo = freshRepo(t)
  writeFileSync(join(repo, 'notes.md'), '# 리뷰 전부터 있던 미추적 파일\n')
  const run = 'code-review-full-feat-x-2026-10-12'
  const before = currentTarget(repo, { exclude: runOutputs(repo, run) })
  assert.equal(before.dirtyFiles, 1)
  mkdirSync(join(repo, '.timing'), { recursive: true })
  writeFileSync(join(repo, '.timing', `${run}.jsonl`), '{}\n')
  writeFileSync(join(repo, `${run}.md`), '# 리포트\n')
  assert.deepEqual(currentTarget(repo, { exclude: runOutputs(repo, run) }), before)
  // 루트를 통째로 빼지는 않는다 — 리뷰 대상 파일이 바뀌면 여전히 바뀐 것이다
  writeFileSync(join(repo, 'notes.md'), '# 리뷰 도중 바뀐 파일\n')
  assert.notEqual(currentTarget(repo, { exclude: runOutputs(repo, run) }).worktree, before.worktree)
  // 다른 실행의 리포트는 빼지 않는다 — 이 실행이 쓴 것만 뺀다
  writeFileSync(join(repo, 'notes.md'), '# 리뷰 전부터 있던 미추적 파일\n')
  writeFileSync(join(repo, 'code-review-full-other-2026-10-12.md'), '# 다른 리포트\n')
  assert.equal(currentTarget(repo, { exclude: runOutputs(repo, run) }).dirtyFiles, 2)
})

test('하위 디렉터리에서 불러도 같은 값이다', t => {
  const repo = freshRepo(t)
  mkdirSync(join(repo, 'sub'))
  writeFileSync(join(repo, 'sub', 'c.txt'), 'c\n')
  assert.equal(currentTarget(join(repo, 'sub')).worktree, currentTarget(repo).worktree)
})

test('실행 비트만 바뀌어도 다른 대상이다', { skip: process.platform === 'win32' && 'Windows는 실행 비트를 추적하지 않는다' }, t => {
  const repo = freshRepo(t)
  chmodSync(join(repo, 'a.txt'), 0o755)
  assert.notEqual(currentTarget(repo).worktree, 'clean')
})

test('원격 주소는 자격 증명과 .git을 떼고 호스트를 소문자로 맞춘다', () => {
  assert.equal(normalizeRemote('https://user:token@GitHub.com/Owner/Repo.git'), 'github.com/Owner/Repo')
  assert.equal(normalizeRemote('git@github.com:Owner/Repo.git'), 'github.com/Owner/Repo')
  assert.equal(normalizeRemote('ssh://git@github.com:22/Owner/Repo/'), 'github.com/Owner/Repo')
  assert.equal(normalizeRemote('  https://github.com/Owner/Repo  '), 'github.com/Owner/Repo')
  assert.equal(normalizeRemote(''), null)
})

test('저장소 식별은 원격과 root commit 둘이다 — 원격이 없어도 root는 있다', t => {
  const repo = freshRepo(t)
  const root = git(repo, 'rev-list', '--max-parents=0', 'HEAD')
  assert.deepEqual(repoIdentity(repo), { remote: null, root })
  git(repo, 'remote', 'add', 'origin', 'https://x:secret@example.com/o/r.git')
  assert.deepEqual(repoIdentity(repo), { remote: 'example.com/o/r', root })
})

test('규칙 digest는 내용이 같으면 같고, 한 글자만 달라도 다르다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-digest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'a.md'), 'line\n')
  writeFileSync(join(dir, 'catalog.json'), '{}\n')
  const first = rulesDigest(dir)
  assert.match(first, /^sha256:[0-9a-f]{64}$/)
  // 줄 끝만 다른 체크아웃(Windows autocrlf)은 같은 규칙이다
  writeFileSync(join(dir, 'a.md'), 'line\r\n')
  assert.equal(rulesDigest(dir), first)
  writeFileSync(join(dir, 'a.md'), 'line!\n')
  assert.notEqual(rulesDigest(dir), first)
  // 플러그인의 실제 규칙 디렉터리도 읽힌다
  assert.match(rulesDigest(RULES), /^sha256:[0-9a-f]{64}$/)
})

test('실행 ID는 실행마다 다르다', () => {
  const first = newRunId()
  assert.match(first, /^[0-9a-f-]{36}$/)
  assert.notEqual(newRunId(), first)
})

// ── PR #89 리뷰 ────────────────────────────────────────────────────────

test('새 파일은 stage했다가 되돌려도 같은 fingerprint다 — 읽을 내용이 같으면 같은 대상이다', t => {
  const repo = freshRepo(t)
  writeFileSync(join(repo, 'new.txt'), 'new\n')
  const untracked = currentTarget(repo)
  git(repo, 'add', 'new.txt')
  const staged = currentTarget(repo)
  git(repo, 'reset', '-q', 'new.txt')
  const unstaged = currentTarget(repo)
  assert.equal(staged.worktree, untracked.worktree)
  assert.equal(unstaged.worktree, untracked.worktree)
  assert.equal(untracked.dirtyFiles, 1)
})

test('서브모듈은 체크아웃된 commit으로 센다 — 상위에서 stage하지 않아도 B와 C는 다르다', t => {
  const sub = mkdtempSync(join(tmpdir(), 'run-identity-sub-'))
  t.after(() => rmSync(sub, { recursive: true, force: true }))
  git(sub, 'init', '-q')
  const commits = ['A', 'B', 'C'].map(name => {
    writeFileSync(join(sub, 'lib.txt'), `${name}\n`)
    git(sub, 'add', '-A')
    git(sub, 'commit', '-qm', name)
    return git(sub, 'rev-parse', 'HEAD')
  })
  const repo = freshRepo(t)
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.replace(/\\/g, '/'), 'vendor/lib')
  const inner = join(repo, 'vendor', 'lib')
  git(inner, 'checkout', '-q', commits[0])
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'submodule at A')
  assert.equal(currentTarget(repo).worktree, 'clean')

  git(inner, 'checkout', '-q', commits[1])
  const atB = currentTarget(repo)
  git(inner, 'checkout', '-q', commits[2])
  const atC = currentTarget(repo)
  assert.notEqual(atB.worktree, 'clean')
  assert.notEqual(atB.worktree, atC.worktree)

  git(inner, 'checkout', '-q', commits[1])
  assert.equal(currentTarget(repo).worktree, atB.worktree)
  // 상위 index에 gitlink를 stage해도 같은 체크아웃이면 같은 값이다
  git(repo, 'add', 'vendor/lib')
  assert.equal(currentTarget(repo).worktree, atB.worktree)

  // 서브모듈 안의 파일만 바뀐 것은 대상이 아니다(안쪽 작업 트리는 추적하지 않는다)
  git(repo, 'reset', '-q', 'vendor/lib')
  git(inner, 'checkout', '-q', commits[0])
  writeFileSync(join(inner, 'lib.txt'), 'dirty\n')
  assert.equal(currentTarget(repo).worktree, 'clean')
})

// 2026-12-22 storage-mesh-sort 실행: 스냅숏은 「검토 도중 대상이 바뀌었다」만 알았고, 무엇이 바뀌었는지는 리포트에 없었다.
test('시작한 커밋 뒤로 바뀐 파일은 커밋했든 안 했든 지금 작업 트리와 견줘 세고, 이 실행이 쓴 기록은 뺀다', t => {
  const repo = freshRepo(t)
  const start = git(repo, 'rev-parse', 'HEAD')
  const run = 'code-review-full-feat-x-2026-12-22'
  assert.deepEqual(changedSince(repo, start, { exclude: runOutputs(repo, run), startEntries: [] }), { files: [], newCommits: 0 })
  writeFileSync(join(repo, 'a.txt'), 'committed\n')
  git(repo, 'commit', '-qam', 'during review')
  writeFileSync(join(repo, 'b.txt'), 'not committed\n')
  writeFileSync(join(repo, 'c.txt'), 'new\n')
  mkdirSync(join(repo, '.timing'), { recursive: true })
  writeFileSync(join(repo, '.timing', `${run}.jsonl`), '{}\n')
  writeFileSync(join(repo, `${run}.md`), '# 리포트\n')
  assert.deepEqual(changedSince(repo, start, { exclude: runOutputs(repo, run), startEntries: [] }), { files: ['a.txt', 'b.txt', 'c.txt'], newCommits: 1 })
  // 시작한 커밋이 지금 커밋의 조상이 아니면(rebase · amend · reset) 커밋 수를 세지 않는다
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'other line')
  const amendedStart = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'commit', '-q', '--amend', '--allow-empty', '-m', 'other line, amended')
  assert.equal(changedSince(repo, amendedStart, { exclude: runOutputs(repo, run), startEntries: [] }).newCommits, null)
})

// PR #127 리뷰 2: 시작한 커밋과 지금 작업 트리를 견주던 때에는, 시작 때 커밋하지 않은 변경이 있던 파일을 도중에 되돌리면 바뀐
// 파일 0개로 「다시 리뷰할 파일은 없다」고 했다. 시작 때 파일별 상태(preflight가 남긴 entries)와 지금을 견준다.
test('바뀐 파일은 시작 때의 작업 트리(커밋하지 않은 변경 포함)와 지금을 견준다 — 시작 때 고쳐 둔 파일을 되돌린 것도 바뀐 것이다', t => {
  const repo = freshRepo(t)
  const run = 'code-review-full-feat-x-2026-12-23'
  const exclude = runOutputs(repo, run)
  writeFileSync(join(repo, 'a.txt'), 'dirty at start\n')
  writeFileSync(join(repo, 'new.txt'), 'untracked at start\n')
  const start = currentTarget(repo, { exclude, withEntries: true })
  assert.deepEqual(start.entries.map(([path]) => path), ['a.txt', 'new.txt'])
  // 지문은 entries만으로 다시 계산된다 — entries가 시작 때의 것인지 이것으로 확인한다
  assert.equal(start.worktree, currentTarget(repo, { exclude }).worktree)
  assert.equal(worktreeFingerprint(start.entries), start.worktree)
  const since = () => changedSince(repo, start.head, { exclude, startEntries: start.entries })
  // 시작 때부터 고쳐 둔 파일은 바뀐 것이 아니다
  assert.deepEqual(since(), { files: [], newCommits: 0 })
  // 시작 때 고쳐 둔 a.txt를 되돌렸다 — 시작한 커밋과는 같지만 시작 때와는 다르다
  git(repo, 'checkout', '--', 'a.txt')
  assert.deepEqual(since().files, ['a.txt'])
  rmSync(join(repo, 'new.txt'))
  assert.deepEqual(since().files, ['a.txt', 'new.txt'])
  // 시작 때의 내용으로 돌려놓으면 바뀐 것이 아니다. 그 내용을 커밋해도 내용은 같다 — 커밋 수만 는다
  writeFileSync(join(repo, 'a.txt'), 'dirty at start\n')
  writeFileSync(join(repo, 'new.txt'), 'untracked at start\n')
  assert.deepEqual(since().files, [])
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'during review')
  assert.deepEqual(since(), { files: [], newCommits: 1 })
  // 시작 때 상태를 모르면 바뀐 파일을 재지 않는다 — 시작한 커밋과 견줘 「다시 리뷰할 파일은 없다」고 하지 않는다
  assert.equal(changedSince(repo, start.head, { exclude, startEntries: null }).files, null)
})

test('시작 때 파일별 상태는 이 실행 · 시작 기록과 맞고 지문이 맞을 때만 쓴다', () => {
  const entries = [['a.txt', '100644', 'f'.repeat(40)]]
  const start = { runId: 'r1', head: 'a'.repeat(40), worktree: worktreeFingerprint(entries) }
  const record = { schemaVersion: 1, runId: 'r1', head: start.head, worktree: start.worktree, entries }
  assert.deepEqual(startEntriesOf(record, start), entries)
  // 시작 때 깨끗했으면 기록 파일 없이도 안다
  assert.deepEqual(startEntriesOf(null, { ...start, worktree: 'clean' }), [])
  assert.equal(startEntriesOf(null, start), null)
  assert.equal(startEntriesOf({ ...record, runId: 'r2' }, start), null)
  assert.equal(startEntriesOf({ ...record, head: 'b'.repeat(40) }, start), null)
  assert.equal(startEntriesOf({ ...record, entries: [['a.txt', '100644', 'e'.repeat(40)]] }, start), null)
  assert.equal(startEntriesOf({ ...record, entries: 'x' }, start), null)
})
