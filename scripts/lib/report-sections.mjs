// 리포트의 판정 · 요약 · 도구 실행 결과 · 미해결 / 후속 확인 — 조립(`assemble-report.mjs`)이 기록에서 쓴다.
//
// 왜 스크립트가 쓰는가: 2.31.7까지 이 네 칸은 오케스트레이터가 틀을 보고 채웠다. 2026-12-21 두 실행은 같은 플러그인으로
// 돌았는데 칸마다 다른 말이 들어갔다 — "반박 후 정책상 유지"(렌더러 집계 줄의 옛 표기)와 "rollout-shadow 정책상
// 관찰용"(내부 단계 이름), "중복 검색이 미완료"(스냅숏은 "기존 구현 검색"), 지침 출처를 "저장소 지침"으로 잘못 적은
// 미해결, 공통 원인 묶음의 수를 그대로 받은 판정. 고칠 때마다 다음 실행에서 다른 칸이 틀렸다 — 같은 사실을 사람이
// 다시 쓰는 자리가 남아 있는 한 그렇다. 그래서 네 칸을 기록(렌더 결과 · 스냅숏 · 도구 결과 · 타임라인)에서 바로 쓴다.
//
// 입력은 모두 이 실행의 파일이다. 조립이 실행 ID와 상세 지적의 해시로 같은 실행 · 같은 렌더인지 먼저 본다.

import { codeSpan, escapeCell, escapeProse, leftAwayText } from '../render-findings.mjs'
import { REUSE_LIMIT_TEXT, reuseLimitLabel } from './reuse-state.mjs'
import { driftChangesText, driftFindingRefs, driftReaders, driftTimingText } from './review-snapshot.mjs'
import { comparisonAnswered, reviewedTarget, reviewedToolFailures, toolCallFailed, toolCallTarget } from './tool-target.mjs'

const short = sha => String(sha ?? '').slice(0, 12)
// 표 칸 안의 code span — GFM 표는 code span 안의 `|`에서도 칸을 가른다. `\|`로 막는다(표 안에서는 `|`로 보인다)
const cellCode = text => codeSpan(text).replace(/\|/g, '\\|')
const number = value => Number(value ?? 0).toLocaleString('en-US')

/** `run.end`의 `verdict` — 판정 첫 줄과 같은 근거로 고른다. */
export function verdictCode({ facts, snapshot }) {
  if (snapshot.status !== 'complete') return 'partial'
  return facts.entries.some(entry => entry.impact === 'high') ? 'blocking' : 'no-high-impact'
}

const STATUS_WORD = { complete: '완료', partial: '부분 완료', failed: '실패' }

/**
 * 반박을 풀어 쓴 말 — 반박의 종류(C-6B)마다 뜻이 다르다. 지울 수 있는 종류의 반박만 「확인된 결함 아님」이다.
 * `location-wrong`은 결함을 인정하고 위치만 다르게 짚은 것, `other`는 분류 밖의 이유로 결함인지 정하지 않은 것이다.
 */
const REBUTTAL_TEXT = {
  'location-wrong': '검증자는 결함을 인정하고 위치만 다르게 짚었다 — 등급은 원 지적의 등급이다',
  other: '검증자의 반박이 분류 밖이다 — 결함인지 정하지 않았고, 등급은 원 지적의 등급이다',
}
const rebuttalText = entry => REBUTTAL_TEXT[entry.rebuttalKind] ?? '검증자가 반박했다(확인된 결함 아님) — 남은 등급은 원 지적의 등급이다'

/** 지적 하나의 상태 — 확신과 교차검증 표기. 리포트의 지적 블록과 같은 말을 쓴다. */
const entryState = (entry, { explain }) => [
  ...(entry.confidence === 'low' ? [explain ? '확신 낮음 — 확인하지 못한 경로가 남았다' : '확신 낮음'] : []),
  ...(entry.crossLabel ? [`교차검증 ${codeSpan(entry.crossLabel)}`] : []),
  // 판정에서만 풀어 쓴다 — 요약 목록은 지적 블록의 표기만 옮긴다
  ...(explain && entry.disposition === 'rejected' ? [rebuttalText(entry)] : []),
].join(' · ')

const entryLine = (entry, { withAnchor }) => {
  const state = entryState(entry, { explain: !withAnchor })
  const where = withAnchor ? (entry.anchor ?? '위치 미확인') : null
  return `- ${entry.severity} ${codeSpan(entry.label)} ${escapeProse(entry.title)}${[where, state].filter(Boolean).length ? ` — ${[where, state].filter(Boolean).join(' · ')}` : ''}`
}

/**
 * 판정. 틀(`report-template.md`)의 「판정 쓰는 법」을 코드로 옮긴 것이다.
 *
 * 공통 원인 묶음은 렌더러가 정의(서로 다른 모듈의 지적 둘 이상)로 거른 것만 쓰고, 높은 영향 지적을 둘 이상 담은 묶음만
 * 판정에 적는다. 2026-12-21 sidiz 판정은 "이 중 3건은 공통 원인 2개에서 나왔다"고 적었는데, 그 두 묶음 중 하나는 지적
 * 1건짜리였다.
 */
/** 바뀐 파일이 리뷰 범위와 겹치는지와 그 파일에 있는 지적 — 판정에 한 문장으로 적는다. */
function driftBrief(snapshot) {
  const detail = snapshot.driftDetail
  if (detail.files === null) return '바뀐 파일은 재지 못했다.'
  if (detail.fileCount === 0) return '파일 내용은 시작 때와 같다.'
  const n = detail.fileCount
  const scope = detail.inScope === null ? `바뀐 파일은 ${n}개이고`
    : detail.inScope.length === n ? `바뀐 파일 ${n}개는 모두 리뷰 범위 안이고`
      : detail.inScope.length === 0 ? `바뀐 파일 ${n}개는 모두 리뷰 범위 밖이고`
        : `바뀐 파일 ${n}개 중 ${detail.inScope.length}개가 리뷰 범위 안이고`
  const refs = driftFindingRefs(snapshot)
  const shown = refs.slice(0, 5)
  const findings = refs.length
    ? `그 파일에 지적 ${refs.length}건이 있다(${shown.join(' · ')}${refs.length > shown.length ? ` 외 ${refs.length - shown.length}건` : ''})`
    : '그 파일에 있는 지적은 없다'
  return `${scope}, ${findings}.`
}

