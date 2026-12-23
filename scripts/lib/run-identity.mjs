import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

// 실행이 **무엇을** 리뷰했는지를 값으로 남긴다(#88 PR 0).
//
// 지금까지 기록은 브랜치와 merge-base만 남겼다. 그것으로는 두 실행이 같은 대상을
// 봤는지 말할 수 없다 — 같은 HEAD에서 작업 트리만 바뀐 두 실행이 기록상 똑같다.
// 그런데 producer와 위치 대조는 작업 트리의 파일을 읽으므로, 두 실행은 다른 내용을
// 봤다. 이전 판정을 다음 실행에 이어 붙이는 기능(증분 재리뷰)이 그 둘을 같은 대상으로
// 치면, 바뀐 코드에 낡은 판정이 붙는다.
//
// 읽기만 한다. `git hash-object`는 `-w` 없이 부르고, 인덱스 갱신 같은 선택적 쓰기는
// `GIT_OPTIONAL_LOCKS=0`으로 막는다 — 리뷰는 대상 저장소를 고치지 않는다(C-6).

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }

const git = (cwd, args, input) => execFileSync('git', args, {
  cwd,
  env: GIT_ENV,
  encoding: 'utf8',
  input,
  maxBuffer: 256 * 1024 * 1024,
  stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
})

const sha256 = text => createHash('sha256').update(text).digest('hex')

/** 실행마다 새로 만든다. 리포트 basename(`--run`)은 같은 날 같은 브랜치에서 겹칠 수 있다. */
export function newRunId() {
  return randomUUID()
}

/**
 * 원격 주소를 비교할 수 있는 모양으로 맞춘다. 없으면 `null`이다.
 *
 * **자격 증명을 뗀다.** `https://user:token@host/…`를 그대로 기록하면 토큰이 사이드카와
 * 스냅숏에 남는다. 같은 저장소를 https와 ssh로 받은 두 체크아웃이 같은 값이 되도록
 * scp 꼴(`git@host:path`)도 같은 모양으로 푼다. 호스트만 소문자로 바꾼다 — 경로의
 * 대소문자를 구분하는 호스트가 있다.
 */
export function normalizeRemote(url) {
  const text = String(url ?? '').trim()
  if (!text) return null
  let host
  let path
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.+)$/.exec(text)
  if (!text.includes('://') && scp) {
    host = scp[1]
    path = scp[2]
  } else {
    try {
      const parsed = new URL(text)
      host = parsed.hostname
      path = parsed.pathname
    } catch {
      // 로컬 경로 원격. 비교만 하면 되므로 그대로 둔다.
      return `path:${text}`
    }
  }
  if (!host) return `path:${text}`
  const cleaned = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  return `${host.toLowerCase()}/${cleaned}`
}

/**
 * 저장소 식별 — 원격 주소와 root commit.
 *
 * 둘 다 남기는 이유: 원격은 이름이 바뀌거나 없을 수 있고(로컬 저장소), root commit은
 * fork끼리 같다. 어느 하나만으로는 "같은 저장소인가"에 답하지 못한다. root commit이
 * 여럿이면(이력을 합친 저장소) 정렬한 첫 값을 쓴다 — 같은 저장소면 같은 값이 나온다.
 */
export function repoIdentity(repo) {
  let remote = null
  try {
    remote = normalizeRemote(git(repo, ['remote', 'get-url', 'origin']))
  } catch {
    remote = null
  }
  const roots = git(repo, ['rev-list', '--max-parents=0', 'HEAD']).split('\n').map(line => line.trim()).filter(Boolean).sort()
  return { remote, root: roots[0] ?? null }
}

