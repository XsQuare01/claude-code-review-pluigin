import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import { normalizeForCompare } from '../prepare-verification.mjs'
import { isExcludedPath } from './review-scope.mjs'

// 기존 구현 검색(C-6C)의 계산. 무엇을 찾을지(검색 계획)는 모델이 쓰고, 계획 검사·검색·원문 수집은 여기서 한다.
//
// 왜 스크립트인가: producer도 Grep을 쓸 수 있지만, 그러면 무엇을 어디서 찾았고 무엇을 못 찾았는지가 남지 않는다.
// "찾아봤는데 없었다"와 "찾아보지 않았다"가 리포트에서 같아진다. 그리고 문장으로만 시킨 절차는 지켜지지 않을 때가
// 있었다 — 스크립트가 강제한 수정만 재발하지 않았다(2026-10-14 대조). 검색은 고정된 commit에서 하고(`git grep
// <SHA>`), 원문도 그 commit에서 읽는다(`git show <SHA>:<path>`). 작업 트리와 섞지 않고 checkout·merge를 하지 않는다.
//
// 검색 결과는 후보일 뿐이다. 이름·문자열이 비슷하다는 것으로 같은 동작이라고 하지 않는다 — 그 판단은 05-7이 한다.

export const REUSE_SCHEMA_VERSION = 1

/**
 * 검색 상한. 큰 결과를 조용히 자르지 않도록 닿은 상한과 생략한 수를 결과에 남긴다. 값은 잠정치다 — 작은·큰 저장소
 * fixture에서 비용을 잰 뒤 고정한다(계획 C-6C).
 */
export const REUSE_LIMITS = Object.freeze({
  candidatesPerTarget: 5,
  candidatesTotal: 40,
  // git grep 한 번(검색어 하나 · 검색 범위 하나 · commit 하나)에서 받는 hit 수. 이름과 달리 검색어 전체의 합이 아니다 —
  // 결과 파일의 키라 이름은 그대로 둔다
  hitsPerQuery: 200,
  linesBefore: 3,
  linesAfter: 20,
  quoteLines: 40,
  quoteBytes: 4096,
  timeLimitSec: 300,
})

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
// 저장소 안의 `/` 상대 경로. Windows 역슬래시는 git pathspec에서 아무것도 찾지 못하고, `:`로 시작하면 pathspec 마법이다
const isRepoRelative = path => !/[\\]/.test(path) && !path.startsWith('/') && !path.startsWith(':') && !/^[A-Za-z]:/.test(path) && !path.split('/').includes('..')
export const sha256 = text => createHash('sha256').update(text).digest('hex')

/**
 * 검색 계획을 검사한다. 문제가 하나라도 있으면 검색을 시작하지 않는다.
 *
 * `scope.files`의 모든 파일에 `search` 또는 사유가 있는 `exclude` 결정이 정확히 하나 있어야 한다 — 빠진 파일이
 * 있으면 "검색했는데 없었다"와 "그 파일은 보지 않았다"가 갈리지 않는다. 테스트·mock 같은 제외 파일은 preflight가
 * 이미 `excluded`에 셌으므로 계획에 두지 않는다. 결정이 사유로서 옳은지는 여기서 가리지 못한다(모델 평가의 몫).
 */
