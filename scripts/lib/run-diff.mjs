// 같은 변경을 두 번 리뷰한 기록을 나란히 놓는다 — 호스트나 모델이 다른 두 실행의 대조.
//
// 왜 있는가: 2026-12-16에 한 PR을 OpenCode와 Claude Code로 한 번씩 돌렸더니 높은 영향 지적 7건이
// 하나도 겹치지 않았다. 손으로 대조해 보니 두 가지가 섞여 있었다 — 같은 결함을 찾고 영향만 다르게
// 매긴 것과, 한쪽이 아예 내지 않은 것. 앞의 것은 등급 기준 글의 문제일 수 있고 뒤의 것은 모델이나
// 실행마다의 차이일 수 있는데, 리포트 두 장만 봐서는 어느 쪽인지 가를 수 없었다.
//
// 이 파일이 답하는 것:
// - 두 실행의 **조건**이 같았나(같은 commit, 같은 diff, 같은 규칙, 같은 플러그인 버전, 호스트, 모델)
// - 모듈마다 리뷰어가 받은 **프롬프트**가 같았나 — 같았으면 지적 차이는 플러그인이 넘긴 입력 탓이 아니다
// - 어느 지적이 **같은 자리**에 있고, 그중 영향이나 규칙이 갈린 것은 무엇인가
// - **한쪽만 낸** 지적은 무엇이고, 상대 실행의 같은 모듈은 무엇을 냈나(작업 ID로 세션 기록을 찾는다)
//
// 답하지 않는 것: 다른 파일에 적힌 같은 결함을 잇지 않는다. 2026-12-16의 「프로필 조회 실패」는 한쪽이
// `use-db-profiles.ts:27`에, 다른 쪽이 `use-list-pins.ts:79`에 적었다. 제목으로 잇는 것은 추측이므로
// 같은 규칙의 지적을 옆에 적어 주기만 하고, 같은 결함인지는 읽는 사람이 정한다.
//
// 계산만 한다. 파일은 호출자(`compare-runs.mjs`)가 읽어 넘긴다.

/** 같은 자리로 보는 줄 간격. 두 리뷰어가 같은 문장의 첫 줄과 둘째 줄을 짚는 정도를 받는다. */
export const SAME_PLACE_LINES = 3

const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim()
const slash = text => String(text ?? '').replaceAll('\\', '/')

/** 조건 표에 싣는 `run.start` 필드. 순서가 곧 표의 순서다. */
export const CONDITION_FIELDS = [
  ['host', '호스트'],
  ['model', '오케스트레이터 모델'],
  ['version', '플러그인 버전'],
  ['rulesDigest', '규칙 문서 digest'],
  ['workflow', '워크플로우'],
  ['repo', '저장소'],
  ['branch', '브랜치'],
  ['head', 'HEAD'],
  ['mergeBase', 'merge-base'],
  ['worktree', '작업 트리'],
  ['verify', '교차검증 모드'],
  ['correctness', '정확성 패스'],
]

/**
 * 두 실행의 조건을 줄마다 견준다. 한쪽에 값이 없으면 `same`은 null이다 — 다르다고도 같다고도 못 한다.
 *
 * `extra`는 타임라인 밖에서 잰 값이다(diff 파일의 sha256 같은 것).
 */
export function compareConditions(startA, startB, extra = []) {
  const rows = CONDITION_FIELDS.map(([key, label]) => ({ key, label, a: startA?.[key], b: startB?.[key] }))
  for (const row of extra) rows.push(row)
  return rows.map(row => {
    const missing = row.a === undefined || row.a === null || row.b === undefined || row.b === null
    return { ...row, same: missing ? null : String(row.a) === String(row.b) }
  })
}

/**
 * 프롬프트에서 실행마다 당연히 다른 것을 지운다 — 실행 이름, 실행 ID, 경로 구분자.
 *
 * 지우지 않으면 모든 모듈이 「다름」으로 나와 정말 달라진 줄이 묻힌다.
 */
export function normalizePrompt(text, { runName, runId } = {}) {
  let out = slash(text).replace(/\r\n/g, '\n')
  // 긴 이름부터 지운다: `…-2026-12-16-2`를 `…-2026-12-16`으로 먼저 지우면 `-2`가 남는다
  if (runName) out = out.replaceAll(runName, '<run>')
  if (runId) out = out.replaceAll(runId, '<runId>')
  return out
}