/**
 * 검토 도중 대상이 바뀐 실행의 후속 확인 — 다시 리뷰할 파일과, 바뀐 파일에 있는 지적. 바뀐 파일을 모르면 예전처럼 다시 리뷰하라고만 적는다.
 */
function driftFollowups(snapshot) {
  const detail = snapshot.driftDetail
  if (!detail) return ['검토 도중 대상이 바뀌었다 — 바뀐 뒤의 코드로 다시 리뷰한다.']
  if (detail.files === null) return ['검토 도중 대상이 바뀌었는데 바뀐 파일을 재지 못했다 — 바뀐 뒤의 코드로 다시 리뷰한다.']
  if (detail.fileCount === 0) return []
  // 마지막으로 시작 때와 같았던 단계 끝 뒤에 코드를 읽은 쪽이 없으면 바뀐 코드를 아무도 읽지 않았다(`driftReaders` — 검증자는
  // 검증을 돌린 실행에서만 센다). 단계 끝에 잰 대상이 없으면 모든 쪽을 모른다.
  const { after } = driftReaders(detail)
  const read = detail.checkpoints.length > 0 && after.length === 0
    ? '바뀐 뒤의 코드를 리뷰하지 않았다'
    : `${after.join('와 ')}가 바뀌기 전과 뒤 중 어느 코드를 읽었는지 가를 수 없다`
  const shown = detail.files.slice(0, 5)
  const rest = detail.fileCount - shown.length
  const items = [`검토 도중 바뀐 파일 ${detail.fileCount}개는 ${read} — 그 파일만 다시 리뷰한다: ${shown.map(codeSpan).join(' · ')}${rest > 0 ? ` 외 ${rest}개(\`실행 계획\`)` : ''}.`]
  const refs = driftFindingRefs(snapshot)
  if (refs.length) {
    const listed = refs.slice(0, 5)
    items.push(`바뀐 파일에 있는 지적 ${refs.length}건(${listed.join(' · ')}${refs.length > listed.length ? ` 외 ${refs.length - listed.length}건` : ''})은 바뀐 코드에도 남아 있는지 확인한다.`)
  }
  return items
}

export function verdictSection({ facts, snapshot }) {
  const lines = []
  if (snapshot.status !== 'complete') {
    const counts = snapshot.scope?.counts ?? {}
    lines.push(`\`FAILED orchestration\` — 검토 상태 ${STATUS_WORD[snapshot.status] ?? snapshot.status}: 적용 ${counts.applied ?? 0}개 중 수집 ${counts.ok ?? 0} · \`FAILED\` ${counts.failed ?? 0} · 결과 없음 ${counts.missing ?? 0}. 아래 지적은 모은 결과만 담았다 — 완료된 리뷰가 아니다.`)
  }
  const high = facts.entries.filter(entry => entry.impact === 'high')
  if (high.length) {
    lines.push(`높은 영향 지적 ${high.length}건 — 머지 전에 고치거나 확인한다.`)
    lines.push(...high.map(entry => entryLine(entry, { withAnchor: false })))
    const highLabels = new Set(high.map(entry => entry.label))
    for (const cluster of facts.synthesis?.clusters ?? []) {
      const inCluster = cluster.labels.filter(label => highLabels.has(label))
      if (inCluster.length >= 2) {
        lines.push(`${inCluster.map(codeSpan).join(' · ')}는 공통 원인 묶음 「${escapeProse(cluster.title)}」에 함께 들었다 — 원인이 하나일 수 있다(\`요약\`의 공통 원인 묶음).`)
      }
    }
  } else {
    lines.push('확인한 범위에서 영향이 높은 지적은 없다.')
  }
  // 범위 미확정으로 옮긴 지적은 판정에 들지 않는다(C-6B) — 들지 않았다는 사실은 판정에 적는다. 높은 영향 지적이 옮겨졌는데
  // "영향이 높은 지적은 없다"만 남으면, 검증자가 결론을 못 낸 지적이 없던 것처럼 읽힌다.
  const moved = facts.moved ?? []
  if (moved.length) {
    const movedHigh = moved.filter(entry => entry.impact === 'high').length
    lines.push(`범위 미확정으로 옮긴 지적 ${moved.length}건${movedHigh ? `(높은 영향 ${movedHigh}건)` : ''}은 이 판정에 들지 않는다 — 검증자가 더 봐야 한다고 남겼다. \`미해결 / 후속 확인\`에서 확인한다.`)
  }
  // 끝에 되돌아왔어도 단계 끝에 바뀌어 있었으면(`drift`는 비고 `driftDetail`만 있다) 적는다(PR #127 리뷰)
  if (snapshot.driftDetail) {
    // 언제 바뀌었는지와 바뀐 파일 수를 적는다(2026-12-22 storage-mesh-sort 실행). 파일 목록은 실행 계획에 있다.
    const detail = snapshot.driftDetail
    const listed = detail.files !== null && detail.fileCount > 0
    lines.push(`검토 도중 대상이 바뀌었다 — ${driftChangesText(snapshot)}. ${driftTimingText(detail)} ${driftBrief(snapshot)}${listed ? ' 바뀐 파일 목록은 `실행 계획`에 있다.' : ''}`)
  } else if (snapshot.drift?.length) {
    lines.push(`검토 도중 대상이 바뀌었다 — ${snapshot.drift.map(entry => `${entry.field} ${codeSpan(short(entry.recorded))} → ${codeSpan(short(entry.current))}`).join(' · ')}. 이 판정은 한 시점의 코드에 대한 것이 아니다.`)
  }
  if (snapshot.target?.outside?.files) {
    lines.push(`검토하지 않은 변경 파일 ${snapshot.target.outside.files}개는 이 판정에 들지 않는다 — \`실행 계획\`의 「검토 안 함」.`)
  }
  return lines.join('\n')
}

