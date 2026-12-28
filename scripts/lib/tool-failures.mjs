import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

// 도구가 실패한 **자리**를 출력에서 읽고, 그 자리가 이 변경의 파일인지·저장소가 추적하는 파일인지 가른다(C-6).
//
// 왜 있는가: 2026-10-13 실행은 lint 실패(오류 12·경고 25)와 테스트 실패 3건을 "baseline 미측정이라 단정하지
// 않는다"로만 남겼다. lint 실패는 전부 .gitignore에 든 `tmp/` 아래 파일이었고, 테스트 3건은 이 변경이 건드리지
// 않은 파일이었다(둘은 시간 초과). 로그에 다 있던 사실인데 리포트에 없었다. baseline을 잰 실행은 지금까지 한
// 번도 없다 — 비싼 측정을 하기 전에 싼 사실부터 낸다.
//
// 이 모듈은 **사실만** 낸다. 변경 밖 파일의 실패도 이 변경이 만들 수 있다(바꾼 함수를 가져다 쓰는 다른 파일의
// 테스트). 추적되지 않는 파일만 저장소의 상태가 아니라고 말할 수 있다. 판정은 SKILL과 계약이 정한다.

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g
const SOURCE = String.raw`[^\s()]+?\.(?:[cm]?[jt]sx?|vue|svelte)`
const ESLINT_HEADER = new RegExp(String.raw`^(${SOURCE})\s*$`)
const ESLINT_PROBLEM = /^\s+\d+:\d+\s+(error|warning)\s/
const TSC_PAREN = new RegExp(String.raw`^(${SOURCE})\(\d+,\d+\): error TS\d+`)
const TSC_PRETTY = new RegExp(String.raw`^(${SOURCE}):\d+:\d+ - error TS\d+`)
const TEST_FAIL = new RegExp(String.raw`^\s*FAIL\s+(?:\|[^|]+\|\s+)?(${SOURCE})(?=\s|$)`)
// vitest가 테스트 파일 하나를 끝낼 때마다 찍는 줄(`❯ |프로젝트| 경로 (15 tests | 1 failed) 32806ms`). `FAIL` 줄은 실행이 끝난 뒤에
// 모아 찍으므로, 시간 상한에 멈춘 실행에는 이 줄만 남는다(2026-12-24 실행). 끝난 파일에 `❯`가 붙는 것은 실패했을 때뿐이다 — 준비
// 코드나 import에서 실패하면 `failed` 수 없이 `(2 tests | 2 skipped)`·`(0 test)`로 찍히므로 수가 없어도 실패로 읽는다.
const TEST_FILE_FAILED = new RegExp(String.raw`^\s*❯\s+(?:\|[^|]+\|\s+)?(${SOURCE})\s+\(\d+ tests?\b(?:[^()]*?\b(\d+) failed\b)?[^()]*\)`)
const TEST_TIMEOUT = /Test timed out in \d+\s*ms|Exceeded timeout of \d+\s*ms/
// vitest가 테스트 밖에서 난 오류(처리되지 않은 예외·거부)를 모아 낼 때 그 오류가 난 테스트 파일을 적는 줄.
// 2026-12-21 실행은 테스트 15,625개가 모두 통과했는데 이 오류 8개로 종료 코드가 1이었다 — `FAIL` 줄이 없어
// 실패 자리를 하나도 못 읽었고, 리포트에는 "실패 목록 파싱 실패"만 남았다.
const UNHANDLED_ORIGIN = new RegExp(String.raw`This error originated in "(${SOURCE})" test file`)

/**
 * 출력 텍스트에서 실패 자리를 읽는다. 아는 모양은 ESLint stylish, tsc(`file(l,c): error TS…`와 `--pretty`),
 * vitest·jest의 `FAIL` 줄과 시간 초과, vitest가 파일마다 찍는 실패 줄이다. 돌려주는 값은 `Map<출력에 적힌 경로, { errors, warnings, failed, timeouts }>`.
 */
export function failureLocations(text) {
  const files = new Map()
  const entry = path => {
    if (!files.has(path)) files.set(path, { errors: 0, warnings: 0, failed: 0, timeouts: 0 })
    return files.get(path)
  }
  let eslintFile = null
  let testFile = null
  const failedSoFar = new Map()
  for (const raw of String(text).replace(ANSI, '').split(/\r?\n/)) {
    const header = raw.match(ESLINT_HEADER)
    if (header) {
      eslintFile = header[1]
      continue
    }
    const problem = raw.match(ESLINT_PROBLEM)
    if (problem && eslintFile) {
      entry(eslintFile)[problem[1] === 'error' ? 'errors' : 'warnings'] += 1
      continue
    }
    if (raw.trim() === '') eslintFile = null
    const tsc = raw.match(TSC_PAREN) ?? raw.match(TSC_PRETTY)
    if (tsc) {
      entry(tsc[1]).errors += 1
      continue
    }
    const failed = raw.match(TEST_FAIL)
    if (failed) {
      testFile = failed[1]
      entry(testFile).failed += 1
      continue
    }
    const progress = raw.match(TEST_FILE_FAILED)
    if (progress) {
      failedSoFar.set(progress[1], Number(progress[2] ?? 1))
      continue
    }
    const origin = raw.match(UNHANDLED_ORIGIN)
    if (origin) {
      // 처리되지 않은 오류는 그 파일의 테스트가 실패했다는 뜻이 아니다 — 따로 센다. 다른 칸과 달리 있을 때만 붙인다
      const one = entry(origin[1])
      one.unhandled = (one.unhandled ?? 0) + 1
      continue
    }
    if (testFile && TEST_TIMEOUT.test(raw)) entry(testFile).timeouts += 1
  }
  // 끝까지 돈 실행은 같은 실패를 `FAIL` 줄로 다시 찍는다 — 그 파일은 이미 셌다
  for (const [path, failed] of failedSoFar) if (!files.get(path)?.failed) entry(path).failed = failed
  return files
}