export function planProblems(plan, { scope, runId, head, mergeBase, searchId, scopeSha256 }) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return ['계획이 JSON 객체가 아니다']
  const problems = []
  if (plan.schemaVersion !== REUSE_SCHEMA_VERSION) problems.push(`계획의 schemaVersion이 ${REUSE_SCHEMA_VERSION}이 아니다(${JSON.stringify(plan.schemaVersion ?? null)})`)
  for (const [key, value] of Object.entries({ runId, searchId, head, mergeBase, scopeSha256 })) {
    if (plan[key] !== value) problems.push(`계획의 ${key}(${JSON.stringify(plan[key] ?? null)})가 이 실행(${JSON.stringify(value ?? null)})과 다르다`)
  }
  const files = Array.isArray(scope?.files) ? scope.files : []
  const inScope = new Set(files)
  const decisions = Array.isArray(plan.fileDecisions) ? plan.fileDecisions : null
  if (!decisions) problems.push('fileDecisions가 배열이 아니다')
  const targets = Array.isArray(plan.targets) ? plan.targets : null
  if (!targets) problems.push('targets가 배열이 아니다')

  const idCount = new Map()
  for (const target of targets ?? []) {
    if (!nonEmpty(target?.targetId)) {
      problems.push('targetId가 없는 대상이 있다')
      continue
    }
    idCount.set(target.targetId, (idCount.get(target.targetId) ?? 0) + 1)
  }
  for (const [id, count] of idCount) if (count > 1) problems.push(`targetId ${id}이 ${count}번 나온다`)

  const decisionCount = new Map()
  // 대상을 고른 파일들. 한 대상은 한 파일만 고르고, 고른 파일에 그 대상의 anchor가 있어야 한다 — 덮어쓰면 앞 파일이
  // 제외 사유도 없이 검색에서 빠진다
  const chosenBy = new Map()
  const anchorPathOf = new Map((targets ?? []).filter(target => nonEmpty(target?.targetId)).map(target => [target.targetId, target.anchor?.path]))
  for (const decision of decisions ?? []) {
    const path = decision?.path
    if (!nonEmpty(path)) {
      problems.push('path가 없는 결정이 있다')
      continue
    }
    decisionCount.set(path, (decisionCount.get(path) ?? 0) + 1)
    if (!inScope.has(path)) problems.push(`${path}는 scope.files에 없다 — 결정은 리뷰 대상 파일에만 둔다`)
    if (decision.decision === 'exclude') {
      if (!nonEmpty(decision.reason)) problems.push(`${path}의 제외 사유가 비었다`)
    } else if (decision.decision === 'search') {
      const ids = Array.isArray(decision.targetIds) ? decision.targetIds : []
      if (!ids.length) problems.push(`${path}는 search인데 대상이 없다`)
      for (const id of ids) {
        if (!idCount.has(id)) {
          problems.push(`${path}가 없는 targetId ${id}를 가리킨다`)
          continue
        }
        chosenBy.set(id, [...(chosenBy.get(id) ?? []), path])
        if (anchorPathOf.get(id) !== path) problems.push(`${path}의 search 결정이 가리킨 ${id}의 anchor(${anchorPathOf.get(id) ?? '없음'})가 이 파일에 없다 — 결정은 그 파일에 anchor를 둔 대상만 가리킨다`)
      }
    } else {
      problems.push(`${path}의 decision은 search나 exclude다(${JSON.stringify(decision.decision ?? null)})`)
    }
  }
  for (const path of files) {
    const count = decisionCount.get(path) ?? 0
    if (count === 0) problems.push(`${path}에 결정이 없다 — scope.files의 모든 파일에 search 또는 사유가 있는 exclude를 둔다`)
    if (count > 1) problems.push(`${path}의 결정이 ${count}개다`)
  }

  for (const target of targets ?? []) {
    if (!nonEmpty(target?.targetId)) continue
    const id = target.targetId
    const anchor = target.anchor
    const chosen = chosenBy.get(id) ?? []
    if (!chosen.length) problems.push(`${id}을 고른 search 결정이 없다`)
    if (chosen.length > 1) problems.push(`${id}을 두 파일 이상이 고른다(${chosen.join(', ')}) — 대상은 anchor가 있는 파일 하나의 것이다`)
    if (!Number.isInteger(anchor?.startLine) || !Number.isInteger(anchor?.endLine)) problems.push(`${id}의 anchor에 줄 범위가 없다`)
    if (!nonEmpty(target.purpose)) problems.push(`${id}의 purpose가 비었다`)
    const queries = Array.isArray(target.queries) ? target.queries : []
    if (!queries.length) problems.push(`${id}에 검색어가 없다`)
    for (const query of queries) {
      if (!nonEmpty(query?.text)) problems.push(`${id}의 검색어가 비었다`)
      // git grep -F는 검색어의 줄마다 따로 찾는다 — 끝의 줄바꿈 하나가 빈 패턴이 되어 모든 줄에 맞는다
      else if (/[\r\n]/.test(query.text)) problems.push(`${id}의 검색어에 줄바꿈이 있다 — 한 줄짜리 고정 문자열로 나눠 적는다`)
      const paths = query?.paths
      if (paths !== undefined && (!Array.isArray(paths) || !paths.every(nonEmpty) || !paths.every(isRepoRelative))) {
        problems.push(`${id}의 검색 경로가 저장소 안의 \`/\` 상대 경로 목록이 아니다(역슬래시·절대 경로·드라이브·\`:\`로 시작하는 pathspec·\`..\` 금지)`)
      }
    }
  }
  return problems
}