const PASS_STATE = { ran: '실행', skipped: '`SKIPPED`', 'not-collected': '결과 없음' }

/**
 * 요약 — 지적 목록, 차단 후보 집계, 패스 표.
 *
 * 패스 표의 첫 행은 주 리뷰 패스다(full은 번호 모듈, fast는 압축 규칙 리뷰어). 수는 스냅숏(`scope.modules`)에서,
 * 특수 패스 행은 렌더러가 그 패스 자리에 그린 상태(`passStates`)에서 옮긴다.
 */
export function summarySection({ facts, snapshot }) {
  const order = { '🔴': 0, '🟡': 1, '🔵': 2 }
  const entries = [...facts.entries].sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3))
  const away = { moved: facts.moved?.length ?? 0, removed: (facts.removals?.high?.length ?? 0) + (facts.removals?.lowCount ?? 0) }
  const lines = entries.length ? entries.map(entry => entryLine(entry, { withAnchor: true }))
    : [away.moved || away.removed ? leftAwayText(away).replace('이 모듈의 지적', '리뷰어가 낸 지적') : '지적 없음.']
  if (facts.blockingLine) lines.push('', `**높은 영향의 차단 후보** — ${facts.blockingLine}.`)

  const modules = snapshot.scope?.modules ?? []
  const primary = modules.filter(module => module.kind === 'module' || module.kind === 'digest')
  const count = state => primary.filter(module => module.state === state).length
  const notRun = primary.filter(module => module.state === 'skipped' || module.state === 'unknown')
  const applied = primary.length - notRun.length
  const fast = primary.some(module => module.kind === 'digest')
  const primaryCount = fast ? facts.entries.length : facts.entries.filter(entry => entry.group === 'module').length
  const primaryState = `적용 ${applied}개 · 수집 ${count('ok')} · \`FAILED\` ${count('failed')} · 결과 없음 ${count('missing')}`
  const primaryReason = notRun.length
    ? notRun.map(module => `${module.state === 'skipped' ? '`SKIPPED`' : '`UNKNOWN`'} ${codeSpan(module.name)} — ${module.reason ? escapeCell(module.reason) : '사유가 기록되지 않았다'}`).join(' · ')
    : fast ? '압축 규칙(`fast.md`) · 공통 규칙 · 정확성 기준을 한 패스에서 봤다' : ''
  const rows = [
    `| ${fast ? '`fast` 리뷰어' : '번호 모듈'} | ${primaryState} | ${primaryCount} | ${primaryReason} |`,
    ...(facts.passStates ?? []).map(pass => `| ${escapeCell(pass.title)} | ${PASS_STATE[pass.state] ?? pass.state} | ${pass.state === 'ran' ? pass.count : '—'} | ${pass.state === 'skipped' ? pass.reason : pass.state === 'not-collected' ? '수집된 결과 파일이 없다 — 지적 0건과 다르다' : pass.count ? '' : pass.left ? leftAwayText(pass.left) : '지적 없음'} |`),
  ]
  lines.push('', '| 패스 | 상태 | 지적 수 | 사유 |', '|---|---|---:|---|', ...rows)
  return lines.join('\n')
}

const SKIP_REASON = {
  'user-request': '사용자가 돌리지 말라고 했다',
  'no-script': '패키지에 그 스크립트가 없다',
  'deps-missing': '의존성이 설치되지 않았다',
  'no-package-root': '도구를 돌릴 패키지 폴더를 정하지 못했다',
}
export const UNCOMPARED_REASON = {
  'untracked-only': '실패한 자리가 모두 저장소가 추적하지 않는 파일이다',
  'prep-stage': '도구가 본체에 닿기 전 준비 단계에서 멈췄다',
  'rerun-passed': '시간 초과로 실패한 파일만 다시 돌려 통과했다',
  'no-comparison-tree': '비교할 트리를 만들지 못했다',
  'user-request': '사용자가 비교하지 말라고 했다',
  instructions: '지침 파일이 비교할 트리를 만드는 일을 막았다',
}

/**
 * 비교하지 않은 이유 중 실패로 세지 않는 것(`steps/tool-results.md`) — 추적하지 않는 파일만의 실패는 이 변경 · 저장소와
 * 무관하고, 시간 초과로 실패한 파일만 다시 돌려 통과했으면 부하로 난 시간 초과다. 둘 다 baseline을 재지 못한 것이 아니다.
 */
const UNCOMPARED_HEAD = {
  'untracked-only': '비교하지 않음(이 변경 · 저장소와 무관)',
  'rerun-passed': '실패로 세지 않음',
}

/**
 * 도구 전체가 시간 상한에 멈춘 호출은 실패한 파일만 다시 돌려 통과했거나 추적하지 않는 파일만 실패했어도 통과가 아니다 — 끝나지
 * 않은 나머지의 결과가 없다.
 * 테스트 하나의 시간 초과(`failures.timedOutFiles`)와 다르다(2026-12-24 실행).
 */
const STOPPED_TEXT = {
  'untracked-only': '멈추기 전에 나온 실패는 모두 저장소가 추적하지 않는 파일이고 나머지 결과는 없다',
  'rerun-passed': '다시 돌려 통과한 것은 실패한 파일뿐이고 나머지 결과는 없다',
}
const uncomparedText = (call, code) => (call.timedOut && STOPPED_TEXT[code]
  ? `통과로 세지 않음 — 도구 전체가 시간 상한에 멈췄다. ${STOPPED_TEXT[code]}`
  : `${UNCOMPARED_HEAD[code] ?? 'baseline 미측정'} — ${UNCOMPARED_REASON[code] ?? codeSpan(code)}`)