/** 두 글에서 한쪽에만 있는 줄. 같은 줄이 여러 번 나오면 횟수까지 센다. 빈 줄과 줄 끝 공백은 보지 않는다. */
export function lineDiff(textA, textB) {
  const count = text => {
    const map = new Map()
    for (const raw of text.split('\n')) {
      const line = raw.trimEnd()
      if (line !== '') map.set(line, (map.get(line) ?? 0) + 1)
    }
    return map
  }
  const a = count(textA)
  const b = count(textB)
  const only = (mine, theirs) => {
    const lines = []
    for (const [line, n] of mine) for (let i = theirs.get(line) ?? 0; i < n; i += 1) lines.push(line)
    return lines
  }
  return { onlyA: only(a, b), onlyB: only(b, a) }
}

/**
 * 모듈 하나의 프롬프트를 견준다.
 *
 * - `same`: 실행마다 다른 값을 지우면 글자까지 같다
 * - `differs`: 다르다. `onlyA`·`onlyB`가 한쪽에만 있는 줄이다
 * - `missing`: 한쪽 또는 양쪽에 프롬프트 파일이 없다(스크립트가 프롬프트를 만들지 않은 실행)
 */
export function comparePrompt(a, b) {
  if (typeof a?.text !== 'string' || typeof b?.text !== 'string') return { status: 'missing', onlyA: [], onlyB: [] }
  const diff = lineDiff(normalizePrompt(a.text, a), normalizePrompt(b.text, b))
  return { status: diff.onlyA.length + diff.onlyB.length === 0 ? 'same' : 'differs', ...diff }
}

/**
 * 모든 모듈의 프롬프트에 똑같이 달랐던 줄을 따로 뺀다.
 *
 * 오케스트레이터가 쓰는 프로젝트 요약 한 줄은 모든 모듈 프롬프트에 붙는다. 그 줄이 두 실행에서 한 글자만
 * 달라도 모듈 21개가 전부 「다름」으로 나오고, 한 모듈에만 달랐던 줄(검색 결과, PR 설명)이 그 속에 묻힌다.
 *
 * 각 줄의 `prompt`에 `ownA`·`ownB`(그 모듈에만 달랐던 줄)를 붙이고, 공통 줄만 달랐으면 상태를 `common`으로 바꾼다.
 */
export function splitCommonPromptLines(promptRows) {
  const compared = promptRows.filter(row => row.prompt.status !== 'missing')
  const inAll = key => {
    if (compared.length < 2) return []
    const [first, ...rest] = compared.map(row => new Set(row.prompt[key]))
    return [...first].filter(line => rest.every(set => set.has(line)))
  }
  const common = { a: inAll('onlyA'), b: inAll('onlyB') }
  const rows = promptRows.map(row => {
    if (row.prompt.status !== 'differs') return { ...row, prompt: { ...row.prompt, ownA: [], ownB: [] } }
    const ownA = row.prompt.onlyA.filter(line => !common.a.includes(line))
    const ownB = row.prompt.onlyB.filter(line => !common.b.includes(line))
    return { ...row, prompt: { ...row.prompt, ownA, ownB, status: ownA.length + ownB.length === 0 ? 'common' : 'differs' } }
  })
  return { common, rows }
}

/** `routed.json`의 지적 하나를 대조에 쓰는 꼴로 줄인다. */
export function findingOf(candidate, side) {
  const location = candidate?.location ?? {}
  const located = location.kind === 'verified' || location.kind === 'deleted'
  return {
    side,
    id: String(candidate?.candidateId ?? ''),
    ruleId: String(candidate?.ruleId ?? ''),
    module: String(candidate?.source ?? ''),
    impact: candidate?.impact ?? null,
    confidence: candidate?.confidence ?? null,
    category: candidate?.category ?? null,
    title: squash(candidate?.content?.title),
    kind: located ? location.kind : null,
    path: located ? slash(location.path) : null,
    line: located && Number.isInteger(location.line) ? location.line : null,
    quote: located ? squash(location.quote) : '',
  }
}