/** `git diff -U0`의 hunk 머리에서 새 쪽(HEAD) 줄 범위를 읽는다. 줄 수 0인 hunk(삭제만)는 새 쪽 범위가 없다. */
export function changedRanges(diffText) {
  const ranges = []
  for (const line of String(diffText ?? '').split('\n')) {
    const match = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (!match) continue
    const start = Number(match[1])
    const count = match[2] === undefined ? 1 : Number(match[2])
    if (count > 0) ranges.push({ start, end: start + count - 1 })
  }
  return ranges
}

const linesOf = text => {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  if (lines.length && lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * anchor 줄 범위의 HEAD 원문. 범위가 파일 밖이면 null.
 *
 * 인용은 계획에서 받지 않고 여기서 읽는다. 2026-12-16 실행은 모델이 옮겨 적은 20줄 안팎의 인용 셋이 HEAD와 달라
 * 검사에서 거부됐고, 모델은 anchor를 한 줄로 줄여 통과시켰다 — 인용을 맞추라는 검사가 anchor를 좁히게 했다.
 */
export function anchorQuote(headText, anchor) {
  if (typeof headText !== 'string') return null
  const lines = linesOf(headText)
  const { startLine: start, endLine: end } = anchor ?? {}
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length) return null
  return lines.slice(start - 1, end).join('\n')
}

/** 검색 대상의 anchor 줄 범위가 HEAD의 파일 안에 있고, 이번 변경(새 쪽 범위)에 닿는지 본다. 계획에 적힌 `quote`는 보지 않는다. */
export function anchorProblems(target, { headText, ranges }) {
  const id = target?.targetId ?? '?'
  const anchor = target?.anchor ?? {}
  if (typeof headText !== 'string') return [`${id}의 anchor 파일(${anchor.path})을 HEAD에서 읽지 못했다`]
  const lines = linesOf(headText)
  const { startLine: start, endLine: end } = anchor
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length) {
    return [`${id}의 anchor 줄 범위가 파일 밖이다(${start}–${end}, 파일 ${lines.length}줄)`]
  }
  const problems = []
  if (!(ranges ?? []).some(range => range.start <= end && start <= range.end)) {
    problems.push(`${id}의 anchor(${anchor.path}:${start}–${end})가 이번 변경에 닿지 않는다 — 검색 대상은 diff가 추가하거나 바꾼 구현이다`)
  }
  return problems
}

/** `git grep -n -z`의 출력(`<rev>:<path>\0<줄>\0<내용>`)을 나눈다. 경로는 인용되지 않는다. */
export function parseGrepOutput(stdout, rev) {
  const hits = []
  for (const raw of String(stdout ?? '').split('\n')) {
    if (!raw) continue
    const first = raw.indexOf('\0')
    const second = raw.indexOf('\0', first + 1)
    if (first === -1 || second === -1) continue
    const head = raw.slice(0, first)
    const path = head.startsWith(`${rev}:`) ? head.slice(rev.length + 1) : head
    const line = Number(raw.slice(first + 1, second))
    if (!Number.isInteger(line)) continue
    hits.push({ path, line, text: raw.slice(second + 1).replace(/\r$/, '') })
  }
  return hits
}

