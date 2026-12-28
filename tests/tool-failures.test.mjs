import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { classifyFailures, failureCounts, failureLocations, outputSummary } from '../scripts/lib/tool-failures.mjs'

// 도구가 실패한 자리를 출력에서 읽는다(C-6). 2026-10-13 실행의 lint 실패는 전부 .gitignore에 든 `tmp/` 아래였고,
// 테스트 실패 3건은 이 변경이 건드리지 않은 파일이었다(둘은 시간 초과) — 로그에 있던 사실인데 리포트에는 "baseline
// 미측정"만 있었다. 아래 출력은 그 실행의 로그 모양을 줄인 것이다.

const ESLINT = [
  '> eslint --cache --max-warnings 0 .',
  '',
  'C:\\Users\\me\\repo\\tmp\\preview\\generate.cjs',
  '   1:1   error    \'require\' is not defined  no-undef',
  '  46:14  warning  Replace `error·=>·{` with `(error)·=>·{`  prettier/prettier',
  '',
  '/home/me/repo/src/a.ts',
  '  3:7  error  \'x\' is assigned a value but never used  no-unused-vars',
  '',
  '✖ 3 problems (2 errors, 1 warning)',
].join('\n')

const VITEST = [
  ' RUN  v5.0.0 C:/repo',
  '\u001b[31m FAIL \u001b[39m |default| src/widgets/a/__tests__/Panel.test.tsx > Panel > 워드 길이 칸이 생긴다',
  'Error: Test timed out in 5000ms.',
  ' FAIL  |default| src/widgets/b/__tests__/Selection.test.tsx > 세션 선택 > 열기',
  'TestingLibraryElementError: Unable to find role="button"',
  ' Test Files  2 failed | 10 passed (12)',
].join('\n')

test('ESLint stylish의 파일 머리와 문제 줄을 센다 — 경고도 센다(--max-warnings 0이면 실패다)', () => {
  const files = failureLocations(ESLINT)
  assert.deepEqual([...files.keys()], ['C:\\Users\\me\\repo\\tmp\\preview\\generate.cjs', '/home/me/repo/src/a.ts'])
  assert.deepEqual(files.get('C:\\Users\\me\\repo\\tmp\\preview\\generate.cjs'), { errors: 1, warnings: 1, failed: 0, timeouts: 0 })
  assert.equal(files.get('/home/me/repo/src/a.ts').errors, 1)
})

test('tsc의 두 모양과 vitest·jest의 FAIL 줄, 색 코드 섞인 줄, 시간 초과를 읽는다', () => {
  const tsc = failureLocations([
    'src/a.ts(12,5): error TS2322: Type \'string\' is not assignable to type \'number\'.',
    'src/b.tsx:3:1 - error TS2304: Cannot find name \'x\'.',
    'Found 2 errors in 2 files.',
  ].join('\n'))
  assert.deepEqual([...tsc.keys()], ['src/a.ts', 'src/b.tsx'])
  const vitest = failureLocations(VITEST)
  assert.deepEqual([...vitest.keys()], ['src/widgets/a/__tests__/Panel.test.tsx', 'src/widgets/b/__tests__/Selection.test.tsx'])
  assert.deepEqual([vitest.get('src/widgets/a/__tests__/Panel.test.tsx').timeouts, vitest.get('src/widgets/b/__tests__/Selection.test.tsx').timeouts], [1, 0])
  const jest = failureLocations(' FAIL  src/c.test.js\n  ● c › slow\n    thrown: "Exceeded timeout of 5000 ms for a test."')
  assert.deepEqual([...jest.entries()], [['src/c.test.js', { errors: 0, warnings: 0, failed: 1, timeouts: 1 }]])
  assert.equal(failureLocations('Error: Cannot find module\n    at node:internal').size, 0)
})