const samePlace = (x, y, byLine) => {
  if (x.path === null || y.path === null || x.path !== y.path || x.kind !== y.kind) return false
  if (x.quote !== '' && x.quote === y.quote) return true
  return byLine && x.line !== null && y.line !== null && Math.abs(x.line - y.line) <= SAME_PLACE_LINES
}

/**
 * 두 실행의 지적을 자리로 묶는다.
 *
 * 같은 파일에서 인용한 줄이 같거나 줄 번호가 `SAME_PLACE_LINES` 안이면 같은 자리다. 줄 번호는 두 실행이
 * 같은 commit을 봤을 때만 쓴다(`byLine`) — commit이 다르면 줄이 밀려 다른 코드를 가리킨다.
 * 묶음은 이어 붙는다: 10줄과 12줄, 12줄과 14줄이 같은 자리면 셋이 한 묶음이다.
 *
 * 돌려주는 것:
 * - `shared`: 두 실행이 모두 지적한 자리. `impactDiffers`·`rulesDiffer`가 갈린 축이다
 * - `onlyA`·`onlyB`: 한쪽만 지적한 것. `sameRuleElsewhere`는 상대 실행이 같은 규칙으로 다른 자리에 낸 지적이다
 */
export function matchFindings(findingsA, findingsB, { byLine = true } = {}) {
  const all = [...findingsA, ...findingsB]
  const parent = all.map((_, at) => at)
  const find = at => (parent[at] === at ? at : (parent[at] = find(parent[at])))
  for (let i = 0; i < all.length; i += 1) {
    for (let j = i + 1; j < all.length; j += 1) {
      if (samePlace(all[i], all[j], byLine)) parent[find(i)] = find(j)
    }
  }
  const groups = new Map()
  all.forEach((finding, at) => {
    const root = find(at)
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(finding)
  })

  const top = list => (list.some(f => f.impact === 'high') ? 'high' : 'low')
  const rules = list => [...new Set(list.map(f => f.ruleId))].sort()
  const shared = []
  const onlyA = []
  const onlyB = []
  for (const members of groups.values()) {
    const a = members.filter(f => f.side === 'a')
    const b = members.filter(f => f.side === 'b')
    if (a.length > 0 && b.length > 0) {
      const first = [...members].sort((x, y) => (x.line ?? 0) - (y.line ?? 0))[0]
      shared.push({
        path: first.path,
        line: first.line,
        a,
        b,
        impactDiffers: top(a) !== top(b),
        rulesDiffer: rules(a).join() !== rules(b).join(),
      })
    } else (a.length > 0 ? onlyA : onlyB).push(...members)
  }

  const elsewhere = (mine, theirs) => mine.map(finding => ({
    ...finding,
    sameRuleElsewhere: theirs.filter(other => other.ruleId === finding.ruleId),
  }))
  const order = (x, y) => String(x.path).localeCompare(String(y.path)) || (x.line ?? 0) - (y.line ?? 0)
  return {
    shared: shared.sort(order),
    onlyA: elsewhere(onlyA, onlyB).sort(order),
    onlyB: elsewhere(onlyB, onlyA).sort(order),
  }
}

/** 타임라인에서 모듈마다 마지막으로 끝난 시도의 상태·지적 수·호스트 작업 ID를 뽑는다. */
export function modulesOf(events) {
  const modules = new Map()
  for (const event of events) {
    if (event?.phase !== 'module.done') continue
    modules.set(String(event.module), {
      status: event.status,
      findings: Number.isInteger(event.findings) ? event.findings : null,
      taskId: event.taskId ?? null,
      attempt: event.attempt,
    })
  }
  return modules
}

const cell = text => String(text ?? '').replaceAll('|', '\\|').replace(/\s+/g, ' ')
const short = value => {
  const text = String(value ?? '')
  return /^(sha256:)?[0-9a-f]{40,}$/.test(text) ? `${text.slice(0, text.startsWith('sha256:') ? 19 : 12)}…` : text
}
const IMPACT = { high: '높음', low: '낮음' }
const place = finding => (finding.path === null ? '위치 미확인' : `${finding.path.split('/').pop()}:${finding.line ?? '?'}`)
const label = finding => `${finding.ruleId} ${IMPACT[finding.impact] ?? '?'}`