/** 같은 파일의 hit 줄들을 앞뒤 여유를 둔 구간으로 묶는다. 구간 길이에는 상한이 있고, 넘으면 잘린 것을 표시한다. */
export function candidateWindows(hitLines, totalLines, { linesBefore, linesAfter, quoteLines }) {
  const hits = [...new Set(hitLines)].filter(line => Number.isInteger(line) && line >= 1).sort((a, b) => a - b)
  const windows = []
  for (const hit of hits) {
    const start = Math.max(1, hit - linesBefore)
    const end = Math.min(totalLines, hit + linesAfter)
    const last = windows.at(-1)
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
      last.hits.push(hit)
    } else {
      windows.push({ start, end, hits: [hit] })
    }
  }
  return windows.map(window => (window.end - window.start + 1 > quoteLines
    ? { ...window, end: window.start + quoteLines - 1, truncated: true }
    : window))
}

/** 대상별 상태를 센다. 0인 상태는 싣지 않는다. */
export function summarizeTargets(targets) {
  const counts = {}
  for (const target of targets ?? []) counts[target.status] = (counts[target.status] ?? 0) + 1
  return counts
}

/** 검색 전체의 상태. 계획이 틀리면 `failed`, 대상이 없으면 `not-applicable`. */
export function overallStatus(targets, { planOk }) {
  if (!planOk) return 'failed'
  if (!targets?.length) return 'not-applicable'
  if (targets.every(target => target.status === 'failed')) return 'failed'
  if (targets.every(target => target.status === 'complete')) return 'complete'
  return 'partial'
}

/**
 * 저장소의 git을 인자 배열로만 부른다. 셸 문자열을 조립하지 않는다 — 검색어에 따옴표·괄호가 들어도 그대로 넘어간다.
 * grep의 종료 코드 1은 "찾지 못했다"이지 실패가 아니다. 그 밖의 실패는 사유와 함께 돌려준다.
 * `timeoutMs`를 주면 그 시간이 지나면 git을 끊는다 — 검색의 시간 상한이 git 호출 하나에 막히지 않게(`timedOut`).
 */
export function gitReader(repo) {
  const run = (args, { noMatchIsEmpty = false, timeoutMs } = {}) => {
    try {
      return {
        ok: true,
        out: execFileSync('git', args, {
          cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
          ...(Number.isFinite(timeoutMs) ? { timeout: Math.max(1, Math.round(timeoutMs)), killSignal: 'SIGKILL' } : {}),
        }),
      }
    } catch (error) {
      if (error.code === 'ETIMEDOUT' || (Number.isFinite(timeoutMs) && error.signal)) return { ok: false, timedOut: true, error: `시간 상한(${Math.round(timeoutMs)}ms)에 끊었다` }
      if (noMatchIsEmpty && error.status === 1 && !String(error.stderr ?? '').trim()) return { ok: true, out: '' }
      return { ok: false, error: String(error.stderr || error.message).trim().split('\n')[0] || 'git 실패' }
    }
  }
  const shown = new Map()
  return {
    root: () => {
      const out = run(['rev-parse', '--show-toplevel'])
      return out.ok ? out.out.trim() : null
    },
    show(rev, path, { timeoutMs } = {}) {
      const key = `${rev}\0${path}`
      if (!shown.has(key)) {
        const out = run(['show', `${rev}:${path}`], { timeoutMs })
        if (out.timedOut) return null
        shown.set(key, out.ok ? out.out : null)
      }
      return shown.get(key)
    },
    grep: (rev, text, paths, { timeoutMs } = {}) => run(['grep', '-n', '-z', '-F', '-I', '--full-name', '-e', text, rev, '--', ...(paths?.length ? paths : ['.'])], { noMatchIsEmpty: true, timeoutMs }),
    diff: (from, to, path, { timeoutMs } = {}) => run(['diff', '-U0', '--no-color', '--no-ext-diff', from, to, '--', path], { timeoutMs }),
  }
}

/** 첫 검색 범위 — anchor 파일이 있는 디렉터리의 부모(같은 기능·도메인 묶음). 없으면 저장소 전체. */
const nearbyScope = path => {
  const dir = posix.dirname(path)
  const parent = posix.dirname(dir)
  return parent === '.' || parent === '' ? (dir === '.' ? '.' : dir) : parent
}