// 2026-12-24 실행: vitest가 시간 상한에 멈추면 끝에 모아 내는 `FAIL` 줄이 없다. 파일마다 끝날 때 찍는 줄에 실패 수가 있었는데
// 읽지 못해 리포트가 「실패한 파일을 가려내지 못했다」고 적었다.
test('도중에 멈춘 vitest는 파일마다 찍는 줄에서 실패를 읽고, FAIL 줄이 있으면 두 번 세지 않는다', () => {
  const progress = [
    ' \u001b[31m❯\u001b[39m |explicit-handlers| src/a/__tests__/A.test.tsx (15 tests | 1 failed) 32806ms',
    '   ❯ A — 값 종류 (15)',
    '     × 칸 순서를 바꾼다 5072ms',
    ' ❯ src/b.test.ts (12 tests | 2 failed | 1 skipped) 403ms',
    ' ✓ src/c.test.ts (3 tests) 12ms',
    ' ✓ src/s.test.ts (3 tests | 1 skipped) 12ms',
    // 준비 코드(`beforeAll`)나 import에서 실패한 파일은 실패 수 없이 `❯`만 찍힌다(Vitest 5.0.0 출력)
    ' ❯ src/d.test.ts (2 tests | 2 skipped) 4ms',
    ' ❯ src/e.test.ts (0 test)',
    ' ❯ src/f.test.ts:12:3',
  ].join('\n')
  assert.deepEqual([...failureLocations(progress).entries()].map(([path, one]) => [path, one.failed]), [['src/a/__tests__/A.test.tsx', 1], ['src/b.test.ts', 2], ['src/d.test.ts', 1], ['src/e.test.ts', 1]])
  const finished = failureLocations(`${progress}\n FAIL  src/b.test.ts > b > 하나\n FAIL  src/b.test.ts > b > 둘\n FAIL  src/e.test.ts [ src/e.test.ts ]`)
  assert.equal(finished.get('src/b.test.ts').failed, 2)
  assert.equal(finished.get('src/e.test.ts').failed, 1)
})

test('저장소 기준으로 이 변경의 파일·바꾸지 않은 파일·추적하지 않는 파일로 가른다', t => {
  const repo = mkdtempSync(join(tmpdir(), 'tool-failures-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' })
  git('init', '-q')
  mkdirSync(join(repo, 'src'))
  mkdirSync(join(repo, 'tmp'))
  writeFileSync(join(repo, '.gitignore'), 'tmp/\n')
  writeFileSync(join(repo, 'src', 'a.ts'), 'a\n')
  writeFileSync(join(repo, 'src', 'b.test.ts'), 'b\n')
  writeFileSync(join(repo, 'tmp', 'x.cjs'), 'x\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const text = [
    join(repo, 'tmp', 'x.cjs'),
    '  1:1  error  bad  no-undef',
    '',
    join(repo, 'src', 'a.ts'),
    '  1:1  error  bad  no-undef',
    '',
    ' FAIL  src/b.test.ts > b',
    'Error: Test timed out in 5000ms.',
  ].join('\n')
  const classified = classifyFailures(failureLocations(text), { repo, changed: ['src/a.ts'] })
  assert.deepEqual(classified, {
    parsed: true, files: 3, inChange: ['src/a.ts'], outsideChange: ['src/b.test.ts'], untracked: ['tmp/x.cjs'],
    timeouts: 1, timedOutFiles: ['src/b.test.ts'],
  })
  assert.deepEqual(failureCounts(classified), { inChange: 1, outsideChange: 1, untracked: 1 })
  // 변경 목록을 모르면 추적 여부만 가른다 — 바꾸지 않은 파일이라고 말하지 않는다
  const unknown = classifyFailures(failureLocations(text), { repo, changed: null })
  assert.deepEqual([unknown.tracked, unknown.untracked, 'outsideChange' in unknown], [['src/a.ts', 'src/b.test.ts'], ['tmp/x.cjs'], false])
  // 아는 모양이 하나도 없으면 읽지 못했다고만 한다
  assert.deepEqual(classifyFailures(failureLocations('segfault'), { repo, changed: [] }), { parsed: false })
  assert.equal(failureCounts({ parsed: false }), null)
})

