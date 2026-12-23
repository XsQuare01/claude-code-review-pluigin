// 기존 구현 검색(C-6C)의 상태를 실행 기록에서 읽는다.
//
// 왜 한 곳인가: 작업 대장은 이 값으로 05를 붙잡거나 풀고, 기록 검사(`review-timeline --check`)는 이 값으로 05가
// 너무 일찍 시작했는지 본다. 두 곳이 같은 기록을 다르게 읽으면 한쪽은 풀었는데 다른 쪽은 위반이라고 부른다 —
// 재개 흐름에서 조립 스크립트와 작업 대장이 `run.end`를 다르게 읽은 일이 있었다(PR #105 리뷰).
//
// 검색은 다른 모듈과 함께 돈다. 05만 그 결과를 기다린다. 결과가 실패로 끝나도, 검색 프로세스가 끝을 남기지 못하고
// 사라져도, 기다리는 시간이 상한에 닿아도 05를 푼다 — 05의 다른 구조 규칙은 검색과 상관없이 돌아야 하고, 기다림이
// 영원히 남으면 실행이 끝나지 않는다. 풀린 이유는 그대로 남아 리포트가 검색을 미완료로 적는다.

/** 검색 결과를 받는 모듈(catalog의 이름) */
export const REUSE_MODULE = '05-structure'

/** 검색 결과의 상태. `complete`는 계획한 검색을 다 했다는 뜻이지 같은 구현이 없다는 보장이 아니다. */
export const REUSE_STATUSES = ['complete', 'partial', 'failed', 'not-applicable']

/**
 * 검색 대상 하나가 닿을 수 있는 상한(`reuse-context.mjs`의 `limits.reached`)과 리포트에 쓰는 이름. 스냅숏의 「기존 구현
 * 검색」 줄과 리포트의 `미해결 / 후속 확인`이 이 표를 함께 쓴다. `candidates-total`은 전체 후보 상한을 대상에 나눌 때
 * 후보를 뺀 대상에 붙는다 — 이 표에 없던 때에는 그 대상이 부분 완료로 세어지면서 어느 상한에도 들지 않았다(PR #126 리뷰).
 */
export const REUSE_LIMIT_TEXT = [
  ['time', '시간 상한'],
  ['hits', 'hit 상한'],
  ['candidates', '대상별 후보 상한'],
  ['candidates-total', '전체 후보 상한'],
  ['quote', '원문 길이 상한'],
]

// 상한 이름 옆에 붙이는 상한 값 — 검색 결과 파일의 `limits`에서 읽는다. 2026-12-22 실행의 리포트는 「대상별 후보 상한 8개」라고
// 적어, 닿은 대상 수(8)가 상한 값(대상마다 5개)처럼 읽혔다.
const thousands = value => value.toLocaleString('en-US')
const isCount = value => Number.isInteger(value) && value >= 0
const REUSE_LIMIT_VALUE = {
  time: limits => (isCount(limits.timeLimitSec) ? `${thousands(limits.timeLimitSec)}초` : null),
  // 이름은 `hitsPerQuery`지만 상한은 검색어 하나의 git grep 한 번(검색 범위 하나 · commit 하나)마다 걸린다 — 가까운 폴더와
  // 저장소 전체를 함께 찾은 검색어는 두 배까지 받는다. 「검색어마다」라고 적던 때가 있었다(PR #127 리뷰)
  hits: limits => (isCount(limits.hitsPerQuery) ? `git grep 한 번마다 ${thousands(limits.hitsPerQuery)}개 — 검색 범위 · commit마다 따로 센다` : null),
  candidates: limits => (isCount(limits.candidatesPerTarget) ? `대상마다 ${thousands(limits.candidatesPerTarget)}개` : null),
  'candidates-total': limits => (isCount(limits.candidatesTotal) ? `모두 합쳐 ${thousands(limits.candidatesTotal)}개` : null),
  quote: limits => (isCount(limits.quoteLines) && isCount(limits.quoteBytes) ? `원문마다 ${thousands(limits.quoteLines)}줄 · ${thousands(limits.quoteBytes)}바이트` : null),
}
/** 스냅숏에 싣는 상한 값의 이름 — 검색 결과 파일의 `limits` 중 대상이 닿을 수 있는 것만. */
export const REUSE_LIMIT_KEYS = ['candidatesPerTarget', 'candidatesTotal', 'hitsPerQuery', 'quoteLines', 'quoteBytes', 'timeLimitSec']