/**
 * 규칙 디렉터리의 내용을 한 값으로 만든다.
 *
 * 플러그인 버전만으로는 부족하다. C-1의 세 번째 경로(홈 사본)로 규칙이 풀리면 버전과
 * 규칙이 서로 다른 설치에서 온다 — 버전은 맞는데 규칙은 몇 달 전 것인 실행이 실제로
 * 있었다. 검증자 지시(`verifier-prompt.md`)와 결과 계약도 이 디렉터리에 있으므로
 * 프롬프트가 바뀌어도 이 값이 바뀐다. 줄 끝은 LF로 맞춘다 — autocrlf 체크아웃이
 * 같은 규칙을 다른 값으로 만들지 않게.
 */
export function rulesDigest(rulesDir) {
  const names = readdirSync(rulesDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort()
  const lines = names.map(name => {
    const content = readFileSync(join(rulesDir, name), 'utf8').replace(/\r\n/g, '\n')
    return `${name}\0${sha256(content)}\n`
  })
  return `sha256:${sha256(lines.join(''))}`
}

/**
 * 규칙 문서마다의 digest — `{ "04-state.md": "sha256:<hex>" }`.
 *
 * 디렉터리 전체의 digest는 어느 문서가 바뀌었는지 말하지 않는다. 이전 리뷰와 비교할 때(C-13) 한
 * 문서만 바뀌어도 모든 지적을 "규칙이 바뀌었다"로 돌리지 않으려고 문서마다 남긴다. 줄 끝은
 * `rulesDigest`와 같이 LF로 맞춘다.
 */
export function ruleDocDigests(rulesDir, paths) {
  const digests = {}
  for (const path of [...new Set(paths)].sort()) {
    try {
      digests[path] = `sha256:${sha256(readFileSync(join(rulesDir, path), 'utf8').replace(/\r\n/g, '\n'))}`
    } catch {
      // 없는 문서는 싣지 않는다. 비교하는 쪽은 없는 문서를 "바뀌었다"로 본다.
    }
  }
  return digests
}

/**
 * 초기화된 서브모듈의 체크아웃된 commit. 그 디렉터리가 서브모듈 저장소가 아니면 null이다.
 *
 * 서브모듈이 초기화되지 않은 디렉터리에서 `rev-parse`를 부르면 git이 상위 저장소를 찾아 그 HEAD를
 * 돌려준다 — 그래서 최상위 경로가 그 서브모듈인지부터 본다.
 */
function submoduleHead(top, path) {
  const dir = join(top, path)
  try {
    const own = git(dir, ['rev-parse', '--show-toplevel']).trim()
    if (resolve(own) !== resolve(dir)) return null
    return git(dir, ['rev-parse', 'HEAD']).trim()
  } catch {
    return null
  }
}

/** 추적하지 않는 파일을 stage했을 때 git이 매길 mode. 실행 비트는 `core.filemode`가 켜졌을 때만 본다. */
function stagedModeOf(path, fileMode) {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return '120000'
    return fileMode && (stat.mode & 0o111) ? '100755' : '100644'
  } catch {
    return '100644'
  }
}

/** `exclude`의 경로를 저장소 루트 기준 상대 경로(`/` 구분)로 바꾼다. 저장소 밖이면 버린다. */
/**
 * 뺄 자리를 저장소 안의 상대 경로로 바꾼다. 파일이든 디렉터리든 같은 방식으로 뺀다(그 경로와 그 아래).
 * 저장소 루트 자체는 뺄 수 없다 — 빼면 저장소 전체가 빠진다. 그래서 루트는 버리고 나머지만 남긴다.
 */
const excludedPaths = (top, exclude) => exclude
  .map(path => relative(resolve(top), resolve(path)))
  .filter(rel => rel && !rel.startsWith('..') && !isAbsolute(rel))
  .map(rel => rel.split('\\').join('/').replace(/\/+$/, ''))