// 2026-11-25 실행은 `npm --prefix apps/frontend test`를 저장소 루트에서 돌렸다. vitest는 경로를 앱 폴더 기준
// (`src/…`)으로 찍는데, 그 경로를 저장소 루트 기준으로 풀어 세 파일이 모두 `untracked`가 됐다. 모두 추적되는 테스트
// 파일이었다. SKILL은 `untracked`만의 실패를 "이 변경·저장소와 무관"으로 적고 차단 사유에서 빼라고 하므로, 이
// 변경이 깨뜨린 테스트도 그렇게 빠질 수 있었다.
test('출력 경로가 저장소 루트가 아니라 패키지 루트 기준이면 그 폴더에서 찾고, 하나로 정해지지 않으면 untracked로 세지 않는다', t => {
  const repo = mkdtempSync(join(tmpdir(), 'tool-failures-mono-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' })
  git('init', '-q')
  mkdirSync(join(repo, 'apps', 'web', 'src'), { recursive: true })
  mkdirSync(join(repo, 'apps', 'admin', 'src'), { recursive: true })
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'apps', 'web', 'src', 'a.test.ts'), 'a\n')
  writeFileSync(join(repo, 'apps', 'web', 'src', 'b.test.ts'), 'b\n')
  // 두 패키지 루트에 같은 경로가 있다 — 어느 쪽인지 출력만으로는 모른다
  writeFileSync(join(repo, 'apps', 'web', 'src', 'same.test.ts'), 's\n')
  writeFileSync(join(repo, 'apps', 'admin', 'src', 'same.test.ts'), 's\n')
  // 저장소 루트 기준으로 바로 풀리는 파일은 지금처럼 그 자리다
  writeFileSync(join(repo, 'src', 'root.test.ts'), 'r\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const text = [
    ' FAIL  src/a.test.ts > a',
    'Error: Test timed out in 5000ms.',
    ' FAIL  src/b.test.ts > b',
    ' FAIL  src/same.test.ts > s',
    ' FAIL  src/gone.test.ts > g',
    ' FAIL  src/root.test.ts > r',
  ].join('\n')
  const classified = classifyFailures(failureLocations(text), {
    repo, changed: ['apps/web/src/a.test.ts'], packageRoots: ['apps/web', 'apps/admin', '.'],
  })
  assert.deepEqual(classified, {
    parsed: true, files: 5,
    // 패키지 루트 한 곳에만 있으면 그 자리다
    inChange: ['apps/web/src/a.test.ts'],
    outsideChange: ['apps/web/src/b.test.ts', 'src/root.test.ts'],
    untracked: [],
    // 두 곳에 있거나(same) 어디에도 없으면(gone) 자리를 정하지 못한 것이다 — 추적하지 않는 파일이 아니다
    unlocated: ['src/gone.test.ts', 'src/same.test.ts'],
    timeouts: 1, timedOutFiles: ['apps/web/src/a.test.ts'],
  })
  assert.deepEqual(failureCounts(classified), { inChange: 1, outsideChange: 2, untracked: 0, unlocated: 2 })
  // 패키지 루트를 모르면 저장소 루트에서만 찾는다 — 없는 파일을 untracked로 세지 않는다
  const rootOnly = classifyFailures(failureLocations(text), { repo, changed: ['apps/web/src/a.test.ts'] })
  assert.deepEqual([rootOnly.untracked, rootOnly.unlocated], [[], ['src/a.test.ts', 'src/b.test.ts', 'src/gone.test.ts', 'src/same.test.ts']])
})

