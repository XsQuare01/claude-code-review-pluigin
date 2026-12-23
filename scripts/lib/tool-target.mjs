// 도구 호출이 잰 대상 — 리뷰 대상에서 돌았는지, 도는 동안 대상이 바뀌었는지. 실패 비교 판정(`flow-steps.mjs`의
// `failedToolsNotCompared`)과 리포트의 도구 표 · 후속 확인(`report-sections.mjs`)이 이 모듈의 같은 함수로 가른다.
//
// 왜 한 곳인가: 2.31.10은 도구 표만 도는 동안 대상이 바뀐 호출을 「리뷰 대상」에서 뺐다. 실패 비교 판정은 커밋만 견줘,
// 같은 명령을 다시 돌린 호출이 도는 동안 바뀐 파일로 통과하자 앞선 실패의 비교 요구를 지웠고, 도는 동안 비교 트리가
// 바뀐 비교도 답으로 셌다(PR #127 리뷰). 같은 기록을 두 곳이 다른 규칙으로 읽으면 리포트는 다시 재라고 하는 실패를
// 흐름은 이미 풀린 것으로 넘긴다.

/**
 * 비교 호출이 돈 트리(`review-tool.mjs --tree`) — 닫힌 목록. `treeSha`만으로는 가를 수 없다: base에 리뷰한 HEAD를
 * 커밋 없이 합친 트리의 HEAD는 base 끝과 같은 sha다.
 * - `merge-base`: 이 브랜치가 갈라진 자리
 * - `merged`: 지금 base에 리뷰한 HEAD를 합친 트리(base가 같은 파일을 바꾸며 앞서 나갔을 때)
 * - `base-tip`: 합치기 전의 지금 base 끝
 */
export const TOOL_COMPARISON_TREES = ['merge-base', 'merged', 'base-tip']

const isComparison = call => call?.compares !== undefined && call?.compares !== null

/**
 * 리뷰 대상 — `run.start`의 `head` · `worktree`. 없으면(대상을 남기지 않던 예전 기록) 처음 끝난, 비교가 아닌 호출이
 * 시작할 때 잰 대상이다. 그것도 없으면 `null`이다 — 그때는 모든 호출을 리뷰 대상에서 돈 것으로 본다.
 */
export function reviewedTarget(events, calls) {
  const start = (events ?? []).find(event => event?.phase === 'run.start')
  if (typeof start?.head === 'string') return { head: start.head, worktree: start.worktree }
  const first = (calls ?? []).find(call => !isComparison(call) && typeof call.treeSha === 'string')
  return first ? { head: first.treeSha, worktree: first.worktree } : null
}

/**
 * 호출이 잰 대상.
 * - `other`: 리뷰 대상과 다른 트리에서 시작했다. 비교 호출은 원래 다른 트리에서 돌므로 이 값을 내지 않는다
 * - `changed`: 도는 동안 대상이 바뀌었다(`changedDuringRun`) — 어느 코드에서 잰 결과인지 정할 수 없다
 * - `unmeasured`: 끝난 뒤 대상을 다시 재지 못했다(`remeasureFailed`) — 도는 동안 바뀌었는지 모른다
 * - `same`: 시작한 대상이 끝까지 같았다. 비교가 아닌 호출이면 그 대상이 리뷰 대상이다. 대상을 남기지 않은 예전
 *   호출도 여기다 — 작업 트리를 남기지 않았으면 커밋만 견준다
 */
export function toolCallTarget(call, reviewed) {
  if (!isComparison(call) && reviewed && typeof call.treeSha === 'string' && typeof reviewed.head === 'string'
    && (call.treeSha !== reviewed.head || (call.worktree ?? reviewed.worktree) !== reviewed.worktree)) return 'other'
  if (call.changedDuringRun) return 'changed'
  if (call.remeasureFailed) return 'unmeasured'
  return 'same'
}

/** 실패로 끝난 호출 — 0이 아닌 코드, 또는 코드 없이 끝났다(시간 초과 · 신호 · 띄우지 못함). 코드를 모르면(결과 유실) 아니다. */
export const toolCallFailed = call => (call.exit !== 0 && call.exit !== undefined) || Boolean(call.timedOut) || Boolean(call.spawnError)

/**
 * 리뷰 대상에서 난 실패와 그 실패를 가리키는 비교.
 *
 * 비교가 아닌 호출을 `name` + `command`로 묶어, 리뷰 대상에서 시작해 끝까지 대상이 같았던(`same`) 호출 가운데 마지막
 * 것을 그 범위의 결과로 본다. 같은 명령을 다시 돌렸어도 도는 동안 대상이 바뀌었거나 끝난 뒤 재지 못한 호출은 앞선
 * 결과를 대신하지 않는다 — 그 통과가 리뷰 대상의 통과인지 모른다.
 *
 * 실패마다 돌려준다:
 * - `comparisons`: 그 실패를 가리키고(`compares`) 어느 트리(`tree`)에서 어떤 코드(`exit`)로 끝났는지 기록에 있으며,
 *   도는 동안 비교 트리가 바뀌지 않은 비교 호출
 * - `unsettledComparisons`: 그 실패를 가리키지만 도는 동안 비교 트리가 바뀌었거나 끝난 뒤 재지 못한 비교 호출
 * - `unreadable`: 그 실패를 가리키지만 결과(트리 · 코드)를 읽지 못한 비교 호출
 * - `unsettledRuns`: 같은 이름의 비교 아닌 호출 가운데 도는 동안 대상이 바뀌었거나 끝난 뒤 재지 못한 것
 * - `unlinked`: 같은 이름의 비교 아닌 호출 가운데 리뷰 대상과 다른 트리에서 돈 것(`--compares`가 없어 비교로 세지 않는다)
 */
export function reviewedToolFailures(calls, reviewed) {
  const plain = calls.filter(call => !isComparison(call))
  const lastOfScope = new Map()
  for (const call of plain) if (toolCallTarget(call, reviewed) === 'same') lastOfScope.set(`${call.name}\u0000${call.command ?? ''}`, call)
  const failures = []
  for (const failed of lastOfScope.values()) {
    if (!toolCallFailed(failed)) continue
    const aimed = calls.filter(call => call.compares === failed.callId && call.name === failed.name)
    const unsettledComparisons = aimed.filter(call => toolCallTarget(call, reviewed) !== 'same')
    const comparisons = aimed.filter(call => !unsettledComparisons.includes(call)
      && typeof call.treeSha === 'string' && typeof call.exit === 'number' && TOOL_COMPARISON_TREES.includes(call.tree))
    const sameName = plain.filter(call => call.name === failed.name)
    failures.push({
      call: failed,
      comparisons,
      unsettledComparisons,
      unreadable: aimed.filter(call => !comparisons.includes(call) && !unsettledComparisons.includes(call)),
      unsettledRuns: sameName.filter(call => ['changed', 'unmeasured'].includes(toolCallTarget(call, reviewed))),
      unlinked: sameName.filter(call => toolCallTarget(call, reviewed) === 'other'),
    })
  }
  return failures
}

/**
 * 비교로 답이 나왔는가(C-6). `merge-base`나 `base-tip`에서 쟀으면 통과든 실패든 답이다. `merged`에서 통과했으면 base를
 * 따라잡지 않아 난 실패다. `merged`에서도 실패했으면 `base-tip` 결과가 더 있어야 한다 — 이때의 baseline은 base 끝이다.
 */
export const comparisonAnswered = comparisons => comparisons.some(call => call.tree === 'merge-base' || call.tree === 'base-tip')
  || comparisons.some(call => call.tree === 'merged' && call.exit === 0)