/** 도구 출력의 건수(`review-tool.mjs`의 `summary`)를 한 문장으로. 표 칸에 넣을 때는 `escape`로 `escapeCell`을 준다. */
function resultText(call, escape = escapeProse) {
  if (call.spawnError) return `띄우지 못했다 — ${escape(call.spawnError)}`
  if (call.timedOut) return '시간 초과로 멈췄다'
  const summary = call.summary
  const passed = call.exit === 0
  const unhandled = summary?.errors ? ` · 처리되지 않은 오류 ${number(summary.errors)}건` : ''
  if (summary?.kind === 'vitest' || summary?.kind === 'jest') {
    const files = summary.files?.total !== undefined ? `테스트 파일 ${number(summary.files.total)}개` : null
    const tests = summary.tests?.total !== undefined ? `테스트 ${number(summary.tests.total)}개` : null
    const scope = [files, tests].filter(Boolean).join(' · ')
    if (passed) return `통과 — ${scope}${summary.tests?.skipped ? `(건너뜀 ${number(summary.tests.skipped)})` : ''}${unhandled}`
    return `실패 — ${scope} 중 실패한 테스트 ${number(summary.tests?.failed ?? 0)}건 · 실패한 테스트 파일 ${number(summary.files?.failed ?? 0)}개${unhandled}`
  }
  if (summary?.kind === 'eslint') return `${passed ? '통과' : '실패'} — 문제 ${number(summary.problems)}건(오류 ${number(summary.errors)} · 경고 ${number(summary.warnings)})`
  if (summary?.kind === 'tsc') return `${passed ? '통과' : '실패'} — 타입 오류 ${number(summary.errors)}건`
  return passed ? '통과' : '실패 — 출력에서 건수를 읽지 못했다'
}

const pathList = paths => paths.map(codeSpan).join(', ')

/** 실패한 호출 하나의 실패 자리 — `failures`(`lib/tool-failures.mjs`)의 무리를 그대로. */
function failurePlaces(call) {
  const failures = call.failures
  if (!failures) return '실패 자리를 가르지 않았다(실패 위치를 읽지 않는 도구다) — 로그를 본다'
  if (!failures.parsed) return '실패한 파일을 출력에서 가려내지 못했다 — 로그를 직접 본다'
  const errorsOf = new Map((failures.unhandledFiles ?? []).map(one => [one.path, one.errors]))
  const withErrors = paths => paths.map(path => `${codeSpan(path)}${errorsOf.has(path) ? `(처리되지 않은 오류 ${errorsOf.get(path)}건)` : ''}`).join(', ')
  const groups = [
    failures.inChange?.length ? `이 변경이 바꾼 파일: ${withErrors(failures.inChange)}` : null,
    failures.outsideChange?.length ? `이 변경이 바꾸지 않은 파일(바꾼 코드를 쓰는 파일일 수 있다): ${withErrors(failures.outsideChange)}` : null,
    failures.untracked?.length ? `저장소가 추적하지 않는 파일: ${withErrors(failures.untracked)}` : null,
    failures.unlocated?.length ? `경로를 파일 하나로 정하지 못함: ${pathList(failures.unlocated)}` : null,
    failures.timedOutFiles?.length ? `시간 초과: ${pathList(failures.timedOutFiles)}` : null,
  ].filter(Boolean)
  return groups.length ? groups.join(' · ') : '실패한 파일이 출력에 없다 — 로그를 본다'
}

const toolCalls = tools => (Array.isArray(tools?.done) ? tools.done : []).filter(call => call?.name !== 'reuse-search')

const worktreeText = worktree => (worktree === 'clean' ? 'clean' : '커밋하지 않은 변경 있음')
/** 두 대상(`head` · `worktree`)의 차이 — 다른 부분만 적는다. */
const targetChange = (from, to) => [
  from.head !== to.head ? `HEAD ${codeSpan(short(from.head))} → ${codeSpan(short(to.head))}` : null,
  from.worktree !== to.worktree ? `작업 트리 ${worktreeText(from.worktree)} → ${worktreeText(to.worktree)}` : null,
].filter(Boolean).join(' · ')

/**
 * 도구가 잰 대상이 리뷰 대상(`run.start`의 `head` · `worktree`)인가. `review-tool.mjs`가 시작할 때(`treeSha` · `worktree`)와
 * 끝날 때(`changedDuringRun` · `remeasureFailed`) 잰 값으로 가른다. 실패 비교 판정과 같은 함수(`toolCallTarget`)다.
 *
 * 2026-12-22 storage-mesh-sort 실행은 test가 도는 동안 같은 worktree에 커밋이 들어갔는데, 비교 호출이 아니면 모두
 * 「리뷰 대상」으로 적던 표가 그 결과를 리뷰 대상의 것으로 적었다. 끝난 뒤 대상을 재지 못한 호출도 「리뷰 대상」으로
 * 적었다(PR #127 리뷰).
 */
function treeOf(call, reviewed) {
  const where = toolCallTarget(call, reviewed)
  const note = { changed: '도는 동안 바뀜', unmeasured: '끝난 뒤 재지 못함' }[where]
  if (call.compares) return { label: `비교 — ${codeSpan(call.tree)}${note ? ` · ${note}` : ''}`, where }
  const began = { head: call.treeSha, worktree: call.worktree ?? reviewed?.worktree }
  if (where === 'other') return { label: '리뷰 대상 아님', where, other: targetChange(reviewed, began) }
  if (where === 'changed') return { label: note, where, changed: targetChange(began, call.changedDuringRun) }
  if (where === 'unmeasured') return { label: note, where }
  return { label: '리뷰 대상', where }
}
/** 비교 아닌 호출 가운데 리뷰 대상의 결과로 세지 않는 것과 그 까닭. */
const offTargetCalls = (calls, reviewed) => calls
  .filter(call => !call.compares)
  .map(call => ({ call, tree: treeOf(call, reviewed) }))
  .filter(({ tree }) => tree.where !== 'same')
/**
 * 결과를 받지 못한 호출 — 기다린 시간 안에 끝나지 않았거나(`running`) 끝을 남기지 못하고 사라졌다(`lost`). 다시 돌린
 * 호출이 대신한 것(`replacedBy`)은 빼고, 대신한 호출의 결과가 그 자리를 채운다. 이 호출들을 빼고 쓰면 돈 도구가
 * 「실행하지 않음」으로 읽힌다.
 */