/**
 * 검토 도중 바뀐 파일과 시작한 커밋(`from`) 뒤에 쌓인 커밋 수 — 검토 도중 대상이 바뀌었을 때 무엇이 바뀌었는지를 리포트에
 * 적으려고 잰다. 2026-12-22 storage-mesh-sort 실행의 리포트는 「검토 도중 대상이 바뀌었다」만 적었다.
 *
 * - 파일은 **시작 때의 작업 트리**(`startEntries` — preflight가 잰, 시작한 커밋과 달랐던 자리)와 **지금 작업 트리**를
 *   견준다. 그 뒤에 커밋했든 안 했든 내용이 다르면 든다. 추적하지 않는 파일도 든다. `currentTarget`처럼 `exclude`(이
 *   실행이 쓰는 기록)는 뺀다. 처음에는 시작한 커밋과 지금을 견줘, 시작 때 고쳐 둔 파일을 도중에 되돌리면 바뀐 파일
 *   0개로 「다시 리뷰할 파일은 없다」고 했다(PR #127 리뷰)
 * - `startEntries`가 배열이 아니면(시작 때 상태를 모른다) 파일을 재지 않는다 — `files: null`. 시작 때 깨끗했으면 `[]`다
 * - 커밋 수는 `from`이 지금 HEAD의 조상일 때만 센다. 아니면(rebase · amend · reset) `null`이다
 */