/**
 * 대조 결과를 Markdown으로 쓴다. 숫자는 모두 여기서 센다 — 읽는 쪽이 다시 세지 않는다.
 *
 * `runs.a`·`runs.b`: `{ name, start, modules, findings, prompts: Map<module, {text}|undefined> }`
 */
export function renderRunDiff({ a, b, conditions, promptRows, promptCommon = { a: [], b: [] }, match }) {
  const out = []
  const push = (...lines) => out.push(...lines)
  const differing = conditions.filter(row => row.same === false)
  const unknown = conditions.filter(row => row.same === null)
  const promptsDiffer = promptRows.filter(row => row.prompt.status === 'differs')
  const promptsMissing = promptRows.filter(row => row.prompt.status === 'missing')
  const impactSplit = match.shared.filter(group => group.impactDiffers)
  const highOnly = list => list.filter(finding => finding.impact === 'high')

  push('# 두 리뷰 실행 대조', '')
  push(`- A: \`${a.name}\``, `- B: \`${b.name}\``, '')

  push('## 한눈에', '')
  push(`- 조건이 다른 항목: ${differing.length === 0 ? '없음' : differing.map(row => row.label).join(', ')}`)
  if (unknown.length > 0) push(`- 한쪽 기록에 없어 견주지 못한 항목: ${unknown.map(row => row.label).join(', ')}`)
  push(`- 모듈 프롬프트: 견준 ${promptRows.length - promptsMissing.length}개 중 그 모듈에만 다른 줄이 있는 것 ${promptsDiffer.length}개${promptsDiffer.length > 0 ? ` (${promptsDiffer.map(row => row.module).join(', ')})` : ''}, 모든 모듈에 똑같이 달랐던 줄 ${Math.max(promptCommon.a.length, promptCommon.b.length)}개${promptsMissing.length > 0 ? `, 프롬프트 파일이 없어 견주지 못한 것 ${promptsMissing.length}개` : ''}`)
  push(`- 지적: A ${a.findings.length}건(높은 영향 ${highOnly(a.findings).length}), B ${b.findings.length}건(높은 영향 ${highOnly(b.findings).length})`)
  push(`- 두 실행이 모두 지적한 자리: ${match.shared.length}곳 — 그중 영향이 갈린 곳 ${impactSplit.length}, 규칙이 갈린 곳 ${match.shared.filter(group => group.rulesDiffer).length}`)
  push(`- A만 낸 지적 ${match.onlyA.length}건(높은 영향 ${highOnly(match.onlyA).length}), B만 낸 지적 ${match.onlyB.length}건(높은 영향 ${highOnly(match.onlyB).length})`)
  push('')
  push('읽는 법: 조건과 프롬프트가 같은데 지적이 다르면, 그 차이는 플러그인이 넘긴 입력에서 온 것이 아니다. 남는 원인은 모델 차이와 같은 모델이 돌 때마다 달라지는 정도이고, 이 둘은 같은 호스트·같은 모델로 한 번 더 돌린 기록이 있어야 가른다.', '')

  push('## 1. 조건', '')
  push('| 항목 | A | B | 같은가 |', '|---|---|---|---|')
  for (const row of conditions) {
    const same = row.same === null ? '견줄 수 없음' : row.same ? '같음' : '**다름**'
    push(`| ${row.label} | ${cell(short(row.a ?? '기록 없음'))} | ${cell(short(row.b ?? '기록 없음'))} | ${same} |`)
  }
  push('')
  if (conditions.some(row => row.key === 'head' && row.same !== true)) {
    push('HEAD가 같다고 확인되지 않아 줄 번호로는 자리를 맞추지 않았다. 인용한 코드 줄이 글자까지 같은 지적만 같은 자리로 묶었다.', '')
  }

  push('## 2. 모듈별 프롬프트와 결과', '')
  push('| 모듈 | 프롬프트 | A 지적 | B 지적 | A 작업 ID | B 작업 ID |', '|---|---|---|---|---|---|')
  const promptWord = prompt => ({ same: '같음', missing: '파일 없음', common: '공통 줄만 다름' }[prompt.status] ?? `**다름** (A에만 ${prompt.ownA.length}줄, B에만 ${prompt.ownB.length}줄)`)
  const count = entry => (entry === undefined ? '안 돎' : entry.status !== 'ok' ? `실패` : entry.findings ?? '?')
  for (const row of promptRows) {
    push(`| ${row.module} | ${promptWord(row.prompt)} | ${count(row.a)} | ${count(row.b)} | ${cell(row.a?.taskId ?? '')} | ${cell(row.b?.taskId ?? '')} |`)
  }
  push('')
  push('작업 ID는 호스트가 그 리뷰어에게 붙인 이름이다. 리뷰어가 어느 파일의 어느 줄을 읽었는지는 이 기록에 없고, 호스트의 세션 기록에서 이 ID로 찾는다.', '')
  const quoteLines = (side, lines) => {
    for (const line of lines.slice(0, 5)) push(`- ${side}에만: \`${cell(line).slice(0, 200).replaceAll('`', "'")}\``)
    if (lines.length > 5) push(`- ${side}에만: … 외 ${lines.length - 5}줄`)
  }
  if (promptCommon.a.length + promptCommon.b.length > 0) {
    push('### 모든 모듈의 프롬프트에 똑같이 달랐던 줄', '')
    quoteLines('A', promptCommon.a)
    quoteLines('B', promptCommon.b)
    push('')
  }
  if (promptsDiffer.length > 0) {
    push('### 그 모듈의 프롬프트에만 달랐던 줄', '')
    for (const row of promptsDiffer) {
      push(`**${row.module}**`, '')
      quoteLines('A', row.prompt.ownA)
      quoteLines('B', row.prompt.ownB)
      push('')
    }
    push('이 모듈들은 두 실행에서 서로 다른 입력을 받았다. 이 모듈의 지적 차이는 입력 차이에서 왔을 수 있다.', '')
  }

  push('## 3. 두 실행이 모두 지적한 자리', '')
  if (match.shared.length === 0) push('없음.', '')
  else {
    push('| 자리 | A | B | 갈린 것 |', '|---|---|---|---|')
    for (const group of match.shared) {
      const split = [group.impactDiffers ? '**영향**' : null, group.rulesDiffer ? '규칙' : null].filter(Boolean).join(', ') || '없음'
      push(`| ${cell(place(group))} | ${cell(group.a.map(label).join(', '))} | ${cell(group.b.map(label).join(', '))} | ${split} |`)
    }
    push('')
    push('영향만 갈리고 규칙이 같은 자리는 같은 결함에 등급을 다르게 매긴 것이다. 여러 번 쌓이면 `00-rule.md`의 「영향도」 목록에서 어느 항목이 두 가지로 읽히는지 볼 수 있다. 규칙도 함께 갈린 자리는 같은 줄에서 서로 다른 결함을 짚었을 수 있으니 본문을 읽고 정한다.', '')
  }

  for (const [name, mine, theirs, other] of [['A', match.onlyA, b, 'B'], ['B', match.onlyB, a, 'A']]) {
    push(`## ${name === 'A' ? 4 : 5}. ${name}만 낸 지적 (${mine.length}건)`, '')
    if (mine.length === 0) { push('없음.', ''); continue }
    push(`| 규칙 | 영향 | 자리 | 제목 | ${other}의 같은 모듈 | ${other}가 같은 규칙으로 낸 다른 자리 |`, '|---|---|---|---|---|---|')
    for (const finding of mine) {
      const peer = theirs.modules.get(finding.module)
      const peerWord = peer === undefined ? '안 돎' : `${peer.status === 'ok' ? `지적 ${peer.findings ?? '?'}건` : '실패'}${peer.taskId ? `, 작업 ID ${peer.taskId}` : ''}`
      const same = finding.sameRuleElsewhere.map(place).join(', ') || '없음'
      push(`| ${finding.ruleId} | ${IMPACT[finding.impact] ?? '?'} | ${cell(place(finding))} | ${cell(finding.title)} | ${finding.module}: ${cell(peerWord)} | ${cell(same)} |`)
    }
    push('')
  }
  push('마지막 칸에 자리가 적힌 지적은 같은 결함을 다른 파일에 적었을 수 있다. 두 지적의 본문을 읽고 정한다 — 이 표는 제목이나 본문으로 잇지 않는다.', '')
  return out.join('\n')
}