// 2026-12-21 sidiz 실행의 test 로그를 줄인 것 — 테스트는 모두 통과했고, 종료 코드 1은 처리되지 않은 오류 8개
// 때문이었다. `FAIL` 줄이 없어 실패 자리를 하나도 못 읽었고(`parsed: false`), 리포트는 "실패 목록 파싱 실패"라고 적었다.
const VITEST_UNHANDLED = [
  ' RUN  v5.0.0 C:/repo/apps/frontend',
  '',
  ' Test Files  1944 passed (1944)',
  '      Tests  15625 passed | 3 skipped (15628)',
  '     Errors  8 errors',
  '',
  '--- stderr ---',
  '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
  'Vitest caught 8 unhandled errors during the test run.',
  ...Array.from({ length: 3 }, () => 'This error originated in "src/pages/motion/ui/__tests__/CorrectionSettings.test.tsx" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.'),
  ...Array.from({ length: 5 }, () => 'This error originated in "src/app/__tests__/header-update.test.tsx" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.'),
].join('\n')

test('처리되지 않은 오류가 난 테스트 파일을 실패와 따로 센다 — 테스트 실패 0건과 "읽지 못함"을 가른다', () => {
  const files = failureLocations(VITEST_UNHANDLED)
  assert.deepEqual([...files.keys()], ['src/pages/motion/ui/__tests__/CorrectionSettings.test.tsx', 'src/app/__tests__/header-update.test.tsx'])
  assert.deepEqual(files.get('src/app/__tests__/header-update.test.tsx'), { errors: 0, warnings: 0, failed: 0, timeouts: 0, unhandled: 5 })
})

test('처리되지 않은 오류만 있는 실행도 자리를 가른다 — 무리와 오류 수를 낸다', t => {
  const repo = mkdtempSync(join(tmpdir(), 'tool-failures-unhandled-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: repo })
  for (const path of ['apps/frontend/src/pages/motion/ui/__tests__/CorrectionSettings.test.tsx', 'apps/frontend/src/app/__tests__/header-update.test.tsx', 'apps/frontend/src/pages/motion/Changed.tsx']) {
    mkdirSync(join(repo, path, '..'), { recursive: true })
    writeFileSync(join(repo, path), 'x\n')
  }
  execFileSync('git', ['add', '.'], { cwd: repo })
  const result = classifyFailures(failureLocations(VITEST_UNHANDLED), { repo, changed: ['apps/frontend/src/pages/motion/Changed.tsx'], packageRoots: ['apps/frontend'] })
  assert.equal(result.parsed, true)
  assert.deepEqual(result.outsideChange, ['apps/frontend/src/app/__tests__/header-update.test.tsx', 'apps/frontend/src/pages/motion/ui/__tests__/CorrectionSettings.test.tsx'])
  assert.equal(result.unhandled, 8)
  assert.deepEqual(result.unhandledFiles, [
    { path: 'apps/frontend/src/app/__tests__/header-update.test.tsx', errors: 5 },
    { path: 'apps/frontend/src/pages/motion/ui/__tests__/CorrectionSettings.test.tsx', errors: 3 },
  ])
})

test('맺음 줄을 읽는다 — vitest·jest·ESLint·tsc, 모르는 출력은 null', () => {
  assert.deepEqual(outputSummary(VITEST_UNHANDLED), {
    kind: 'vitest', files: { passed: 1944, total: 1944 }, tests: { passed: 15625, skipped: 3, total: 15628 }, errors: 8,
  })
  assert.deepEqual(outputSummary(' Test Files  2 failed | 10 passed (12)\n      Tests  3 failed | 40 passed (43)'), {
    kind: 'vitest', files: { failed: 2, passed: 10, total: 12 }, tests: { failed: 3, passed: 40, total: 43 },
  })
  assert.deepEqual(outputSummary('Test Suites: 1 failed, 5 passed, 6 total\nTests:       2 failed, 30 passed, 32 total'), {
    kind: 'jest', files: { failed: 1, passed: 5, total: 6 }, tests: { failed: 2, passed: 30, total: 32 },
  })
  assert.deepEqual(outputSummary(ESLINT), { kind: 'eslint', problems: 3, errors: 2, warnings: 1 })
  assert.deepEqual(outputSummary('src/a.ts(1,1): error TS2322: x\nFound 1 error in src/a.ts:1'), { kind: 'tsc', errors: 1 })
  assert.equal(outputSummary('> tsc --noEmit\n'), null)
})