const truncateBytes = (lines, maxBytes) => {
  let kept = lines
  while (kept.length > 1 && Buffer.byteLength(kept.join('\n'), 'utf8') > maxBytes) kept = kept.slice(0, -1)
  // 남은 한 줄도 상한을 넘으면(압축된 번들) 글자 경계에서 자른다 — 한 줄은 늘 남긴다고 상한을 건너뛰지 않는다
  if (kept.length === 1 && Buffer.byteLength(kept[0], 'utf8') > maxBytes) {
    let cut = ''
    let size = 0
    for (const char of kept[0]) {
      size += Buffer.byteLength(char, 'utf8')
      if (size > maxBytes) break
      cut += char
    }
    return { lines: [cut], truncated: true }
  }
  return { lines: kept, truncated: kept.length < lines.length }
}

// 재사용할 구현이 들어 있을 수 있는 파일. 그 밖(SVG·JSON 데이터·문서·압축된 번들)은 `other`로 가른다
const SOURCE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'css', 'scss', 'sass', 'less',
  'py', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'cs', 'rb', 'php', 'c', 'h', 'cc', 'cpp', 'hpp', 'm', 'mm', 'dart', 'scala', 'sql', 'sh',
])
const KIND_ORDER = { production: 0, test: 1, other: 2 }
const kindOf = path => {
  if (isExcludedPath(path)) return 'test'
  const extension = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : ''
  return SOURCE_EXTENSIONS.has(extension) && !/\.min\.[cm]?js$/i.test(path) ? 'production' : 'other'
}

/**
 * 계획의 대상 하나를 검색해 후보를 모은다.
 *
 * - 검색어는 고정 문자열이다(`-F`). 경로를 주지 않은 검색어는 anchor 근처와 저장소 전체를 모두 찾는다(근처를
 *   먼저 모은다) — 넓혀도 검색어는 변경에서 나온 단서뿐이다(00-3)
 * - HEAD를 먼저, base가 merge-base 뒤로 앞서 나갔으면 그 끝(baseHead)에서도 찾는다. 같은 원문은 하나로 묶고 출처를
 *   모두 남긴다. base에만 있는 구현은 `onlyInBase`로 표시한다 — 병합 결과를 보기 전에는 공존으로 확정하지 않는다
 * - 대상 자신(같은 파일·anchor와 앞뒤 linesBefore줄의 hit)은 뺀다. 같은 파일의 떨어진 구현은 남긴다
 * - HEAD 후보는 merge-base에도 같은 원문이 있었는지(`existedAtMergeBase`)를 적는다 — 없으면 이번 변경이 함께 더한 것이다
 * - 테스트·mock 경로의 후보는 `kind: test`, 코드가 아닌 파일(SVG·JSON 데이터·문서·압축된 번들)은 `kind: other`로
 *   production 후보와 가르고, production을 먼저 둔다
 * - 후보는 대상당 상한(candidatesPerTarget)까지만 남긴다. 전체 상한은 여기서 쓰지 않는다 — 모든 대상을 찾은 뒤
 *   `shareCandidates`가 나눈다
 */