/** `대상별 후보 상한(대상마다 5개)` — 값을 모르면 이름만. */
export function reuseLimitLabel(key, limits) {
  const name = REUSE_LIMIT_TEXT.find(([limit]) => limit === key)?.[1] ?? key
  const value = limits && typeof limits === 'object' ? REUSE_LIMIT_VALUE[key]?.(limits) : null
  return value ? `${name}(${value})` : name
}

/** 계획한 때부터 05가 검색을 기다리는 기본 상한(초). `reuse.planned`의 `waitSec`으로 바꾼다. */
export const DEFAULT_REUSE_WAIT_SEC = 1800

/** 검색 스크립트를 감싸 띄울 때 쓰는 review-tool의 `--name` */
export const REUSE_TOOL_NAME = 'reuse-search'

const indexOf = (events, event) => events.indexOf(event)

/**
 * 지금 시도(마지막 `reuse.planned`)의 검색을 띄웠는가 — 띄웠다는 근거인 줄, 아니면 `null`.
 *
 * 띄운 검색은 아직 `reuse.start`를 남기기 전일 수 있다. 감싼 review-tool은 프로세스를 띄우기 **전에** `tool.start`를
 * 남기므로 그 줄도 띄운 것으로 본다. 단 같은 `callId`의 끝이 `launched: false`면 프로세스를 띄우지 못한 호출이다 —
 * 띄운 것이 아니므로 다시 띄울 수 있어야 한다.
 *
 * launch(다시 띄울지)와 흐름(다음 단계로 갈지)이 이 함수 하나로 판단한다. 2.31.6은 launch가 `tool.start`를, 흐름이
 * `reuse.start`를 봤다 — 띄우기에 실패하면 launch는 "이미 띄웠다", 흐름은 "띄워라"를 되풀이해 검색이 끝내 돌지 않았고,
 * 띄우기에 성공해도 바로 부른 next가 띄우라는 단계를 다시 냈다(PR #125 리뷰).
 */
export function reuseLaunched(events) {
  const planned = events.filter(event => event?.phase === 'reuse.planned').at(-1)
  if (typeof planned?.searchId !== 'string') return null
  const after = events.slice(indexOf(events, planned) + 1)
  const notLaunched = new Set(after.filter(event => event?.phase === 'tool.done' && event.name === REUSE_TOOL_NAME && event.launched === false).map(event => event.callId))
  return after.find(event => (event?.phase === 'reuse.start' && event.searchId === planned.searchId)
    || (event?.phase === 'tool.start' && event.name === REUSE_TOOL_NAME && !notLaunched.has(event.callId))) ?? null
}

/**
 * 지금 시도(마지막 `reuse.planned`의 `searchId`)의 상태.
 *
 * - `required`: 시작(`run.start.reuseSearch`)이 검색을 예정했는가. 없으면 예전 기록이고 기다릴 것이 없다
 * - `state`: `unplanned`(계획 줄이 없다)·`planned`·`running`·`done`·`lost`(감싼 review-tool은 끝났는데 검색의 끝이
 *   없다)·`timed-out`
 * - `released`: 05를 띄워도 되는가. `releasedAt`은 풀린 시각(기록의 시각 또는 상한 시각)
 *
 * `now`는 시간 초과를 가를 시각(ms)이다. 기록 검사는 기록이 끝난 시각이 아니라 지금을 쓴다 — 끝내 끝나지 않은
 * 검색도 상한 시각에 풀린 것으로 본다.
 */