const count = text => Number.parseInt(String(text).replace(/,/g, ''), 10)
/** `2 failed | 10 passed | 1 skipped (13)`·`2 failed, 30 passed, 32 total` 같은 줄을 { failed, passed, skipped, total }로 */
const tally = text => {
  const out = {}
  for (const [, n, word] of String(text).matchAll(/([\d,]+)\s+(passed|failed|skipped|todo|total)/g)) out[word] = count(n)
  const total = String(text).match(/\(([\d,]+)\)\s*$/)
  if (total && out.total === undefined) out.total = count(total[1])
  return out
}

/**
 * 도구 출력의 맺음 줄을 읽는다 — 리포트가 "통과"·"실패"만 적지 않고 몇 개를 돌려 몇 개가 어땠는지 적게 한다.
 * 아는 모양은 vitest(`Test Files`·`Tests`·`Errors`), jest(`Test Suites:`·`Tests:`), ESLint(`✖ N problems`),
 * tsc(`Found N errors`)다. 모르는 출력이면 `null` — 수를 짓지 않는다.
 */
export function outputSummary(text) {
  const lines = String(text).replace(ANSI, '').split(/\r?\n/)
  const find = pattern => lines.map(line => line.match(pattern)).filter(Boolean).at(-1)
  const vitestFiles = find(/^\s*Test Files\s+(.+)$/)
  const vitestTests = find(/^\s*Tests\s+(\d.+)$/)
  if (vitestFiles || vitestTests) {
    const errors = find(/^\s*Errors\s+([\d,]+)\s+errors?/)
    return {
      kind: 'vitest',
      ...(vitestFiles ? { files: tally(vitestFiles[1]) } : {}),
      ...(vitestTests ? { tests: tally(vitestTests[1]) } : {}),
      ...(errors ? { errors: count(errors[1]) } : {}),
    }
  }
  const jestSuites = find(/^\s*Test Suites:\s+(.+)$/)
  const jestTests = find(/^\s*Tests:\s+(.+)$/)
  if (jestSuites || jestTests) {
    return { kind: 'jest', ...(jestSuites ? { files: tally(jestSuites[1]) } : {}), ...(jestTests ? { tests: tally(jestTests[1]) } : {}) }
  }
  const eslint = find(/✖\s+([\d,]+)\s+problems?\s+\(([\d,]+)\s+errors?,\s+([\d,]+)\s+warnings?\)/)
  if (eslint) return { kind: 'eslint', problems: count(eslint[1]), errors: count(eslint[2]), warnings: count(eslint[3]) }
  const tsc = find(/^Found ([\d,]+) errors?\b/)
  if (tsc) return { kind: 'tsc', errors: count(tsc[1]) }
  return null
}

const posix = path => path.replace(/\\/g, '/')

/**
 * 출력에 적힌 경로가 가리키는 파일을 찾는다. 찾은 절대 경로, 또는 하나로 정하지 못했으면 `null`을 돌려준다.
 *
 * 도구는 제 폴더 기준으로 경로를 찍는다. `npm --prefix apps/web test`를 저장소 루트에서 부르면 vitest는 `apps/web`
 * 기준(`src/…`)으로 찍는다 — 부른 폴더만 보고 풀면 없는 자리를 가리킨다. 그래서 상대 경로는 도구를 부른 폴더와
 * 패키지 루트(preflight의 `packageRoots`)마다 풀어 보고, **실제로 있는 파일이 하나일 때만** 그 자리로 정한다.
 * 둘 이상에 있으면 출력만으로는 어느 쪽인지 모르고, 어디에도 없으면 자리를 모르는 것이다.
 */
function locate(shown, { repo, root, packageRoots }) {
  if (isAbsolute(shown)) return existsSync(shown) ? shown : null
  const sameFile = process.platform === 'win32' ? path => path.toLowerCase() : path => path
  const candidates = new Map()
  for (const base of [repo, ...packageRoots.map(packageRoot => resolve(root, packageRoot))]) {
    const absolute = resolve(base, shown)
    if (existsSync(absolute)) candidates.set(sameFile(absolute), absolute)
  }
  return candidates.size === 1 ? [...candidates.values()][0] : null
}