export function changedSince(repo, from, { exclude = [], startEntries } = {}) {
  const top = git(repo, ['rev-parse', '--show-toplevel']).trim()
  const keep = keepOutside(top, exclude)
  let files = null
  if (Array.isArray(startEntries)) {
    const atStart = new Map(startEntries.map(([path, mode, id]) => [path, { mode, id }]))
    // 시작한 커밋과 지금이 다른 자리와 시작 때 시작한 커밋과 달랐던 자리 — 둘 다 아닌 자리는 시작 때도 지금도 시작한 커밋과 같다
    const tracked = git(top, ['diff', from, '--name-only', '-z', '--no-renames', '--ignore-submodules=none']).split('\0').filter(Boolean)
    const untracked = git(top, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name']).split('\0').filter(Boolean)
    const candidates = [...new Set([...tracked, ...untracked, ...atStart.keys()])].filter(keep)
    const now = worktreeEntries(top, keep)
    const head = git(top, ['rev-parse', 'HEAD']).trim()
    const startTree = treeEntries(top, from, candidates.filter(path => !atStart.has(path)))
    const nowTree = treeEntries(top, head, candidates.filter(path => !now.has(path)))
    // 지운 파일과 없는 파일은 같은 상태다
    const state = entry => (!entry || entry.id === 'deleted' ? 'absent' : `${entry.mode} ${entry.id}`)
    files = candidates
      .filter(path => state(atStart.get(path) ?? startTree.get(path)) !== state(now.get(path) ?? nowTree.get(path)))
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  }
  let newCommits = null
  try {
    git(top, ['merge-base', '--is-ancestor', from, 'HEAD'])
    newCommits = Number(git(top, ['rev-list', '--count', `${from}..HEAD`]).trim())
  } catch {
    newCommits = null
  }
  return { files, newCommits }
}

/** `rev`의 트리에서 `paths`의 mode와 id — 없는 경로는 싣지 않는다. 경로를 글자 그대로 찾는다(`*` 같은 글자를 패턴으로 읽지 않는다). */
function treeEntries(top, rev, paths) {
  const entries = new Map()
  for (let at = 0; at < paths.length; at += 100) {
    const out = git(top, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', rev, '--', ...paths.slice(at, at + 100)])
    for (const line of out.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t')
      const [mode, , id] = line.slice(0, tab).split(' ')
      entries.set(line.slice(tab + 1), { mode, id })
    }
  }
  return entries
}

/**
 * 시작 때 파일별 상태 — preflight가 남긴 `.timing/<run>.target.json`(`record`)을 `run.start`(`start`)와 맞춰 본다.
 * 이 실행 · 같은 커밋의 기록이고 entries로 다시 계산한 지문이 `run.start`의 `worktree`와 같을 때만 쓴다. 시작 때 깨끗했으면
 * 기록 없이도 `[]`다. 그 밖에는 `null`이다 — 모르는 상태로 바뀐 파일을 재면 「다시 리뷰할 파일은 없다」가 거짓일 수 있다.
 */
export function startEntriesOf(record, start) {
  if (start?.worktree === 'clean') return []
  if (!record || record.runId !== start?.runId || record.head !== start?.head || record.worktree !== start?.worktree) return null
  const entries = record.entries
  const valid = Array.isArray(entries) && entries.every(entry => Array.isArray(entry) && entry.length === 3 && entry.every(part => typeof part === 'string'))
  if (!valid || worktreeFingerprint(entries) !== start.worktree) return null
  return entries
}

/**
 * 한 실행이 스스로 쓰는 자리 — 대상의 변경으로 세지 않는다. 리포트 디렉터리, 그 아래 `.timing/`, 리포트 파일이다.
 *
 * 리포트 디렉터리를 통째로 빼는 것만으로는 모자라다. **리포트를 대상 저장소의 루트에 쓰면** 루트는 뺄 수
 * 없으므로(`excludedPaths`) 아무것도 빠지지 않았다. 2026-10-12 실행이 그랬다 — 실행이 쓴 `.timing/` 파일
 * 100개와 리포트 파일이 작업 트리 변경으로 세져 "검토 도중 대상이 바뀌었다"가 나왔고, 리포트는 그것을 차단
 * 사유로 적었다. 그래서 `.timing/`과 리포트 파일은 따로 뺀다.
 */
export const runOutputs = (dir, run) => [dir, join(dir, '.timing'), ...(run ? [join(dir, `${run}.md`)] : [])]

/**
 * 리뷰 대상의 현재 상태 — HEAD와, HEAD에 대한 작업 트리 변경의 fingerprint.
 *
 * - **index는 보지 않는다.** 리뷰가 읽는 것은 작업 트리다. 스테이징만 하고 되돌린 변경은
 *   아무도 읽지 않으므로 대상을 바꾸지 않는다. 그래서 `git status`가 아니라 작업 트리 대
 *   HEAD(`git diff HEAD`)와 추적하지 않는 파일(`ls-files --others --exclude-standard`)을 본다
 * - 내용은 git이 저장할 때와 같은 blob id로 센다(`hash-object`가 clean 필터를 적용한다).
 *   같은 내용이면 운영체제와 줄 끝 설정이 달라도 같은 값이다
 * - mode를 함께 넣는다. 실행 비트만 바뀐 파일도 다른 대상이다
 * - `exclude`의 디렉터리(리포트 디렉터리)는 뺀다. 기본 저장 위치는 대상 저장소 안이고,
 *   실행이 거기 쓰는 기록 때문에 대상이 바뀐 것으로 보이면 안 된다
 * - 서브모듈은 내용을 열지 않고 **체크아웃된 commit id**로 센다. diff가 주는 id는 상위 저장소가
 *   gitlink를 stage하지 않았으면 0이라, B와 C를 구별하지 못했다(PR #89 리뷰에서 재현). 그래서
 *   서브모듈의 HEAD를 직접 읽는다 — stage 여부와 상관없이 같은 체크아웃이면 같은 값이다. HEAD의
 *   gitlink와 같은 commit이면(안쪽 파일만 바뀌었으면) 대상에 넣지 않는다. 읽지 못하면
 *   `submodule-unreadable`로 따로 남긴다
 * - **새 파일은 stage 여부와 상관없이 같은 값이다.** 추적하지 않는 파일의 mode를 git이 stage할 때
 *   매길 mode(심볼릭 링크 120000, 실행 비트 100755, 그 밖 100644)로 센다. 처음에는 `untracked`라는
 *   표지를 넣어, 내용을 바꾸지 않고 `git add`만 해도 대상이 바뀐 것으로 보였다(PR #89 리뷰에서 재현)
 *
 * 변경이 없으면 `clean`, 있으면 `sha256:<hex>`다.
 */
export function currentTarget(repo, { exclude = [], withEntries = false } = {}) {
  const top = git(repo, ['rev-parse', '--show-toplevel']).trim()
  const head = git(top, ['rev-parse', 'HEAD']).trim()
  const entries = worktreeEntries(top, keepOutside(top, exclude))
  const list = entryList(entries)
  return { head, worktree: worktreeFingerprint(list), dirtyFiles: entries.size, ...(withEntries ? { entries: list } : {}) }
}

/** `exclude` 밖의 경로인지. */
function keepOutside(top, exclude) {
  const skip = excludedPaths(top, exclude)
  return path => !skip.some(rel => path === rel || path.startsWith(`${rel}/`))
}

/** 작업 트리가 HEAD와 다른 자리 — 경로 → `{ mode, id }`. 지운 파일은 `{ mode: '-', id: 'deleted' }`다(`currentTarget`의 규칙). */
function worktreeEntries(top, keep) {
  const entries = new Map()
  const toHash = []

  // `--raw -z`: ":<old mode> <new mode> <old id> <new id> <status>" NUL "<path>" NUL
  const raw = git(top, ['diff', 'HEAD', '--raw', '-z', '--no-renames', '--no-abbrev', '--ignore-submodules=none']).split('\0')
  for (let at = 0; at + 1 < raw.length; at += 2) {
    const header = raw[at]
    const path = raw[at + 1]
    if (!header.startsWith(':') || !keep(path)) continue
    const [, newMode, , newId, status] = header.slice(1).split(/\s+/)
    if (status === 'D') {
      entries.set(path, { mode: '-', id: 'deleted' })
    } else if (newMode === '160000') {
      const checkedOut = submoduleHead(top, path)
      if (checkedOut === null) {
        entries.set(path, { mode: newMode, id: 'submodule-unreadable' })
        continue
      }
      // 안쪽 파일만 바뀐 서브모듈은 대상이 아니다 — 서브모듈 안의 작업 트리는 추적하지 않는다.
      const [, , oldId] = header.slice(1).split(/\s+/)
      if (checkedOut === oldId) continue
      entries.set(path, { mode: newMode, id: checkedOut })
    } else {
      entries.set(path, { mode: newMode, id: null })
      toHash.push(path)
    }
  }

  const untracked = git(top, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name']).split('\0').filter(Boolean)
  const fileMode = git(top, ['config', '--bool', '--default', 'true', 'core.filemode']).trim() === 'true'
  for (const path of untracked) {
    if (!keep(path)) continue
    entries.set(path, { mode: stagedModeOf(join(top, path), fileMode), id: null })
    toHash.push(path)
  }

  // `--stdin-paths`는 줄 단위라 줄바꿈이 든 경로는 따로 센다.
  const batch = toHash.filter(path => !path.includes('\n'))
  if (batch.length) {
    const ids = git(top, ['hash-object', '--stdin-paths'], `${batch.join('\n')}\n`).split('\n').filter(Boolean)
    if (ids.length !== batch.length) throw new Error(`hash-object가 ${batch.length}개 경로에 ${ids.length}개 id를 냈다`)
    batch.forEach((path, index) => { entries.get(path).id = ids[index] })
  }
  for (const path of toHash.filter(path => path.includes('\n'))) {
    entries.get(path).id = git(top, ['hash-object', '--', path]).trim()
  }
  return entries
}

/** 경로 순(코드 포인트 순)으로 늘어놓은 `[path, mode, id]`. 지역 설정에 따라 순서가 바뀌면 같은 트리가 다른 값이 된다. */
const entryList = entries => [...entries.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  .map(path => [path, entries.get(path).mode, entries.get(path).id])

/** 작업 트리 지문 — 바뀐 자리가 없으면 `clean`, 있으면 `sha256:<hex>`. preflight가 남긴 entries로 다시 계산할 수 있다. */
export function worktreeFingerprint(list) {
  if (!list.length) return 'clean'
  const sorted = [...list].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `sha256:${sha256(sorted.map(([path, mode, id]) => `${mode}\t${id}\t${path}\n`).join(''))}`
}