const unreceivedCalls = tools => [
  ...(Array.isArray(tools?.running) ? tools.running : []).map(call => ({ ...call, why: '기다린 시간 안에 끝나지 않았다' })),
  ...(Array.isArray(tools?.lost) ? tools.lost : []).filter(call => !call?.replacedBy).map(call => ({ ...call, why: `돌지 않았다${call.reason ? ` — ${call.reason}` : ''}` })),
].filter(call => call?.name !== 'reuse-search')

/**
 * 도구 실행 결과. 도구 결과(`review-tool.mjs --wait`가 쓴 tools.json)와 기록의 `tool.skipped` · `tool.uncompared`만 쓴다.
 * 비교하지 않은 이유의 출처(지침 파일 경로)도 기록에 남은 값 그대로다 — 2026-12-21 sidiz 리포트는 전역 지침을 "저장소
 * 지침"이라고 적었다.
 */
export function toolsSection({ tools, events, run, workflow }) {
  const calls = toolCalls(tools)
  const unreceived = unreceivedCalls(tools)
  const skipped = events.filter(event => event?.phase === 'tool.skipped')
  const uncompared = events.filter(event => event?.phase === 'tool.uncompared')
  const reviewed = reviewedTarget(events, calls)
  if (!calls.length && !unreceived.length && !skipped.length) {
    return workflow === 'fast'
      ? '실행하지 않음 — fast 기본값(lint · typecheck · test를 돌리지 않는다).'
      : '실행하지 않음 — 기록에 도구 실행도, 건너뛴 이유(`tool.skipped`)도 없다.'
  }
  const lines = []
  if (calls.length) {
    lines.push('| 도구 | 명령 | 폴더 | 트리 | 종료 코드 | 시간 | 결과 |', '|---|---|---|---|---:|---:|---|')
    for (const call of calls) {
      lines.push(`| ${cellCode(call.name)} | ${cellCode(call.command)} | ${cellCode(call.packageRoot ?? '.')} | ${treeOf(call, reviewed).label} | ${call.exit ?? '—'} | ${call.durationSec ?? '—'}초 | ${resultText(call, escapeCell)} |`)
    }
    const offTarget = offTargetCalls(calls, reviewed)
    if (offTarget.length) {
      lines.push('', ...offTarget.map(({ call, tree }) => {
        const who = `${codeSpan(call.name)}(호출 ${codeSpan(call.callId)})`
        if (tree.where === 'changed') return `- ${who}가 도는 동안 대상이 바뀌었다(시작 → 끝: ${tree.changed}). 어느 코드에서 잰 결과인지 정할 수 없어 리뷰 대상의 결과로 세지 않는다.`
        if (tree.where === 'unmeasured') return `- ${who}는 끝난 뒤 대상을 다시 재지 못했다 — 도는 동안 대상이 바뀌었는지 알 수 없어 리뷰 대상의 결과로 세지 않는다.`
        return `- ${who}는 리뷰 대상과 다른 트리에서 돌았다(리뷰 대상 → 이 도구: ${tree.other}). 리뷰 대상의 결과가 아니다.`
      }))
    }
  }
  for (const call of calls.filter(one => !one.compares && toolCallFailed(one))) {
    const head = `${codeSpan(call.name)} 실패(호출 ${codeSpan(call.callId)})`
    lines.push('', `- ${head}의 자리 — ${failurePlaces(call)}. 로그: ${codeSpan(`.timing/${String(call.log ?? '').split(/[\\/]/).pop()}`)}`)
    for (const comparison of calls.filter(one => one.compares === call.callId)) {
      const where = toolCallTarget(comparison, reviewed)
      const unsettled = { changed: '도는 동안 비교 트리가 바뀌어 비교로 세지 않는다', unmeasured: '끝난 뒤 비교 트리를 재지 못해 비교로 세지 않는다' }[where]
      lines.push(`  - baseline 비교: ${codeSpan(comparison.tree)} 트리에서 종료 코드 ${comparison.exit} — ${unsettled ?? resultText(comparison)}`)
    }
    for (const reason of uncompared.filter(event => event.callId === call.callId)) {
      const source = reason.source ? ` (지침 파일 ${codeSpan(reason.source)})` : ''
      lines.push(`  - ${uncomparedText(call, reason.reasonCode)}${source}: ${escapeProse(reason.reason ?? '')}`)
    }
  }
  if (unreceived.length) {
    lines.push('', ...unreceived.map(call => `- ${codeSpan(call.name)}(호출 ${codeSpan(call.callId)}): 결과를 받지 못했다 — ${escapeProse(call.why)}. 통과로도 실패로도 세지 않는다`))
  }
  if (skipped.length) {
    lines.push('', ...skipped.map(event => `- ${codeSpan(event.name)}: 실행하지 않음 — ${SKIP_REASON[event.reasonCode] ?? codeSpan(event.reasonCode)}${event.reason ? `: ${escapeProse(event.reason)}` : ''}`))
  }
  lines.push('', `출처: \`review-tool.mjs --wait\`가 쓴 ${codeSpan(`.timing/${run}.tools.json`)}과 기록의 \`tool.skipped\` · \`tool.uncompared\`.`)
  return lines.join('\n')
}

/**
 * 기존 구현 검색이 다 끝나지 않았을 때의 후속 확인. 검색 결과는 `05` 리뷰어만 받는다 — 그래서 결과가 모자라면 영향을
 * 받는 것은 `05`의 중복 구현 판단이다. 2026-12-21 두 리포트는 이를 "중복 검색 미완료", "중복 구현 판단은 해당 대상의
 * 검색을 끝내고 다시 확인한다"처럼 서로 다르게 적었다.
 */