/**
 * 실패 자리를 저장소 기준 경로로 바꾸고 가른다.
 *
 * - `inChange`: 이 변경이 바꾼 파일(`changed` — 리뷰 대상과, 테스트·mock처럼 대상에서 뺀 파일 모두)
 * - `outsideChange`: 저장소가 추적하지만 이 변경이 바꾸지 않은 파일
 * - `untracked`: 저장소가 추적하지 않는 파일(.gitignore에 든 것, 커밋하지 않은 새 파일, 저장소 밖)
 * - `unlocated`(있을 때만): 출력의 경로를 파일 하나로 정하지 못했다 — 도구를 부른 폴더·패키지 루트 어디에도 없거나
 *   둘 이상에 있다. 추적하지 않는 파일이 아니다. 출력의 경로를 그대로 둔다
 *
 * `changed`가 `null`이면 변경 목록을 모르는 것이고, 추적하는 파일은 모두 `outsideChange`가 아니라 `tracked`로 낸다.
 * `packageRoots`는 저장소 루트 기준 폴더 목록이다(preflight `scope.json`의 `packageRoots[].root`).
 */
export function classifyFailures(files, { repo, changed, packageRoots = [], limit = 20 }) {
  // 아는 모양의 자리가 하나도 없다 — 출력을 직접 읽어야 한다
  if (!files.size) return { parsed: false }
  let root
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return { parsed: true, error: '저장소 루트를 읽지 못했다' }
  }
  const located = []
  const unlocated = []
  for (const [shown, counts] of files) {
    const absolute = locate(shown, { repo, root, packageRoots })
    if (absolute === null) {
      unlocated.push({ path: posix(shown), counts })
      continue
    }
    const rel = posix(relative(root, absolute))
    located.push({ path: rel.startsWith('../') || isAbsolute(rel) ? posix(absolute) : rel, inside: !rel.startsWith('../') && !isAbsolute(rel), counts })
  }
  const inside = located.filter(one => one.inside).map(one => one.path)
  let tracked = new Set()
  if (inside.length) {
    try {
      const out = execFileSync('git', ['ls-files', '-z', '--', ...inside], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      tracked = new Set(out.split('\0').filter(Boolean))
    } catch {
      return { parsed: true, error: '추적 여부를 읽지 못했다(git ls-files)' }
    }
  }
  const sameFile = process.platform === 'win32' ? path => path.toLowerCase() : path => path
  const changedSet = changed ? new Set([...changed].map(path => sameFile(posix(path)))) : null
  const groups = changedSet ? { inChange: [], outsideChange: [], untracked: [] } : { tracked: [], untracked: [] }
  let timeouts = 0
  let unhandled = 0
  for (const one of located) {
    timeouts += one.counts.timeouts
    unhandled += one.counts.unhandled ?? 0
    const isTracked = one.inside && tracked.has(one.path)
    if (!isTracked) groups.untracked.push(one.path)
    else if (!changedSet) groups.tracked.push(one.path)
    else if (changedSet.has(sameFile(one.path))) groups.inChange.push(one.path)
    else groups.outsideChange.push(one.path)
  }
  if (unlocated.length) groups.unlocated = unlocated.map(one => one.path)
  for (const one of unlocated) {
    timeouts += one.counts.timeouts
    unhandled += one.counts.unhandled ?? 0
  }
  const all = [...located, ...unlocated]
  const result = { parsed: all.length > 0, files: all.length }
  for (const [name, paths] of Object.entries(groups)) {
    result[name] = paths.sort().slice(0, limit)
    if (paths.length > limit) result[`${name}Count`] = paths.length
  }
  if (timeouts) result.timeouts = timeouts
  result.timedOutFiles = all.filter(one => one.counts.timeouts > 0).map(one => one.path).sort().slice(0, limit)
  if (!result.timedOutFiles.length) delete result.timedOutFiles
  // 처리되지 않은 오류가 난 테스트 파일 — 테스트 실패(`FAIL`)와 따로 둔다. 리포트가 "테스트 실패"로 쓰지 않게 한다
  if (unhandled) {
    result.unhandled = unhandled
    result.unhandledFiles = all.filter(one => (one.counts.unhandled ?? 0) > 0)
      .map(one => ({ path: one.path, errors: one.counts.unhandled })).sort((a, b) => (a.path < b.path ? -1 : 1)).slice(0, limit)
  }
  return result
}

/** 기록(`tool.done`)에 남길 요약 — 무리의 크기만. 경로 목록은 로그와 도구 출력에 있다. */
export function failureCounts(classified) {
  if (!classified?.parsed || classified.error) return null
  const size = name => classified[`${name}Count`] ?? classified[name]?.length ?? 0
  return Object.fromEntries(['inChange', 'outsideChange', 'tracked', 'untracked', 'unlocated'].filter(name => name in classified).map(name => [name, size(name)]))
}