export function searchTarget(target, { git, head, mergeBase, baseHead, limits, deadline, clock = Date.now }) {
  const anchor = target.anchor
  const revs = [{ rev: head, sourceRef: 'head' }, ...(baseHead && baseHead !== mergeBase && baseHead !== head ? [{ rev: baseHead, sourceRef: 'base' }] : [])]
  const errors = []
  const reached = new Set()
  // 시간 상한은 실제 실행을 막는다 — git 호출마다 남은 시간만 주고, 상한이 지나면 더 읽지 않는다
  const remaining = () => deadline - clock()
  const outOfTime = () => {
    if (remaining() > 0) return false
    reached.add('time')
    return true
  }
  const byFile = new Map()
  const queries = []
  let omittedHits = 0
  let grepsDone = 0
  // 대상 자신 — anchor와 그 앞뒤 `linesBefore`줄의 hit다. anchor가 구현의 몇 줄만 가리켜도 바로 옆 줄은 같은 구현이고,
  // 그 hit의 구간은 anchor와 겹쳐 대상 자신을 다시 인용한다. 그보다 떨어진 같은 파일의 hit는 다른 구현의 후보다.
  const isSelf = (sourceRef, hit) => sourceRef === 'head' && hit.path === anchor.path
    && hit.line >= anchor.startLine - limits.linesBefore && hit.line <= anchor.endLine + limits.linesBefore
  const collect = (rev, sourceRef, hits, text) => {
    for (const hit of hits) {
      if (isSelf(sourceRef, hit)) continue
      const key = `${sourceRef}\0${hit.path}`
      if (!byFile.has(key)) byFile.set(key, { rev, sourceRef, path: hit.path, lines: new Set(), clues: new Set() })
      byFile.get(key).lines.add(hit.line)
      byFile.get(key).clues.add(text)
    }
  }
  for (const query of target.queries) {
    // 경로를 정하지 않은 검색어는 가까운 곳과 저장소 전체를 모두 찾는다(가까운 곳을 먼저). 가까운 곳에 hit가 있다고
    // 넓히지 않으면, 함수 이름이 같은 기능 폴더의 호출자에 맞는 것만으로 다른 곳의 기존 구현을 놓친다
    const nearby = nearbyScope(anchor.path)
    const scopes = query.paths?.length ? [query.paths] : nearby === '.' ? [['.']] : [[nearby], ['.']]
    const record = { text: query.text, ...(query.paths ? { paths: query.paths } : {}), searched: [], hits: 0 }
    const seen = new Set()
    for (const paths of scopes) {
      if (outOfTime()) break
      record.searched.push(paths)
      for (const { rev, sourceRef } of revs) {
        if (outOfTime()) break
        const out = git.grep(rev, query.text, paths, { timeoutMs: remaining() })
        if (out.timedOut) reached.add('time')
        if (!out.ok) {
          errors.push(`검색어 ${JSON.stringify(query.text)}(${sourceRef}) — ${out.error}`)
          continue
        }
        grepsDone += 1
        // 두 범위에 함께 든 hit는 한 번만 센다 — 저장소 전체는 가까운 곳을 포함한다
        let hits = parseGrepOutput(out.out, rev).filter(hit => {
          const key = `${sourceRef}\0${hit.path}\0${hit.line}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        if (hits.length > limits.hitsPerQuery) {
          omittedHits += hits.length - limits.hitsPerQuery
          reached.add('hits')
          hits = hits.slice(0, limits.hitsPerQuery)
        }
        record.hits += hits.length
        collect(rev, sourceRef, hits, query.text)
      }
    }
    queries.push(record)
  }

  // 후보 구간과 원문 — 같은 commit에서 읽는다
  const found = []
  for (const file of byFile.values()) {
    if (outOfTime()) break
    const text = git.show(file.rev, file.path, { timeoutMs: remaining() })
    if (typeof text !== 'string') {
      errors.push(`${file.path}(${file.sourceRef})를 읽지 못했다`)
      continue
    }
    const lines = linesOf(text)
    const sameAsAnchor = file.sourceRef === 'head' && file.path === anchor.path
    for (const raw of candidateWindows([...file.lines], lines.length, limits)) {
      // anchor 앞의 같은 파일 구현은 그 구간이 anchor까지 뻗으면 anchor 앞에서 자른다 — 대상 자신을 인용하지 않는다
      const window = sameAsAnchor && raw.start < anchor.startLine && raw.end >= anchor.startLine ? { ...raw, end: anchor.startLine - 1 } : raw
      const sliced = truncateBytes(lines.slice(window.start - 1, window.end), limits.quoteBytes)
      const quote = sliced.lines.join('\n')
      found.push({
        sourceRef: file.sourceRef, rev: file.rev, path: file.path, startLine: window.start, endLine: window.start + sliced.lines.length - 1,
        quote, sha256: sha256(quote), clues: [...file.clues].sort(), hitLines: window.hits, kind: kindOf(file.path),
        hitTexts: window.hits.map(line => (lines[line - 1] ?? '').trim()),
        ...(window.truncated || sliced.truncated ? { truncated: true } : {}),
      })
    }
  }
  // HEAD와 base의 같은 원문은 하나로 묶는다
  const merged = new Map()
  for (const candidate of found) {
    const key = `${candidate.path}\0${normalizeForCompare(candidate.quote)}`
    const seen = merged.get(key)
    if (seen) {
      seen.sourceRefs = [...new Set([...seen.sourceRefs, candidate.sourceRef])]
      seen.clues = [...new Set([...seen.clues, ...candidate.clues])].sort()
      // 위치는 HEAD의 것을 쓴다 — base가 먼저 모였어도 줄 번호는 HEAD 기준이어야 한다
      if (seen.sourceRef === 'base' && candidate.sourceRef === 'head') Object.assign(seen, { sourceRef: 'head', rev: candidate.rev, startLine: candidate.startLine, endLine: candidate.endLine, hitLines: candidate.hitLines })
    } else {
      merged.set(key, { ...candidate, sourceRefs: [candidate.sourceRef] })
    }
  }
  // 출처는 후보 창 전체가 아니라 hit 줄로 정한다 — 옆 줄만 바뀐 기존 함수를 "새로 더한 구현"이나 "base에만 있는 구현"으로
  // 단정하지 않는다. 확실하지 않으면 표시를 남기지 않는다(미확정)
  const headEntries = [...merged.values()].filter(candidate => candidate.sourceRefs.includes('head'))
  const resolved = []
  // base 후보를 먼저 정리한다 — HEAD에 같은 구현이 있으면 그 HEAD 후보에 base 출처를 더해야 하므로
  const ordered = [...merged.values()].sort((a, b) => Number(a.sourceRefs.includes('head')) - Number(b.sourceRefs.includes('head')))
  for (const candidate of ordered) {
    if (candidate.sourceRefs.includes('head')) {
      // merge-base→HEAD에서 바뀐 줄인가. hit 줄이 모두 그대로면 있던 구현, 모두 바뀌었으면 이번 변경이 더한 구현
      // 상한이 지났으면 출처를 판정하지 않는다(미확정) — 더 읽지 않는다
      const diff = typeof git.diff === 'function' && remaining() > 0 ? git.diff(mergeBase, head, candidate.path, { timeoutMs: remaining() }) : null
      const ranges = diff?.ok ? changedRanges(diff.out) : null
      const changed = ranges ? candidate.hitLines.filter(line => ranges.some(range => line >= range.start && line <= range.end)).length : null
      const existedAtMergeBase = changed === null ? undefined : changed === 0 ? true : changed === candidate.hitLines.length ? false : undefined
      resolved.push({ ...candidate, sourceRef: 'head', ...(existedAtMergeBase !== undefined ? { existedAtMergeBase } : {}) })
      continue
    }
    // base에서만 모인 후보 — 그 hit 줄이 HEAD에도 모두 있으면 같은 구현이 HEAD에 있다(창만 다르다)
    const headText = remaining() > 0 ? git.show(head, candidate.path, { timeoutMs: remaining() }) : null
    const headLines = typeof headText === 'string' ? new Set(linesOf(headText).map(line => line.trim())) : null
    const present = headLines ? candidate.hitTexts.filter(text => headLines.has(text)).length : 0
    if (present === candidate.hitTexts.length && present > 0) {
      const twin = headEntries.find(entry => entry.path === candidate.path)
      if (twin) {
        twin.sourceRefs = [...new Set([...twin.sourceRefs, 'base'])]
        twin.clues = [...new Set([...twin.clues, ...candidate.clues])].sort()
        continue
      }
      resolved.push({ ...candidate, sourceRef: 'base' })
      continue
    }
    resolved.push({ ...candidate, sourceRef: 'base', ...(present === 0 ? { onlyInBase: true } : {}) })
  }
  let candidates = resolved.map(({ hitTexts, ...candidate }) => candidate)
  // production 먼저, hit가 많은 것 먼저
  candidates.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.hitLines.length - a.hitLines.length || a.path.localeCompare(b.path) || a.startLine - b.startLine)
  let omittedCandidates = 0
  if (candidates.length > limits.candidatesPerTarget) {
    omittedCandidates = candidates.length - limits.candidatesPerTarget
    reached.add('candidates')
    candidates = candidates.slice(0, limits.candidatesPerTarget)
  }
  candidates = candidates.map((candidate, at) => ({ candidateId: `${target.targetId}.c${at + 1}`, ...candidate }))
  // 원문을 상한에서 잘랐으면 잘린 뒤의 코드는 아무도 보지 못했다 — 계획을 다 수행한 것이 아니다
  const truncatedQuotes = candidates.filter(candidate => candidate.truncated).length
  if (truncatedQuotes) reached.add('quote')

  // 한 번도 검색하지 못했으면 실패, 일부만 했거나 상한에 닿았으면 부분, 계획을 다 했으면 완료다. 완료는 "같은 구현이
  // 없다"는 보장이 아니다 — 후보 0건도 완료일 수 있다.
  const status = grepsDone === 0 ? 'failed' : errors.length || reached.size ? 'partial' : 'complete'
  return {
    targetId: target.targetId, anchor, purpose: target.purpose, queries, status, candidates,
    ...(reached.size || omittedHits || omittedCandidates ? {
      limits: {
        reached: [...reached].sort(), ...(omittedHits ? { omittedHits } : {}), ...(omittedCandidates ? { omittedCandidates } : {}),
        ...(truncatedQuotes ? { truncatedQuotes } : {}),
      },
    } : {}),
    ...(errors.length ? { errors } : {}),
  }
}

/**
 * 전체 후보 상한을 대상에 나눈다. 대상을 계획 순서로 한 바퀴씩 돌며 남은 후보가 있는 대상에 하나씩 주고, 상한을 다 쓰거나
 * 줄 후보가 없으면 멈춘다. 각 대상에는 `searchTarget`이 정렬한 앞쪽 후보가 남는다.
 *
 * 왜 나누는가: 한때 상한을 계획 순서로 썼다. 2026-12-17의 두 실행은 앞 대상이 5개씩 가져가 40개를 쓰는 바람에, 찾은
 * 후보가 있는 뒤 대상(15개 중 7개, 14개 중 6개)이 0개로 05 리뷰어에게 갔다. 검색은 모든 대상에 끝까지 하므로 나누는
 * 방식만 바꿔도 시간은 같고, 총수가 같아 프롬프트도 커지지 않는다.
 *
 * 나눔에서 후보를 뺀 대상에는 `candidates-total`과 뺀 수를 `limits`에 더하고 `partial`로 둔다(실패한 대상은 그대로 둔다).
 * 원문이 잘린 후보가 빠졌으면 남은 후보로 `truncatedQuotes`와 `quote`를 다시 센다. 자르지 않은 대상은 그 객체를 그대로 돌려준다.
 */
export function shareCandidates(targets, total) {
  const shares = targets.map(() => 0)
  let left = Math.max(0, total)
  for (let round = 0; left > 0; round += 1) {
    let given = 0
    for (const [at, target] of targets.entries()) {
      if (left === 0) break
      if ((target.candidates?.length ?? 0) > round) {
        shares[at] += 1
        left -= 1
        given += 1
      }
    }
    if (!given) break
  }
  return targets.map((target, at) => {
    const candidates = target.candidates ?? []
    const dropped = candidates.length - shares[at]
    if (dropped <= 0) return target
    const kept = candidates.slice(0, shares[at])
    const reached = new Set([...(target.limits?.reached ?? []), 'candidates-total'])
    const truncatedQuotes = kept.filter(candidate => candidate.truncated).length
    if (!truncatedQuotes) reached.delete('quote')
    const { truncatedQuotes: _before, ...rest } = target.limits ?? {}
    return {
      ...target,
      status: target.status === 'failed' ? 'failed' : 'partial',
      candidates: kept,
      limits: { ...rest, reached: [...reached].sort(), omittedCandidates: (rest.omittedCandidates ?? 0) + dropped, ...(truncatedQuotes ? { truncatedQuotes } : {}) },
    }
  })
}