function reuseFollowup(reuse) {
  if (!reuse) return null
  const consequence = '검색 결과는 `05` 리뷰어만 받는다 — `05`의 중복 구현 판단이 영향을 받는다'
  if (reuse.state === 'done' && reuse.status === 'failed') return `기존 구현 검색이 실패했다 — ${consequence}: 검색 근거 없이 리뷰했다. 검색이 남긴 사유를 고친 뒤 다시 리뷰한다.`
  if (reuse.state !== 'done') return `기존 구현 검색이 ${reuse.started ? '끝나지 않았다' : '돌지 않았다'} — ${consequence}: 검색 근거 없이 리뷰했다.`
  if (reuse.givenTo05 === false) return `기존 구현 검색은 끝났지만 \`05\`가 그 결과보다 먼저 돌았다 — \`05\`의 중복 구현 판단은 검색 근거 없이 나왔다.`
  if (reuse.status !== 'partial') return null
  // 부분 완료인 검색의 대상은 셋으로 갈린다 — 상한에 닿은 대상, 상한에 닿지 않고 검색 일부가 오류로 끝난 대상, 검색이 한
  // 번도 끝나지 않은 실패 대상. 모두 "상한에 닿았다"고 적던 때에는 실패 대상만 있는 검색도 "0개가 상한에 닿았다"가 됐다(PR #126 리뷰).
  const targets = reuse.targets ?? {}
  const by = reuse.partialBy
  const total = Object.values(targets).reduce((sum, value) => sum + value, 0)
  const parts = []
  const effects = []
  // 상한마다 닿은 대상 수 — 상한 값은 이름 옆 괄호에 둔다. 「대상별 후보 상한 8개」라고 쓰던 때에는 닿은 대상 수가 상한 값처럼
  // 읽혔다(2026-12-22 실행 — 상한은 대상마다 5개였다).
  let limitDetail = ''
  if (targets.partial && by && typeof by.limited === 'number') {
    const reachedKeys = REUSE_LIMIT_TEXT.filter(([key]) => by[key]).map(([key]) => key)
    if (by.limited && reachedKeys.length) {
      limitDetail = ` 상한마다 닿은 대상: ${reachedKeys.map(key => `${reuseLimitLabel(key, reuse.limits)}에 ${by[key]}개`).join(' · ')}${reachedKeys.length > 1 ? ' — 한 대상이 여러 상한에 닿을 수 있다' : ''}.`
    }
    if (by.limited) {
      parts.push(`${by.limited}개가 상한에 닿았다${by.limitedWithErrors ? `(그중 ${by.limitedWithErrors}개는 검색 일부도 오류로 끝났다)` : ''}`)
      // 원문 길이만 잘린 대상은 상한으로 생략한 후보가 없다 — 그 대상까지 "후보를 보지 못했다"고 하면 틀린다. 후보를 덜 받게 하는
      // 상한(원문 길이 밖)에 닿은 대상이 없으면 상한으로 생략한 후보는 없다. 오류로 놓친 후보는 아래에서 따로 적는다(PR #127 리뷰)
      const omitting = REUSE_LIMIT_TEXT.some(([key]) => key !== 'quote' && by[key])
      effects.push(by.quoteOnly === by.limited
        ? '상한에 닿은 대상은 후보를 다 받았고 일부 원문만 잘렸다'
        : !omitting ? '상한으로 생략한 후보는 없고 일부 원문만 잘렸다'
          : `상한으로 생략된 후보는 보지 못했다${by.quoteOnly ? `(원문만 잘린 대상 ${by.quoteOnly}개는 후보를 다 받았다)` : ''}`)
    }
    if (by.errorsOnly) parts.push(`${by.errorsOnly}개는 상한이 아니라 검색 일부가 오류로 끝났다`)
    if (by.errorsOnly || by.limitedWithErrors) effects.push('오류로 끝난 검색이 찾았을 후보는 보지 못했다')
  } else if (targets.partial) {
    // 대상별 내역(`partialBy.limited`)이 없는 스냅숏(2.31.9 이전) — 상한에 닿은 대상과 오류로 끝난 대상을 가를 근거가 없다
    const detail = by ? REUSE_LIMIT_TEXT.filter(([key]) => by[key]).map(([key, text]) => `${text}에 닿은 대상이 ${by[key]}개 있다`).join(' · ') : ''
    parts.push(`${targets.partial}개는 일부만 검색했다(${detail ? `${detail} — ` : ''}상한과 오류를 가른 내역이 없는 예전 기록이다)`)
    effects.push('일부만 검색한 대상의 후보는 다 보지 못했을 수 있다')
  }
  if (targets.failed) {
    parts.push(`${targets.failed}개는 검색하지 못했다(git 검색이 한 번도 끝나지 않았다 — 상한이 아니다)`)
    effects.push('검색하지 못한 대상은 후보 없이 리뷰했다')
  }
  return `기존 구현 검색이 부분 완료다 — 대상 ${total}개 중 ${parts.join(', ')}.${limitDetail} ${consequence}: ${effects.join(' · ')}. ${missedTargetsText(reuse.missed)}`
}

const MISSED_CAUSE_TEXT = { failed: '검색하지 못했다', error: '검색 일부가 오류로 끝났다' }

/** 후보를 다 받지 못한 대상의 위치 — 스냅숏이 싣지 않은 예전 기록이면 예전 문장을 쓴다. */
function missedTargetsText(missed) {
  if (!missed?.targets?.length) return '그 대상들의 기존 구현은 따로 확인한다.'
  const shown = missed.targets.slice(0, 5).map(target => {
    const lines = target.startLine === target.endLine ? `${target.startLine}` : `${target.startLine}-${target.endLine}`
    const why = target.cause === 'limit' ? (target.omittedCandidates ? `생략한 후보 ${target.omittedCandidates.toLocaleString('en-US')}개` : '상한에 닿았다') : MISSED_CAUSE_TEXT[target.cause]
    return `${codeSpan(`${target.path}:${lines}`)}(${why})`
  })
  const rest = missed.count - shown.length
  return `후보를 다 받지 못한 대상 ${missed.count}개: ${shown.join(' · ')}${rest > 0 ? ` 외 ${rest}개` : ''} — 이 자리의 기존 구현은 따로 확인한다.`
}