export function reuseState(events, { now = Date.now() } = {}) {
  const start = events.find(event => event?.phase === 'run.start')
  if (start?.reuseSearch !== 'planned') return { required: false, released: true, releasedAt: null, state: 'not-required' }
  const planned = events.filter(event => event?.phase === 'reuse.planned').at(-1) ?? null
  const searchId = typeof planned?.searchId === 'string' ? planned.searchId : null
  const after = planned ? events.slice(indexOf(events, planned) + 1) : []
  const ofThis = phase => (searchId ? after.filter(event => event?.phase === phase && event.searchId === searchId).at(-1) ?? null : null)
  const started = ofThis('reuse.start')
  const done = ofThis('reuse.done')
  // 띄우지 못한 호출의 끝(`launched: false`)은 검색이 사라진 것이 아니다 — 그 뒤에 다시 띄운 검색을 기다린다
  const wrapperEnd = after.find(event => event?.phase === 'tool.done' && event.name === REUSE_TOOL_NAME && event.launched !== false) ?? null
  const waitSec = Number.isInteger(planned?.waitSec) && planned.waitSec > 0 ? planned.waitSec : DEFAULT_REUSE_WAIT_SEC
  // 계획 줄이 없으면 첫 디스패치부터 잰다 — 그것도 없으면 시작부터
  const firstDispatch = events.find(event => event?.phase === 'dispatch.start' || event?.phase === 'module.start')
  const clockFrom = Date.parse(planned?.at ?? firstDispatch?.at ?? start.at)
  const deadline = clockFrom + waitSec * 1000
  const base = { required: true, searchId, planned, started, done, wrapperEnd, waitSec, deadline: new Date(deadline).toISOString() }
  // 풀린 시각은 가장 먼저 온 사건이다 — 상한이 먼저 지났으면 대장은 그때 05를 풀었다. 늦게 온 끝이 그 시각을 미루지 않는다
  const releasedAt = event => (Date.parse(event.at) > deadline ? new Date(deadline).toISOString() : event.at)
  if (done) return { ...base, state: 'done', released: true, releasedAt: releasedAt(wrapperEnd && Date.parse(wrapperEnd.at) < Date.parse(done.at) ? wrapperEnd : done), status: done.status ?? null }
  if (wrapperEnd) return { ...base, state: 'lost', released: true, releasedAt: releasedAt(wrapperEnd), reason: '검색 프로세스가 끝(reuse.done)을 남기지 못하고 끝났다' }
  if (now >= deadline) return { ...base, state: 'timed-out', released: true, releasedAt: new Date(deadline).toISOString(), reason: `검색을 ${waitSec}초 기다렸다` }
  return { ...base, state: !planned ? 'unplanned' : started ? 'running' : 'planned', released: false }
}

/**
 * 어떤 줄(보통 05의 `module.start`)을 남긴 순간의 상태 — 그 줄 앞의 기록을 그 줄의 시각으로 읽는다.
 *
 * 작업 대장은 띄우기 직전의 기록으로 05를 풀었다. 그 뒤에 늦게 온 끝이나 다시 등록한 검색은 05가 무엇을 받고
 * 돌았는지를 바꾸지 않는다 — 기록 끝의 상태로 05를 판단하면 정상으로 돈 05를 위반으로 짚고, 05가 받지 못한 근거를
 * 받은 것처럼 쓴다.
 */
export function reuseStateBefore(events, event) {
  const at = events.indexOf(event)
  return reuseState(at === -1 ? events : events.slice(0, at), { now: Date.parse(event.at) })
}

/** 05가 마지막으로 띄워진 줄. 결과로 쓰는 것은 대개 마지막 시도다. 없으면 `null`. */
export function lastReuseModuleStart(events) {
  return events.filter(event => event?.phase === 'module.start' && event.module === REUSE_MODULE).at(-1) ?? null
}