/**
 * 미해결 / 후속 확인. 리포트의 다른 자리가 "다시 봐야 한다"고 말한 것을 모두 옮긴다(틀의 「쓰는 법」 5). 이 모두가
 * 없을 때만 `없음`이다.
 */
export function followupsSection({ facts, snapshot, tools, events }) {
  const items = []
  const counts = snapshot.scope?.counts ?? {}
  if (snapshot.status !== 'complete') {
    const lost = (snapshot.scope?.modules ?? []).filter(module => module.state === 'failed' || module.state === 'missing').map(module => codeSpan(module.name))
    items.push(`결과를 모으지 못한 모듈 ${counts.failed + counts.missing}개(${lost.join(', ')}) — \`review-tasks.mjs resume\`으로 다시 띄우고 리포트를 다시 조립한다.`)
  }
  if (snapshot.dispatch?.halted) items.push('디스패치가 상한에서 멈췄다 — 띄우지 못한 모듈과 검증 작업은 검토하지 않은 범위다. 더 돌리려면 `review-tasks.mjs resume`으로 이어 간다.')
  for (const question of snapshot.openQuestions ?? []) {
    const where = question.location && question.location.kind !== 'unverified' && question.location.path
      ? ` · ${codeSpan(`${question.location.path}${question.location.line ? `:${question.location.line}` : ''}`)}` : ''
    items.push(`${codeSpan(question.source)}${where} · ${escapeProse(question.title ?? '')} — 추가 확인 이유: ${escapeProse(question.reason ?? '')}`)
  }
  // 범위 미확정으로 옮긴 지적은 이 자리가 유일한 자리다 — 상세 지적의 블록처럼 출처 패스 · 위치 · 본문 · 근거를 함께 싣는다
  for (const moved of facts.moved ?? []) {
    const detail = [
      ...(moved.sources?.length ? [`출처 패스: ${moved.sources.map(escapeProse).join(', ')}`] : []),
      ...(moved.locationText ? [moved.locationText] : []),
      ...(moved.body ? [`본문: ${escapeProse(moved.body)}`] : []),
      ...(moved.evidence ? [`근거: ${escapeProse(moved.evidence)}`] : []),
    ]
    items.push(`${codeSpan(moved.label)} ${escapeProse(moved.title)}${moved.anchor ? ` · ${moved.anchor}` : ''} — 교차검증 \`범위 미확정\`: 검증자가 더 봐야 할 것으로 남겼다(${moved.reason ? escapeProse(moved.reason) : '사유 없음'}). 상세 지적에서 뺐다.${detail.map(line => `\n  ${line}`).join('')}`)
  }
  for (const removed of facts.removals?.high ?? []) {
    items.push(`반박돼 상세 지적에서 지운 높은 영향 지적: ${codeSpan(removed.ruleId)}${removed.path ? ` (${codeSpan(removed.path)})` : ''} — 반박 종류 ${codeSpan(removed.rebuttalKind ?? '미상')}. 지운 판단이 맞는지 확인한다.`)
  }
  if (facts.removals?.lowCount) items.push(`반박돼 상세 지적에서 지운 영향 낮음 지적 ${facts.removals.lowCount}건(건별 내역 없음).`)
  const synthesis = facts.synthesis
  if (synthesis && synthesis.state !== 'not-applicable' && synthesis.state !== 'ok') {
    const why = { missing: '종합 결과(`synthesis.json`)가 없다', unreadable: `종합 결과를 ${synthesis.problem ?? '읽지 못했다'}`, 'no-clusters-list': '종합 결과에 `clusters` 목록이 없다' }[synthesis.state]
    items.push(`공통 원인 묶음을 만들지 못했다 — ${why}. 지적끼리의 관계는 묶지 않았다.`)
  }
  const reuse = reuseFollowup(snapshot.reuse)
  if (reuse) items.push(reuse)
  // 이전 리뷰와 비교했으면(C-13) 재확인 필요는 해결이 아니다 — 스냅숏이 그린 표의 수를 그대로 옮긴다
  const comparison = snapshot.comparison
  if (comparison?.counts?.recheck) items.push(`이전 리뷰의 지적 ${comparison.counts.recheck}개가 재확인 필요다 — 해결로 세지 않는다. 이유는 \`실행 계획\`의 「이전 리뷰와 비교」 표에 있다. 그 지적은 지금 코드에서 다시 확인한다.`)
  if (comparison?.current?.recheck) items.push(`이번 지적 ${comparison.current.recheck}개는 이전 리뷰의 지적과 같은 결함인지 확인하지 못했다(재확인 필요) — \`실행 계획\`의 「이전 리뷰와 비교」.`)
  const target = snapshot.target ?? {}
  if (target.baseAhead > 0 && target.baseOverlapCount > 0) {
    items.push(`base ${codeSpan(target.base)}이 merge-base 뒤로 ${target.baseAhead}커밋 앞서 있고 이 브랜치와 같은 파일 ${target.baseOverlapCount}개를 바꿨다 — base를 따라잡은(rebase) 뒤 겹친 파일을 다시 리뷰하고 도구를 다시 돌린다.`)
  }
  if (snapshot.drift?.length || snapshot.driftDetail) items.push(...driftFollowups(snapshot))
  if (target.outside?.files) {
    items.push(`검토하지 않은 변경 파일 ${target.outside.files}개(React 규칙이 다루지 않는 언어) — 이 리뷰의 판정에 들지 않았다. 그 변경은 해당 언어의 리뷰로 따로 확인한다.`)
  }
  const calls = toolCalls(tools)
  const reviewed = reviewedTarget(events, calls)
  for (const { call, tree } of offTargetCalls(calls, reviewed)) {
    const why = {
      changed: '도는 동안 대상이 바뀌어 어느 코드의 결과인지 정할 수 없다',
      unmeasured: '끝난 뒤 대상을 다시 재지 못해 어느 코드의 결과인지 정할 수 없다',
      other: '리뷰 대상과 다른 트리에서 돌았다',
    }[tree.where]
    items.push(`${codeSpan(call.name)}(호출 ${codeSpan(call.callId)})는 ${why} — 같은 명령${call.command ? `(${codeSpan(call.command)})` : ''}을 지금 코드에서 다시 돌려 확인한다.`)
  }
  for (const call of unreceivedCalls(tools)) {
    items.push(`${codeSpan(call.name)}(호출 ${codeSpan(call.callId)})의 결과를 받지 못했다(${escapeProse(call.why)}) — 같은 명령${call.command ? `(${codeSpan(call.command)})` : ''}을 \`--detach\` 없이 다시 돌려 결과를 확인한다.`)
  }
  const uncompared = events.filter(event => event?.phase === 'tool.uncompared')
  // 실패마다 다시 잴 방법을 C-6의 비교 규칙대로 고른다. 어느 실패를 남기고 어느 비교를 세는지는 `flow-steps.mjs`의
  // `failedToolsNotCompared`와 같은 함수(`reviewedToolFailures`)가 정한다 — 같은 명령을 리뷰 대상에서 다시 돌려 통과한
  // 실패는 남기지 않고, 도는 동안 대상이 바뀐 재실행 · 비교는 세지 않는다(PR #127 리뷰).
  // merge-base나 base 끝에서 쟀으면 풀렸다. 합친 트리에서 통과했으면 rebase 뒤 다시 잰다. 합친 트리에서도 실패했으면
  // baseline은 merge-base가 아니라 base 끝이다. 비교하지 않았으면 이유마다 다르다 — 추적하지 않는 파일만의 실패와 다시
  // 돌려 통과한 시간 초과는 실패로 세지 않으므로 다시 잴 것이 없다. 이유를 가리지 않고 모두 "merge-base에서 다시
  // 돌린다"고 적던 때에는 이 두 경우와 합친 트리의 실패에서 계약과 다른 일을 시켰다(PR #126 리뷰).
  for (const failure of reviewedToolFailures(calls, reviewed)) {
    const call = failure.call
    const codes = new Set(uncompared.filter(event => event.callId === call.callId).map(event => event.reasonCode))
    const on = tree => failure.comparisons.filter(one => one.tree === tree)
    const folder = codeSpan(call.packageRoot ?? '.')
    const shaky = failure.unsettledComparisons.map(one => codeSpan(one.callId)).join(' · ')
    const unreadable = failure.unreadable.map(one => codeSpan(one.callId)).join(' · ')
    const again = `merge-base ${codeSpan(short(snapshot.target?.mergeBase))}를 꺼낸 트리의 같은 폴더(${folder})에서 같은 명령(${codeSpan(call.command)})을 다시 돌려 이 변경이 만든 실패인지 가린다.`
    if (call.timedOut) items.push(`${codeSpan(call.name)}가 ${call.durationSec ?? '—'}초에 시간 상한으로 멈췄다 — 끝나지 않은 나머지 결과는 없다. 상한을 늘려(\`review-tool.mjs --timeout\`) 같은 폴더(${folder})에서 같은 명령(${codeSpan(call.command)})을 다시 돌려 확인한다.`)
    if (on('merged').some(one => one.exit === 0)) {
      items.push(`${codeSpan(call.name)} 실패가 base에 합친 트리에서는 사라졌다 — rebase 뒤 다시 잰다.`)
    } else if (comparisonAnswered(failure.comparisons)) {
      // 비교로 답이 나왔다 — 도구 실행 결과의 비교 줄이 그 답이다
    } else if (on('merged').length) {
      items.push(`${codeSpan(call.name)} 실패가 base에 합친 트리에서도 남았다 — 이 변경이 만든 실패인지는 base 끝${snapshot.target?.baseHead ? `(${codeSpan(short(snapshot.target.baseHead))})` : ''}을 꺼낸 트리의 같은 폴더(${folder})에서 같은 명령(${codeSpan(call.command)})을 돌려 가린다. 이때의 baseline은 merge-base가 아니라 base 끝이다.`)
    } else if (codes.has('rerun-passed') || codes.has('untracked-only')) {
      // 실패로 세지 않는다(`steps/tool-results.md`) — 다시 잴 것이 없다. 도구 실행 결과가 그 이유를 적는다
    } else if (codes.has('prep-stage')) {
      items.push(`${codeSpan(call.name)}가 준비 단계에서 멈췄다 — \`도구 실행 결과\`의 복구 안내대로 고친 뒤 같은 명령(${codeSpan(call.command)}, 폴더 ${folder})을 다시 돌린다.`)
    } else if (shaky) {
      items.push(`${codeSpan(call.name)} 실패의 비교(호출 ${shaky})는 도는 동안 비교 트리가 바뀌었거나 끝난 뒤 재지 못해 비교로 세지 않았다 — ${again}`)
    } else if (unreadable) {
      items.push(`${codeSpan(call.name)} 실패의 비교(호출 ${unreadable})는 어느 트리에서 어떤 코드로 끝났는지 결과에 없어 비교로 세지 않았다 — ${again}`)
    } else {
      items.push(`${codeSpan(call.name)} 실패를 baseline과 비교하지 않았다 — merge-base ${codeSpan(short(snapshot.target?.mergeBase))}를 꺼낸 트리의 같은 폴더(${folder})에서 같은 명령(${codeSpan(call.command)})을 돌려 이 변경이 만든 실패인지 가린다.`)
    }
    if (call.failures && !call.failures.parsed) items.push(`${codeSpan(call.name)}의 실패 자리를 출력에서 가려내지 못했다 — 로그(${codeSpan(`.timing/${String(call.log ?? '').split(/[\\/]/).pop()}`)})를 직접 읽어 확인한다.`)
  }
  return items.length ? items.map(item => `- ${item}`).join('\n') : '없음'
}

/** 네 칸과 `run.end`의 `verdict`. */
export function reportSections({ facts, snapshot, tools, events, run }) {
  return {
    verdict: verdictSection({ facts, snapshot }),
    summary: summarySection({ facts, snapshot }),
    tools: toolsSection({ tools, events, run, workflow: facts.workflow }),
    followups: followupsSection({ facts, snapshot, tools, events }),
    verdictCode: verdictCode({ facts, snapshot }),
  }
}
