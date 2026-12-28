import * as nodeFs from 'node:fs'

import { writeTextAtomic } from './atomic-write.mjs'
import { REUSE_LIMIT_KEYS, REUSE_LIMIT_TEXT, REUSE_STATUSES, lastReuseModuleStart, reuseLimitLabel, reuseState, reuseStateBefore } from './reuse-state.mjs'
import { outsideSummary } from './review-scope.mjs'

import { codeSpan, dispositionOf, escapeCell, escapeProse } from '../render-findings.mjs'
import { COMPARISONS, METHODS, OUTCOMES } from './evidence.mjs'
import { CURRENT_STATUSES, NON_RESOLVING_KINDS, PREVIOUS_STATUSES, RECHECK_REASONS, countBy, finalizeCurrent, finalizePrevious } from './review-compare.mjs'
import { moduleOutcomes } from './run-record.mjs'
import { HALT_REASONS, haltOf } from './task-ledger.mjs'

// 한 실행의 결과 스냅숏 — 무엇을 리뷰했고, 어디까지 끝냈고, 무엇을 찾았는가(#88 PR 0).
//
// 지금까지 그 답은 리포트 Markdown과 타임라인, 중간 파일 여럿에 흩어져 있었다. 다음
// 실행이 이전 실행과 비교하려면(증분 재리뷰) 그것을 다시 조립해야 하는데, 조립하는
// 쪽마다 "끝난 모듈"과 "검토하지 않은 범위"를 다르게 읽으면 같은 실행이 비교마다
// 다른 실행이 된다. 그래서 그 판단을 한 번, 스크립트가 하고 파일로 남긴다.
//
// 지키는 것:
// - **대상은 `run.start`가 정본이다.** preflight가 기록한 HEAD·작업 트리·규칙 digest를
//   옮긴다. 스냅숏을 쓸 때 다시 재서 다르면 `drift`로 남긴다 — 실행 도중 대상이 바뀌면
//   그 결과는 한 시점의 코드에 대한 것이 아니다
// - **원본을 대신하지 않는다.** 타임라인·routed·판정·producer 결과는 그대로 두고, 스냅숏은
//   그 파일들을 sha256으로 가리킨다. 지적의 본문·근거는 싣지 않는다 — C-6B audit sidecar가
//   "원본 전문과 evidence 자유 서술"을 영속 projection에서 빼는 것과 같은 이유다
// - **모르는 파일을 빈 리뷰로 읽지 않는다.** 잘렸거나, 버전이 다르거나, 필드가 빠졌으면
//   진단을 내고 값을 돌려주지 않는다. "지적 0건"과 "읽지 못했다"는 다르다
// - **`candidateId`는 실행 안에서만 안정적이다(C-6B).** 실행 간 식별자로 쓰지 않도록, 지적은
//   `<runId>/<candidateId>` 꼴의 `ref`로 가리킨다. 실행 간 동일성(lineage)은 이 스냅숏이 정하지 않는다

export const SNAPSHOT_SCHEMA_VERSION = 1
const KIND = 'review-snapshot'

const STATUSES = ['complete', 'partial', 'failed']
const MODULE_STATES = ['ok', 'failed', 'missing', 'skipped', 'unknown']
const MISSING_REASONS = ['no-record', 'unfinished', 'status-outside-list', 'not-collected', 'halted']
const DISPOSITIONS = ['upheld', 'rejected', 'scope-open', 'not-eligible', 'verification-disabled', 'verification-unavailable']
const DRIFT_FIELDS = ['head', 'worktree', 'rulesDigest']
// 검토 도중 대상이 바뀌었을 때 무엇이 · 언제 바뀌었는지(`driftDetail`). 2026-12-22 storage-mesh-sort 실행의 리포트는 「검토 도중
// 대상이 바뀌었다 — 이 판정은 한 시점의 코드에 대한 것이 아니다」만 적었다. 실제로는 종합이 끝난 뒤에 리뷰 범위 안 파일 2개를 바꾼
// 커밋이 들어왔고, 지적은 그 파일에 없었다. 단계 끝의 대상은 `review-timeline.mjs`가 그 단계를 남길 때 잰다.
//
// `reader`는 그 단계에서 작업 트리의 코드를 읽는 쪽이다. 검증자는 검증을 돌린 실행(`verify.start`가 있다)에서만 읽고, 종합은
// 코드를 다시 읽지 않는다(full 스킬 `steps/synthesis.md`). 2.31.10은 단계마다 읽은 쪽을 고정해, 검증을 끈 실행에도 「리뷰어와
// 검증자는 시작 때 코드를 읽었다」고 적었다(PR #127 리뷰).
const DRIFT_CHECKPOINTS = new Map([
  ['dispatch.end', { name: '모듈 리뷰', reader: '리뷰어' }],
  ['crossverify.end', { name: '검증', reader: '검증자', needsVerification: true }],
  ['synthesis.end', { name: '종합', reader: null }],
])
const CHECKPOINT_ORDER = [...DRIFT_CHECKPOINTS.keys()]
const DRIFT_FILE_LIMIT = 100
const INPUT_ROLES = ['timeline', 'routed', 'verdicts', 'result', 'evidence', 'execution', 'previous', 'rechecks', 'intent', 'reuse-context']
const VERIFICATION_STATES = ['ran', 'disabled']

const SHA256 = /^sha256:[0-9a-f]{64}$/
const HEX_DIGEST = /^[0-9a-f]{64}$/
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.length > 0
const count = value => Number.isInteger(value) && value >= 0

/**
 * 이 워크플로우가 띄울 수 있는 모듈 — 번호 모듈 후보와 특수 패스.
 *
 * 이름은 결과 파일과 `module.done`이 쓰는 값이다(규칙 문서 파일명에서 `.md`를 뗀 것,
 * 특수 패스는 id). synthesis 전용 모듈과 공통 컨텍스트는 띄우지 않으므로 빠진다.
 */
export function plannedModules(catalog, workflow) {
  const modules = catalog?.modules ?? []
  const numbered = modules
    .filter(module => module.role === 'module' && (module.workflows ?? []).includes(workflow))
    .filter(module => module.phaseByWorkflow?.[workflow] !== 'post-verification-synthesis')
    .map(module => ({ name: String(module.path ?? '').replace(/\.md$/, ''), kind: 'module', id: module.id }))
    .sort((left, right) => (left.name < right.name ? -1 : 1))
  // 압축 규칙(`role: digest`)을 쓰는 워크플로우(fast)는 그 규칙을 읽는 리뷰어 하나가 작업이다. 그 리뷰어가 같은
  // 패스에서 보는 특수 패스(`absorbs` — fast의 정확성 기준)는 따로 띄우지 않는다.
  const digests = modules.filter(module => module.role === 'digest' && (module.workflows ?? []).includes(workflow))
  const absorbed = new Set(digests.flatMap(module => module.absorbs ?? []))
  const digestTasks = digests.map(module => ({ name: String(module.path ?? '').replace(/\.md$/, ''), kind: 'digest', id: module.id }))
  // `optIn`은 이 워크플로우에서 켰을 때만 도는 패스다(`--correctness on`). 켰는지는
  // preflight가 `run.start`에 남긴다.
  const passes = modules
    .filter(module => module.role === 'specialist' && (module.workflows ?? []).includes(workflow) && !absorbed.has(module.id))
    .map(module => ({ name: module.id, kind: 'pass', id: module.id, optIn: (module.optIn ?? []).includes(workflow) }))
  return [...numbered, ...digestTasks, ...passes]
}

/** `modules.planned`의 항목이 가리키는 모듈. 번호 모듈은 두 자리(`21`)로도, 이름(`21-rsc`)으로도 적힌다. */
const matchPlanned = (entry, modules) => {
  const key = String(isObject(entry) ? entry.module : entry)
  return modules.find(module => module.name === key) ??
    (/^\d\d/.test(key) ? modules.find(module => module.kind === 'module' && module.id === key.slice(0, 2)) : undefined)
}

/**
 * 모듈마다 이 실행의 적용 대상인지 정한다 — 스냅숏과 작업 대장(C-12)이 같은 답을 쓴다.
 *
 * 마지막 `modules.planned`의 `skipped`·`unknown`과 `run.start`의 선택 패스 설정으로 정한다.
 * `scope`는 `applied`·`skipped`·`unknown`·`not-requested` 중 하나다. `planned`가 거짓이면
 * 계획 기록이 없어 후보 전부를 적용 대상으로 본 것이다.
 */
export function moduleScope({ modules, events, start, notes = [] }) {
  const lastPlanned = events.filter(event => event?.phase === 'modules.planned').at(-1)
  const skipped = new Map()
  const unknown = new Map()
  for (const [list, target] of [[lastPlanned?.skipped, skipped], [lastPlanned?.unknown, unknown]]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const module = matchPlanned(entry, modules)
      if (!module) {
        notes.push(`modules.planned의 ${JSON.stringify(isObject(entry) ? entry.module : entry)}는 이 워크플로우의 모듈이 아니다`)
        continue
      }
      target.set(module.name, isObject(entry) ? entry : {})
    }
  }
  const scope = modules.map(module => {
    // 켜지 않은 선택 패스는 적용 대상이 아니다. "결과 없음"으로 세면 기본 설정으로 돈
    // 실행이 전부 부분 완료가 된다. 그래도 범위에서 빼지 않고 이유를 단 SKIPPED로 남긴다.
    if (module.optIn && start?.[module.id] !== 'on') return { module, scope: 'not-requested' }
    // 켠 선택 패스는 적용 대상이다. 계획 기록이 SKIPPED·UNKNOWN으로 적었어도 받지 않는다 — 그대로
    // 받으면 돌지 않은 패스가 적용 대상에서 빠져 실행이 `complete`가 된다(PR #90 리뷰에서 재현).
    // 결과가 없으면 결과 없음으로 세고, 실패했으면 실패로 센다.
    if (module.optIn) {
      for (const [list, label] of [[skipped, 'SKIPPED'], [unknown, 'UNKNOWN']]) {
        if (list.has(module.name)) notes.push(`켠 선택 패스 ${module.name}를 modules.planned가 ${label}로 적었다 — --${module.id} on으로 시작한 실행에서 이 패스는 적용 대상이다`)
      }
      return { module, scope: 'applied' }
    }
    if (skipped.has(module.name)) return { module, scope: 'skipped', entry: skipped.get(module.name) }
    if (unknown.has(module.name)) return { module, scope: 'unknown', entry: unknown.get(module.name) }
    return { module, scope: 'applied' }
  })
  return { planned: Boolean(lastPlanned), scope }
}

/**
 * 모듈마다 상태를 정한다. 기록(`module.done`)과 수집(`collected.sources`)이 **둘 다** 성공을
 * 말해야 `ok`다.
 *
 * 기록만 보면, 성공으로 끝났는데 검증 준비가 모으지 않은 모듈이 "검토됨"으로 남는다 —
 * 그 모듈의 지적은 리포트에 없는데도. 그래서 그 경우는 `missing`(`not-collected`)이다.
 */
function moduleStates({ modules, events, collected, notes, start }) {
  const { planned, scope } = moduleScope({ modules, events, start, notes })
  if (!planned) {
    notes.push('modules.planned가 없어 후보 전부를 적용 대상으로 봤다 — 건너뛴 모듈이 있었다면 기록되지 않았다')
  }

  const outcomes = moduleOutcomes(events)
  // 작업 대장(C-12)이 디스패치를 멈춘 구간이면, 띄우지 못한 모듈은 "기록이 없다"가 아니라 "멈춰서
  // 띄우지 않았다"다. 둘 다 미검토 범위지만 고칠 곳이 다르다 — 앞의 것은 오케스트레이터가 빠뜨린
  // 것이고, 뒤의 것은 한도나 사용자가 정한 것이다.
  const halt = haltOf(events)
  // 작업 대장이 내준 기록이 있는데 끝 기록이 없으면 오케스트레이터가 받아 간 뒤 끝내지 못한 것이다 — 받아 가지도 않은
  // 것과 고칠 곳이 다르다. 내준 기록은 리뷰어를 띄우기 **전에** 적히므로 띄우지 못한 경우도 여기 든다
  const started = new Set(events.filter(event => event?.phase === 'module.start' && event.module !== undefined).map(event => String(event.module)))
  const states = scope.map(({ module, scope: where, entry }) => {
    const base = { name: module.name, kind: module.kind }
    if (where === 'not-requested') {
      if (outcomes.has(module.name) || collected.has(module.name)) {
        notes.push(`켜지 않은 선택 패스 ${module.name}의 기록이나 결과가 있다 — 이 실행은 --${module.id} on 없이 시작했으므로 모은 것으로 세지 않는다`)
      }
      return { ...base, state: 'skipped', reasonCode: 'not-requested', reason: `선택 패스 — 이 실행은 --${module.id} on 없이 시작했다` }
    }
    if (where === 'skipped') {
      return {
        ...base,
        state: 'skipped',
        ...(entry.reasonCode !== undefined ? { reasonCode: String(entry.reasonCode) } : {}),
        ...((entry.reason ?? entry.evidence) !== undefined ? { reason: String(entry.reason ?? entry.evidence) } : {}),
      }
    }
    if (where === 'unknown') {
      return { ...base, state: 'unknown', ...((entry.reason ?? entry.evidence) !== undefined ? { reason: String(entry.reason ?? entry.evidence) } : {}) }
    }
    const outcome = outcomes.get(module.name)
    if (!outcome) {
      if (started.has(module.name)) return { ...base, state: 'missing', reason: 'unfinished' }
      return halt
        ? { ...base, state: 'missing', reason: 'halted', haltReason: String(halt.reason) }
        : { ...base, state: 'missing', reason: 'no-record' }
    }
    if (outcome.status === 'failed') {
      return {
        ...base,
        state: 'failed',
        attempt: outcome.attempt,
        ...(outcome.failureClass !== undefined ? { failureClass: String(outcome.failureClass) } : {}),
        ...(outcome.cancelReason !== undefined ? { cancelReason: String(outcome.cancelReason) } : {}),
      }
    }
    if (outcome.status !== 'ok') return { ...base, state: 'missing', reason: 'status-outside-list' }
    if (!collected.has(module.name)) return { ...base, state: 'missing', reason: 'not-collected' }
    return { ...base, state: 'ok', attempt: outcome.attempt }
  })

  for (const source of collected) {
    if (!modules.some(module => module.name === source)) notes.push(`수집된 ${JSON.stringify(source)}는 이 워크플로우의 모듈이 아니다`)
    else if (states.find(state => state.name === source)?.reasonCode === 'not-requested') continue
    else if (states.find(state => state.name === source)?.state !== 'ok') {
      notes.push(`${source}는 수집됐지만 기록의 최종 상태가 성공이 아니다 — 기록을 정본으로 둔다`)
    }
  }
  return states
}

const countsOf = modules => {
  const by = state => modules.filter(module => module.state === state).length
  const ok = by('ok')
  const failed = by('failed')
  const missing = by('missing')
  return { applied: ok + failed + missing, ok, failed, missing, skipped: by('skipped'), unknown: by('unknown') }
}

/**
 * 적용 대상 전부를 모았으면 `complete`, 하나도 못 모았으면 `failed`, 그 사이는 `partial`이다.
 *
 * SKILL의 완료 판정("적용 대상 모듈 전부 수집 성공")과 같다. `SKIPPED`·`UNKNOWN`은 적용 대상이
 * 아니므로 상태를 낮추지 않지만, 범위에는 그대로 남는다(C-8).
 */
const statusOf = counts => (counts.ok === counts.applied ? 'complete' : counts.ok === 0 ? 'failed' : 'partial')

/** 후보의 `lineage`에서 스냅숏에 남길 것. `lineageId`는 지적의 위쪽 필드로 따로 싣는다. */
function lineageOf(lineage) {
  const { lineageId: _lineageId, previousLineageId: _previousLineageId, ...rest } = lineage
  return rest
}

/**
 * 이전 리뷰와의 비교(C-13). routed 출력의 잇기 결과에 재확인 판정을 얹는다.
 *
 * 이전 지적은 `persisting`(미해결)·`resolved`(해결 확인)·`recheck`(재확인 필요)다. 해결 확인은 재확인
 * 판정이 그 조건을 막는 지금 코드의 위치를 댄 반박일 때뿐이다. 재확인을 맡겼는데 판정이 없으면 해결이
 * 아니라 재확인 필요다.
 */
function comparisonOf(previous, findings, rechecks, runId) {
  const requested = new Set(previous.entries.filter(entry => entry.recheckTask !== undefined).map(entry => entry.ref))
  const identityRequested = new Set(previous.entries.filter(entry => entry.identityTask !== undefined).map(entry => entry.ref))
  const currentDispositions = new Map(findings.map(finding => [finding.candidateId, finding.disposition]))
  const entries = finalizePrevious(previous.entries, rechecks, { recheckRequested: requested, identityRequested, currentDispositions }).map(entry => ({
    ref: entry.ref,
    lineageId: entry.lineageId,
    ruleId: entry.ruleId,
    // 다음 비교가 이 항목을 이어받는 데 필요한 것 — 처음 낸 실행의 후보 ID·위치와 그 위치의 코드 버전, 원래
    // 주장 파일(PR #94 리뷰). 해결된 항목도 남긴다 — 이력이다.
    ...(entry.candidateId !== undefined ? { candidateId: entry.candidateId } : {}),
    ...(Array.isArray(entry.sources) ? { sources: entry.sources } : {}),
    ...(entry.location !== undefined ? { location: entry.location } : {}),
    ...(entry.locatedAt !== undefined ? { locatedAt: entry.locatedAt } : {}),
    ...(entry.claimSource !== undefined ? { claimSource: entry.claimSource } : {}),
    ...(entry.carried ? { carried: true } : {}),
    status: entry.status,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(entry.firstReason !== undefined ? { firstReason: entry.firstReason } : {}),
    ...(entry.basis !== undefined ? { basis: entry.basis } : {}),
    ...(entry.rebuttalKind !== undefined ? { rebuttalKind: entry.rebuttalKind } : {}),
    ...(entry.currentCandidateId !== undefined ? { currentRef: `${runId}/${entry.currentCandidateId}` } : {}),
    ...(entry.recheckTask !== undefined ? { recheckTask: entry.recheckTask } : {}),
    ...(entry.identityTask !== undefined ? { identityTask: entry.identityTask } : {}),
    ...(entry.claim === 'unavailable' ? { claim: 'unavailable' } : {}),
  }))
  return {
    previous: previous.snapshot,
    // 이 버전은 이전 결과를 가져다 쓰지 않는다 — 적용 대상 모듈을 모두 다시 리뷰한다. 재사용을 넣으면
    // 이 수와 다시 검토한 범위를 함께 남긴다(#88 PR 4).
    reused: 0,
    recheck: previous.recheck ?? (requested.size || identityRequested.size ? 'requested' : 'none'),
    carried: Number.isInteger(previous.carried) ? previous.carried : 0,
    claims: previous.claims,
    paths: previous.paths,
    current: countBy(findings.filter(finding => finding.lineage).map(finding => finding.lineage), CURRENT_STATUSES),
    counts: countBy(entries, PREVIOUS_STATUSES),
    entries,
  }
}

/**
 * 재현 근거(C-11)의 요약 — 어떻게 확인했고, 실행했으면 무엇이 나왔는가.
 *
 * 본문(조건·절차·기대·관찰)은 싣지 않는다. 근거 파일과 실행 기록이 원본이고, 스냅숏은 그
 * 파일들을 `inputs`의 해시로 가리킨다. 계약에 맞지 않는 항목은 `valid: false`이고 결과를 싣지
 * 않는다 — 실행 기록 없이 `executed`를 붙인 항목이 실행 근거로 남지 않게.
 */
function evidenceSummary(assessed) {
  const valid = !assessed.problems?.length
  const head = valid && assessed.method === 'executed' ? assessed.head : null
  return {
    method: assessed.method,
    valid,
    headOutcome: head?.outcome ?? null,
    headUsable: head ? head.usable : null,
    comparison: valid ? assessed.comparison ?? null : null,
  }
}

/**
 * 스냅숏을 만든다. 순수 함수다 — 파일을 읽고 쓰는 일은 호출자(`review-snapshot.mjs`)가 한다.
 *
 * 그릴 재료가 모자라면 던진다. 모자란 채로 만든 스냅숏은 "지적 0건"이나 "완료"처럼 읽힌다.
 */
/**
 * 기존 구현 검색(C-6C)의 요약. 시작이 검색을 예정한 실행에만 있다 — 예전 실행에 이 기능이 돌았다고 추정하지 않는다.
 *
 * 상태는 작업 대장·기록 검사와 같은 정의(`reuseState`)로, 대상별 상태 수는 검색 스크립트가 남긴 끝(`reuse.done`)에서,
 * 생략 수는 그 결과 파일에서, 늘어난 검증 작업은 검증 준비의 수(routed `counts.reuse`)에서 가져온다. 결과 파일이 다른
 * 시도의 것이면 생략 수를 싣지 않는다.
 */
function reuseSummaryOf(events, { context, routedReuse, now }) {
  const state = reuseState(events, { now: Date.parse(now) })
  if (!state.required) return null
  const doc = context && context.searchId === state.searchId && Array.isArray(context.targets) ? context : null
  const omitted = doc ? doc.targets.reduce((sum, target) => ({
    candidates: sum.candidates + (target.limits?.omittedCandidates ?? 0), hits: sum.hits + (target.limits?.omittedHits ?? 0),
    quotes: sum.quotes + (target.limits?.truncatedQuotes ?? 0),
  }), { candidates: 0, hits: 0, quotes: 0 }) : null
  // 부분 완료 대상이 어느 상한에 닿았는지 — 상한마다 뜻이 다르다. 후보 · hit · 시간 상한은 후보를 덜 받았고, 원문 길이
  // 상한만 닿은 대상은 후보를 다 받고 원문만 잘렸다(2026-12-21 modified-at 실행: 부분 완료 7개 중 1개가 원문만 잘렸다).
  // 상한에 닿지 않고 검색 일부가 오류로 끝나도 부분 완료다 — 그 대상은 상한으로 세지 않고 따로 센다(PR #126 리뷰).
  // 원문 길이 상한에만 닿았어도 검색 일부가 오류로 끝났으면(예: 파일을 읽지 못했다) 후보를 다 받은 것이 아니다 — 원문만
  // 잘린 대상(`quoteOnly`)에서 빼고, 상한과 오류가 함께 있는 대상(`limitedWithErrors`)으로 센다(PR #127 리뷰).
  const reachedOf = target => (Array.isArray(target.limits?.reached) ? target.limits.reached : [])
  const hasErrors = target => Array.isArray(target.errors) && target.errors.length > 0
  const quoteOnlyOf = target => reachedOf(target).length > 0 && reachedOf(target).every(limit => limit === 'quote')
  const partialTargets = doc ? doc.targets.filter(target => target.status === 'partial') : []
  const partialBy = doc && partialTargets.length ? {
    ...Object.fromEntries(REUSE_LIMIT_TEXT.map(([limit]) => [limit, partialTargets.filter(target => reachedOf(target).includes(limit)).length])),
    limited: partialTargets.filter(target => reachedOf(target).length > 0).length,
    errorsOnly: partialTargets.filter(target => reachedOf(target).length === 0).length,
    quoteOnly: partialTargets.filter(target => quoteOnlyOf(target) && !hasErrors(target)).length,
    limitedWithErrors: partialTargets.filter(target => reachedOf(target).length > 0 && hasErrors(target)).length,
  } : null
  // 상한 값과, 후보를 다 받지 못한 대상의 위치(2026-12-22 실행: 리포트가 「대상별 후보 상한 8개」라고 적어 닿은 대상 수가 상한 값처럼
  // 읽혔고, 「그 대상들의 기존 구현은 따로 확인한다」는 어느 대상인지 말하지 않았다). 원문만 잘린 대상은 후보를 다 받았으므로 빼고,
  // 검색하지 못한 대상 → 검색 일부가 오류로 끝난 대상 → 상한으로 후보를 덜 받은 대상(생략 수가 많은 순)으로 둔다.
  const limits = doc && isObject(doc.limits)
    ? Object.fromEntries(REUSE_LIMIT_KEYS.filter(key => count(doc.limits[key])).map(key => [key, doc.limits[key]]))
    : null
  const causeOf = target => (target.status === 'failed' ? 'failed'
    : target.status !== 'partial' ? null
      : reachedOf(target).length === 0 ? 'error'
        : quoteOnlyOf(target) ? (hasErrors(target) ? 'error' : null) : 'limit')
  const CAUSE_ORDER = ['failed', 'error', 'limit']
  const missedAll = doc ? doc.targets
    .map(target => ({ target, cause: causeOf(target) }))
    .filter(({ cause }) => cause)
    .sort((a, b) => CAUSE_ORDER.indexOf(a.cause) - CAUSE_ORDER.indexOf(b.cause) || (b.target.limits?.omittedCandidates ?? 0) - (a.target.limits?.omittedCandidates ?? 0))
    : []
  const located = missedAll.filter(({ target }) => nonEmpty(target.anchor?.path) && count(target.anchor?.startLine) && count(target.anchor?.endLine))
  const missed = located.length ? {
    count: missedAll.length,
    targets: located.slice(0, REUSE_MISSED_LIMIT).map(({ target, cause }) => ({
      path: target.anchor.path, startLine: target.anchor.startLine, endLine: target.anchor.endLine, cause,
      ...(cause === 'limit' && count(target.limits?.omittedCandidates) && target.limits.omittedCandidates > 0 ? { omittedCandidates: target.limits.omittedCandidates } : {}),
    })),
  } : null
  // 끝나지 않은 검색은 계획·시작까지 갔는지를 함께 싣는다. 계획이 없던 검색도 상한 뒤에는 timed-out으로 풀리는데,
  // 그것을 "기다렸다"로만 그리면 검색이 돌지 않았다는 사실이 숨는다.
  const notStarted = !state.planned ? '검색 계획(`reuse.planned`)이 없다' : !state.started ? '계획했지만 시작하지 않았다(`reuse.start` 없음)' : null
  const reason = state.done?.reason ?? notStarted ?? state.reason
  // 실패한 검색의 사유 문장 — 검색 스크립트가 끝(`reuse.done`)에 남긴다. 사유 코드만으로는 독자가 무엇이 틀렸는지 모른다
  const problems = state.status === 'failed' && Array.isArray(state.done?.problems)
    ? state.done.problems.filter(nonEmpty).map(String)
    : []
  // 결과가 있어도 05가 받았는지는 따로다 — 상한에 풀려 05가 먼저 나갔으면 그 05는 근거 없이 돌았다
  const usable = one => one.state === 'done' && ['complete', 'partial'].includes(one.status)
  const five = usable(state) ? lastReuseModuleStart(events) : null
  const atDispatch = five ? reuseStateBefore(events, five) : null
  return {
    state: state.state,
    ...(state.state !== 'done' ? { started: Boolean(state.started) } : {}),
    ...(state.searchId ? { searchId: state.searchId } : {}),
    ...(state.status ? { status: state.status } : {}),
    ...(reason ? { reason } : {}),
    ...(problems.length ? { problems } : {}),
    ...(state.done && isObject(state.done.targets) ? { targets: state.done.targets } : {}),
    ...(atDispatch ? { givenTo05: usable(atDispatch) && atDispatch.searchId === state.searchId } : {}),
    ...(omitted ? { omitted } : {}),
    ...(partialBy ? { partialBy } : {}),
    ...(limits && Object.keys(limits).length ? { limits } : {}),
    ...(missed ? { missed } : {}),
    ...(isObject(routedReuse) ? {
      verification: {
        crossFileEvidence: routedReuse.crossFileEvidence ?? 0, newlyEligible: routedReuse.newlyEligible ?? 0,
        movedToIsolated: routedReuse.movedToIsolated ?? 0, verificationTasksAdded: routedReuse.verificationTasksAdded ?? 0,
      },
    } : {}),
  }
}

/** 단계 끝에 잰 대상(`target`)이 시작 때와 다른가. */
const checkpointMoved = (event, start) => isObject(event?.target) && (event.target.head !== start.head || event.target.worktree !== start.worktree)

/**
 * 검토 도중 바뀐 것 — 끝의 `head`나 `worktree`가 시작 때와 다르거나, 단계 끝에 잰 대상이 시작 때와 달랐던 실행에만 만든다.
 * 끝에 되돌아왔어도 단계 끝에 본 변경은 싣는다 — 그 사이에 코드를 읽은 쪽이 바뀐 코드를 읽었을 수 있다(PR #127 리뷰).
 *
 * - `files` · `fileCount`: 시작 때의 작업 트리와 내용이 달라진 파일. 끝에 잰 목록(`changedSince`, 끝이 시작 때와 다를 때)과
 *   시작 때와 달랐던 단계 끝에 잰 목록을 합친다. 하나라도 재지 못했거나 잘렸으면 둘 다 null이다
 * - `newCommits`: 끝의 HEAD가 시작한 커밋 뒤로 쌓은 커밋 수. 끝이 시작 때와 같거나 세지 못했으면 null
 * - `verified`: 검증을 돌렸다(`verify.start`가 있다) — 검증자가 작업 트리의 코드를 읽었는지
 * - `inScope`: `files` 중 리뷰 범위(preflight의 `scope.json`)에 든 파일. 범위 목록을 읽지 못했으면 null
 * - `findings`: 바뀐 파일에 위치한 지적의 `candidateId`
 * - `checkpoints`: 단계가 끝날 때 잰 대상이 시작 때와 같았는지
 */
function driftDetailOf({ start, events, changes, finalMoved, scopeFiles, findings }) {
  const points = events.filter(event => DRIFT_CHECKPOINTS.has(event?.phase) && isObject(event.target))
  const lists = [
    ...(finalMoved ? [Array.isArray(changes?.files) ? changes.files : null] : []),
    ...points.filter(event => checkpointMoved(event, start)).map(({ target }) => (Array.isArray(target.files) && target.fileCount === target.files.length ? target.files : null)),
  ]
  const all = lists.every(Array.isArray) ? [...new Set(lists.flat().map(String))].sort() : null
  const changed = new Set(all ?? [])
  const scope = Array.isArray(scopeFiles) ? new Set(scopeFiles.map(String)) : null
  return {
    files: all ? all.slice(0, DRIFT_FILE_LIMIT) : null,
    fileCount: all ? all.length : null,
    newCommits: finalMoved && count(changes?.newCommits) ? changes.newCommits : null,
    verified: events.some(event => event?.phase === 'verify.start'),
    inScope: all && scope ? all.filter(path => scope.has(path)) : null,
    findings: findings.filter(finding => changed.has(finding.location?.path)).map(finding => finding.candidateId),
    checkpoints: points.map(event => ({
      phase: event.phase,
      sinceStartSec: count(event.sinceStartSec) ? event.sinceStartSec : null,
      same: !checkpointMoved(event, start),
    })),
  }
}

export function buildSnapshot({ name, events, catalog, routed, verdicts, verificationState, openQuestionsBySource, inputs, current, now, evidence = new Map(), ruleDocs, rechecks = new Map(), reuseContext = null, driftChanges = null, scopeFiles = null }) {
  const start = events.find(event => event?.phase === 'run.start')
  if (!start) throw new Error('타임라인에 run.start가 없다 — 실행 식별 없이 스냅숏을 만들지 않는다')
  if (!nonEmpty(start.runId)) {
    throw new Error('run.start에 runId가 없다 — 2.16.0 이전 preflight로 시작한 실행이라 무엇을 리뷰했는지 기록에 없다')
  }
  if (!VERIFICATION_STATES.includes(verificationState)) {
    throw new Error(`verificationState는 ran 또는 disabled다 (받은 값: ${JSON.stringify(verificationState)})`)
  }
  if (!Array.isArray(routed?.candidates)) throw new Error('routed 출력에 candidates 배열이 없다')
  if (!Array.isArray(routed?.collected?.sources)) {
    throw new Error('routed 출력에 collected.sources가 없다 — `prepare-verification.mjs --collect`의 출력이어야 어느 모듈을 모았는지 안다')
  }

  const notes = []
  const modules = plannedModules(catalog, start.workflow)
  if (!modules.length) throw new Error(`catalog에 워크플로우 ${JSON.stringify(start.workflow)}의 모듈이 없다`)
  const collected = new Set(routed.collected.sources.map(String))
  const states = moduleStates({ modules, events, collected, notes, start })
  const counts = countsOf(states)

  const findings = routed.candidates.map(candidate => {
    const verdict = verdicts.get(candidate.candidateId)
    const disposition = dispositionOf(candidate, verdict, verificationState)
    const sources = candidate.sources ?? (candidate.source !== undefined ? [candidate.source] : [])
    return {
      ref: `${start.runId}/${candidate.candidateId}`,
      candidateId: candidate.candidateId,
      ruleId: candidate.ruleId,
      impact: candidate.impact,
      confidence: candidate.confidence,
      category: candidate.category,
      sources: sources.map(String),
      title: String(candidate.content?.title ?? ''),
      location: candidate.location,
      locationCheck: candidate.locationCheck,
      eligibility: candidate.eligibility,
      route: candidate.route,
      disposition,
      // 실행 간에 같은 지적을 가리키는 이름(C-13). 이전 리뷰의 지적과 이어졌으면 그 이름을 물려받고,
      // 아니면 이 실행의 ref가 처음 이름이 된다. `candidateId`·`ref`는 이 실행 안의 이름이다.
      ...(() => {
        // 같은 결함인지 물은 지적은 그 판정으로 이어짐·신규가 정해진다(C-13).
        const lineage = candidate.lineage ? finalizeCurrent(candidate.lineage, rechecks.get(candidate.lineage.previousRef)) : null
        return {
          lineageId: lineage?.lineageId ?? `${start.runId}/${candidate.candidateId}`,
          ...(lineage ? { lineage: lineageOf(lineage) } : {}),
        }
      })(),
      ...(disposition === 'rejected' && verdict?.rebuttalKind !== undefined ? { rebuttalKind: verdict.rebuttalKind } : {}),
      ...(evidence.has(candidate.candidateId) ? { evidence: evidenceSummary(evidence.get(candidate.candidateId)) } : {}),
    }
  })

  // 이 실행에서 돌린 도구(`review-tool.mjs`의 `tool.start`). 기존 구현 검색도 같은 스크립트로 돌지만 도구가 아니다(C-6C).
  // base가 앞서 있을 때 도구 결과를 어떻게 읽을지 적는 줄이 이 값을 본다 — 돌리지 않은 도구를 돌았다고 적지 않는다.
  const tools = [...new Set(events
    .filter(event => event?.phase === 'tool.start' && nonEmpty(event.name) && event.name !== 'reuse-search')
    .map(event => String(event.name)))].sort()

  const openQuestions = []
  for (const source of routed.collected.sources) {
    // 출처는 결과 파일 이름에서 붙인다. producer 출력은 신뢰하지 않는 content라(C-6A),
    // 그 안에 `source`가 들어 있어도 이 값을 덮지 못하게 뒤에 둔다.
    for (const question of openQuestionsBySource.get(source) ?? []) openQuestions.push({ ...question, source: String(source) })
  }

  // 디스패치의 한도와 멈춤(C-12). 한도를 주지 않은 실행에도 시도 수는 남긴다 — 다음 실행이 같은
  // 대상을 다시 볼 때 이번에 몇 번 불렀는지가 비교의 재료다.
  const halt = haltOf(events)
  const dispatch = {
    attempts: events.filter(event => event?.phase === 'module.start' || event?.phase === 'verify.start').length,
    maxTasks: Number.isInteger(start.maxTasks) ? start.maxTasks : null,
    maxDurationSec: Number.isInteger(start.maxDurationSec) ? start.maxDurationSec : null,
    resumed: events.filter(event => event?.phase === 'run.resume').length,
    halted: halt ? { reason: halt.reason, at: halt.at } : null,
  }

  const comparison = routed.previous ? comparisonOf(routed.previous, findings, rechecks, start.runId) : null
  const reuse = reuseSummaryOf(events, { context: reuseContext, routedReuse: routed.counts?.reuse, now })

  // React 규칙이 다루지 않는 언어로 뺀 파일(C-5). preflight가 `scope.done`에 센 실행에만 있다 — 0이면 싣지 않는다
  const scopeDone = events.findLast(event => event?.phase === 'scope.done')
  const outside = count(scopeDone?.outside) && scopeDone.outside > 0
    ? { files: scopeDone.outside, otherApps: Array.isArray(scopeDone.otherApps) ? scopeDone.otherApps : [] }
    : null

  const recorded = { head: start.head, worktree: start.worktree, rulesDigest: start.rulesDigest }
  const drift = DRIFT_FIELDS
    .filter(field => current?.[field] !== undefined && current[field] !== recorded[field])
    .map(field => ({ field, recorded: recorded[field] ?? null, current: current[field] }))
  const finalMoved = drift.some(entry => entry.field === 'head' || entry.field === 'worktree')
  const driftDetail = finalMoved || events.some(event => DRIFT_CHECKPOINTS.has(event?.phase) && checkpointMoved(event, start))
    ? driftDetailOf({ start, events, changes: driftChanges, finalMoved, scopeFiles, findings })
    : null

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    kind: KIND,
    createdAt: now,
    // 값을 문자열로 바꾸지 않고 옮긴다. `String(undefined)`는 "undefined"라는 멀쩡한 문자열이
    // 되어 계약 검사를 통과한다 — 빠진 값은 빠진 채로 두어 `snapshotProblems`가 잡게 한다.
    run: {
      runId: start.runId,
      name,
      workflow: start.workflow,
      pluginVersion: start.version,
      rules: start.rules,
      rulesDigest: start.rulesDigest,
      ...(ruleDocs ? { ruleDocs } : {}),
      host: start.host,
      startedAt: start.at,
      ...(nonEmpty(start.continues) ? { continues: start.continues } : {}),
    },
    target: {
      repo: start.repo ?? null,
      repoRoot: start.repoRoot ?? null,
      branch: start.branch,
      base: start.base,
      // 기준 ref의 끝 commit. preflight가 정한 순간에 잰 실행에만 있다 — 나중에 ref를 다시 읽어 채우지 않는다.
      ...(OBJECT_ID.test(String(start.baseHead)) ? { baseHead: start.baseHead } : {}),
      mergeBase: start.mergeBase,
      head: start.head,
      worktree: start.worktree,
      dirtyFiles: start.dirtyFiles,
      // base가 merge-base 뒤로 앞서 나간 정도(C-6). preflight가 잰 실행에만 있다 — 없는 값을 0으로 짓지 않는다.
      ...(count(start.baseAhead) ? { baseAhead: start.baseAhead } : {}),
      ...(count(start.baseOverlapCount) && Array.isArray(start.baseOverlap) ? { baseOverlapCount: start.baseOverlapCount, baseOverlap: start.baseOverlap } : {}),
      ...(outside ? { outside } : {}),
    },
    drift,
    ...(driftDetail ? { driftDetail } : {}),
    status: statusOf(counts),
    scope: { modules: states, counts },
    dispatch,
    verification: { state: verificationState },
    ...(reuse ? { reuse } : {}),
    findings,
    ...(comparison ? { comparison } : {}),
    openQuestions,
    tools,
    inputs,
    notes,
  }
}

/**
 * 스냅숏이 이 버전의 계약에 맞는지 본다. 맞으면 빈 배열이다.
 *
 * 모양만 보지 않고 **수치와 상태가 목록과 맞는지**도 본다. 손으로 고쳤거나 일부만 쓰인
 * 파일은 모양이 맞아도 수치가 어긋난다 — 그것을 정상 스냅숏으로 읽으면 다음 비교가
 * 틀린 범위에서 시작한다.
 */
export function snapshotProblems(snapshot) {
  const problems = []
  if (!isObject(snapshot)) return ['스냅숏이 JSON 객체가 아니다']
  if (snapshot.schemaVersion === undefined) problems.push('schemaVersion이 없다')
  else if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    return [`지원하지 않는 schemaVersion ${JSON.stringify(snapshot.schemaVersion)} — 이 스크립트는 ${SNAPSHOT_SCHEMA_VERSION}만 읽는다`]
  }
  if (snapshot.kind !== KIND) problems.push(`kind가 ${JSON.stringify(KIND)}가 아니다`)
  if (!nonEmpty(snapshot.createdAt)) problems.push('createdAt이 없다')

  const { run, target } = snapshot
  if (!isObject(run)) problems.push('run이 없다')
  else {
    for (const key of ['runId', 'name', 'workflow', 'pluginVersion', 'rules', 'host', 'startedAt']) {
      if (!nonEmpty(run[key])) problems.push(`run.${key}가 없다`)
    }
    if (!SHA256.test(String(run.rulesDigest))) problems.push('run.rulesDigest가 sha256:<hex>가 아니다')
  }
  // `tools`가 없는 스냅숏은 이 필드가 생기기 전(2.28.1 이전)의 것이다 — 읽되, 도구를 돌렸는지는 모른다고 그린다.
  if ('tools' in snapshot && (!Array.isArray(snapshot.tools) || !snapshot.tools.every(nonEmpty))) problems.push('tools가 도구 이름 배열이 아니다')
  if (!isObject(target)) problems.push('target이 없다')
  else {
    if (!OBJECT_ID.test(String(target.head))) problems.push('target.head가 commit id가 아니다')
    if (!OBJECT_ID.test(String(target.mergeBase))) problems.push('target.mergeBase가 commit id가 아니다')
    if ('baseHead' in target && !OBJECT_ID.test(String(target.baseHead))) problems.push('target.baseHead가 commit id가 아니다')
    if (target.worktree !== 'clean' && !SHA256.test(String(target.worktree))) problems.push('target.worktree가 clean도 sha256:<hex>도 아니다')
    if (!count(target.dirtyFiles)) problems.push('target.dirtyFiles가 0 이상의 정수가 아니다')
    else if ((target.worktree === 'clean') !== (target.dirtyFiles === 0)) problems.push('target.worktree와 target.dirtyFiles가 서로 맞지 않는다')
    if (target.repoRoot !== null && !OBJECT_ID.test(String(target.repoRoot))) problems.push('target.repoRoot가 commit id도 null도 아니다')
    if (target.repo !== null && !nonEmpty(target.repo)) problems.push('target.repo가 문자열도 null도 아니다')
    for (const key of ['branch', 'base']) if (!nonEmpty(target[key])) problems.push(`target.${key}가 없다`)
    if ('baseAhead' in target && !count(target.baseAhead)) problems.push('target.baseAhead가 0 이상의 정수가 아니다')
    if (('baseOverlap' in target) !== ('baseOverlapCount' in target)) problems.push('target.baseOverlap과 target.baseOverlapCount는 함께 있어야 한다')
    else if ('baseOverlap' in target) {
      if (!Array.isArray(target.baseOverlap) || !target.baseOverlap.every(nonEmpty)) problems.push('target.baseOverlap이 경로 배열이 아니다')
      else if (!count(target.baseOverlapCount) || target.baseOverlapCount < target.baseOverlap.length) problems.push('target.baseOverlapCount가 baseOverlap의 길이보다 작다')
    }
    if ('outside' in target) {
      const { files, otherApps } = isObject(target.outside) ? target.outside : {}
      if (!count(files) || files === 0) problems.push('target.outside.files가 1 이상의 정수가 아니다 — 뺀 것이 없으면 필드를 두지 않는다')
      if (!Array.isArray(otherApps) || !otherApps.every(app => isObject(app) && nonEmpty(app.root) && nonEmpty(app.manifest) && count(app.files))) {
        problems.push('target.outside.otherApps가 { root, manifest, files }의 배열이 아니다')
      } else if (count(files) && otherApps.reduce((sum, app) => sum + app.files, 0) > files) {
        problems.push('target.outside.otherApps의 파일 수 합이 target.outside.files보다 많다')
      }
    }
  }

  if ('reuse' in snapshot) {
    const reuse = snapshot.reuse
    if (!isObject(reuse) || !REUSE_SNAPSHOT_STATES.includes(reuse.state)) problems.push(`reuse.state가 ${REUSE_SNAPSHOT_STATES.join('·')} 중 하나가 아니다`)
    else {
      if ('status' in reuse && !REUSE_STATUSES.includes(reuse.status)) problems.push('reuse.status가 닫힌 목록 밖이다')
      if ((reuse.state === 'done') === ('started' in reuse) || ('started' in reuse && typeof reuse.started !== 'boolean')) problems.push('reuse.started는 끝나지 않은 검색에만 있는 참·거짓이다')
      if ('givenTo05' in reuse && typeof reuse.givenTo05 !== 'boolean') problems.push('reuse.givenTo05는 참·거짓이다')
      if ('problems' in reuse && (!Array.isArray(reuse.problems) || !reuse.problems.length || !reuse.problems.every(nonEmpty))) problems.push('reuse.problems는 빈 문자열이 아닌 문장의 배열이다')
      if ('missed' in reuse) {
        const { count: total, targets } = isObject(reuse.missed) ? reuse.missed : {}
        const entryOk = entry => isObject(entry) && nonEmpty(entry.path) && count(entry.startLine) && count(entry.endLine) && REUSE_MISSED_CAUSES.includes(entry.cause)
          && (!('omittedCandidates' in entry) || count(entry.omittedCandidates))
        if (!count(total) || !Array.isArray(targets) || !targets.length || !targets.every(entryOk) || total < targets.length) {
          problems.push('reuse.missed가 { count, targets: [{ path, startLine, endLine, cause }] }가 아니다')
        }
      }
      for (const key of ['targets', 'omitted', 'verification', 'limits']) {
        if (key in reuse && (!isObject(reuse[key]) || !Object.values(reuse[key]).every(value => count(value) || (key === 'verification' && Number.isInteger(value))))) {
          problems.push(`reuse.${key}이 수의 묶음이 아니다`)
        }
      }
    }
  }
  if (!Array.isArray(snapshot.drift)) problems.push('drift가 배열이 아니다')
  else {
    for (const entry of snapshot.drift) {
      if (!isObject(entry) || !DRIFT_FIELDS.includes(entry.field)) problems.push(`drift 항목이 ${DRIFT_FIELDS.join('/')} 중 하나가 아니다`)
    }
  }
  if ('driftDetail' in snapshot) problems.push(...driftDetailProblems(snapshot))

  const scope = snapshot.scope
  if (!isObject(scope) || !Array.isArray(scope.modules) || !isObject(scope.counts)) problems.push('scope.modules·scope.counts가 없다')
  else {
    const names = new Set()
    for (const module of scope.modules) {
      if (!isObject(module) || !nonEmpty(module.name)) { problems.push('scope.modules에 이름 없는 항목이 있다'); continue }
      if (names.has(module.name)) problems.push(`scope.modules에 ${module.name}이 두 번 있다`)
      names.add(module.name)
      if (!['module', 'digest', 'pass'].includes(module.kind)) problems.push(`${module.name}의 kind가 module/digest/pass가 아니다`)
      if (!MODULE_STATES.includes(module.state)) problems.push(`${module.name}의 state ${JSON.stringify(module.state)}는 ${MODULE_STATES.join('/')} 밖이다`)
      if (module.state === 'missing' && !MISSING_REASONS.includes(module.reason)) problems.push(`${module.name}의 missing reason이 ${MISSING_REASONS.join('/')} 밖이다`)
      if (['ok', 'failed'].includes(module.state) && !Number.isInteger(module.attempt)) problems.push(`${module.name}에 attempt가 없다`)
    }
    const recount = countsOf(scope.modules)
    for (const key of Object.keys(recount)) {
      if (scope.counts[key] !== recount[key]) problems.push(`scope.counts.${key} ${JSON.stringify(scope.counts[key])}가 scope.modules로 센 ${recount[key]}와 다르다`)
    }
    if (!STATUSES.includes(snapshot.status)) problems.push(`status ${JSON.stringify(snapshot.status)}는 ${STATUSES.join('/')} 밖이다`)
    else if (snapshot.status !== statusOf(recount)) problems.push(`status ${snapshot.status}가 scope.modules로 정한 ${statusOf(recount)}와 다르다`)
  }

  if (snapshot.dispatch !== undefined) {
    const dispatch = snapshot.dispatch
    if (!isObject(dispatch) || !count(dispatch.attempts) || !count(dispatch.resumed) ||
      !(dispatch.maxTasks === null || count(dispatch.maxTasks)) || !(dispatch.maxDurationSec === null || count(dispatch.maxDurationSec)) ||
      !(dispatch.halted === null || (isObject(dispatch.halted) && HALT_REASONS.includes(dispatch.halted.reason)))) {
      problems.push('dispatch가 계약 밖이다 — attempts·resumed·maxTasks·maxDurationSec·halted(reason)')
    }
  }
  if (snapshot.comparison !== undefined) {
    const comparison = snapshot.comparison
    if (!isObject(comparison) || !Array.isArray(comparison.entries) || !isObject(comparison.counts) || !isObject(comparison.current) || !count(comparison.reused)) {
      problems.push('comparison이 계약 밖이다 — previous·reused·current·counts·entries')
    } else {
      for (const entry of comparison.entries) {
        if (!isObject(entry) || !nonEmpty(entry.ref) || !PREVIOUS_STATUSES.includes(entry.status)) problems.push(`comparison.entries의 ${JSON.stringify(entry?.ref)} 상태가 ${PREVIOUS_STATUSES.join('/')} 밖이다`)
        else if (entry.status === 'recheck' && !RECHECK_REASONS.includes(entry.reason)) problems.push(`comparison.entries의 ${entry.ref}에 재확인 이유가 없다`)
        else if (entry.status === 'resolved' && (!nonEmpty(entry.rebuttalKind) || NON_RESOLVING_KINDS.includes(entry.rebuttalKind))) problems.push(`comparison.entries의 ${entry.ref}는 막는 코드의 위치를 댄 반박 없이 해결 확인이다`)
      }
      const recount = countBy(comparison.entries, PREVIOUS_STATUSES)
      for (const key of PREVIOUS_STATUSES) {
        if (comparison.counts[key] !== recount[key]) problems.push(`comparison.counts.${key}가 entries로 센 ${recount[key]}와 다르다`)
      }
    }
  }
  if (Array.isArray(snapshot.findings)) {
    for (const finding of snapshot.findings) {
      if (finding?.lineage !== undefined && !CURRENT_STATUSES.includes(finding.lineage?.status)) problems.push(`${finding.candidateId}의 lineage 상태가 ${CURRENT_STATUSES.join('/')} 밖이다`)
    }
  }
  if (isObject(scope) && Array.isArray(scope.modules)) {
    for (const module of scope.modules) {
      if (module?.reason === 'halted' && !HALT_REASONS.includes(module.haltReason)) problems.push(`${module.name}의 haltReason이 ${HALT_REASONS.join('/')} 밖이다`)
    }
  }

  const state = snapshot.verification?.state
  if (!VERIFICATION_STATES.includes(state)) problems.push('verification.state가 ran/disabled가 아니다')

  if (!Array.isArray(snapshot.findings)) problems.push('findings가 배열이 아니다')
  else {
    const refs = new Set()
    for (const finding of snapshot.findings) {
      if (!isObject(finding) || !nonEmpty(finding.candidateId)) { problems.push('findings에 candidateId 없는 항목이 있다'); continue }
      const id = finding.candidateId
      if (finding.ref !== `${run?.runId}/${id}`) problems.push(`${id}의 ref가 ${JSON.stringify(`${run?.runId}/${id}`)}가 아니다 — 다른 실행의 지적을 가리킨다`)
      if (refs.has(finding.ref)) problems.push(`ref ${finding.ref}가 두 번 있다`)
      refs.add(finding.ref)
      if (!nonEmpty(finding.ruleId)) problems.push(`${id}에 ruleId가 없다`)
      for (const key of ['impact', 'confidence']) if (!['high', 'low'].includes(finding[key])) problems.push(`${id}의 ${key}가 high/low가 아니다`)
      if (!DISPOSITIONS.includes(finding.disposition)) problems.push(`${id}의 disposition ${JSON.stringify(finding.disposition)}는 C-6B 목록 밖이다`)
      else if (state === 'disabled' && !['not-eligible', 'verification-disabled'].includes(finding.disposition)) {
        problems.push(`${id}의 disposition ${finding.disposition}는 검증을 끈 실행에서 나올 수 없다`)
      } else if (state === 'ran' && finding.disposition === 'verification-disabled') {
        problems.push(`${id}의 disposition verification-disabled는 검증을 돌린 실행에서 나올 수 없다`)
      }
      if (!Array.isArray(finding.sources)) problems.push(`${id}의 sources가 배열이 아니다`)
      if (finding.evidence !== undefined) {
        const ev = finding.evidence
        if (!isObject(ev) || !METHODS.includes(ev.method) || typeof ev.valid !== 'boolean' ||
          !(ev.headOutcome === null || OUTCOMES.includes(ev.headOutcome)) ||
          !(ev.headUsable === null || typeof ev.headUsable === 'boolean') ||
          !(ev.comparison === null || COMPARISONS.includes(ev.comparison))) {
          problems.push(`${id}의 evidence 요약이 계약 밖이다`)
        }
      }
      if (!isObject(finding.location)) problems.push(`${id}에 location이 없다`)
    }
  }

  if (!Array.isArray(snapshot.openQuestions)) problems.push('openQuestions가 배열이 아니다')
  else if (snapshot.openQuestions.some(question => !isObject(question) || !nonEmpty(question.source))) problems.push('openQuestions에 source 없는 항목이 있다')

  if (!Array.isArray(snapshot.inputs)) problems.push('inputs가 배열이 아니다')
  else {
    for (const input of snapshot.inputs) {
      if (!isObject(input) || !INPUT_ROLES.includes(input.role) || !nonEmpty(input.path) || !HEX_DIGEST.test(String(input.sha256))) {
        problems.push(`inputs 항목은 role(${INPUT_ROLES.join('/')})·path·sha256을 갖는다: ${JSON.stringify(input)}`)
      }
    }
  }
  if (!Array.isArray(snapshot.notes) || snapshot.notes.some(note => typeof note !== 'string')) problems.push('notes가 문자열 배열이 아니다')
  return problems
}

/**
 * 파일 내용을 스냅숏으로 읽는다. `{ value }` 또는 `{ error }`다 — 둘 다는 없다.
 *
 * 비었거나, 잘렸거나, 버전이 다르면 **값을 돌려주지 않는다.** 읽지 못한 스냅숏을 빈 리뷰로
 * 바꾸면 "이전 리뷰에 지적이 없었다"가 되고, 이전 지적이 전부 해결된 것처럼 보인다.
 */
export function parseSnapshot(text) {
  if (typeof text !== 'string' || !text.trim()) return { error: '스냅숏 파일이 비어 있다' }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { error: `스냅숏이 JSON이 아니다(잘렸을 수 있다): ${error.message}` }
  }
  const problems = snapshotProblems(parsed)
  if (problems.length) return { error: `스냅숏을 읽을 수 없다:\n  - ${problems.join('\n  - ')}` }
  return { value: parsed }
}

/**
 * 임시 파일에 쓰고, 다시 읽어 확인한 뒤, 이름을 바꿔 교체한다.
 *
 * 그 자리에 바로 쓰면 쓰다 멈춘 순간 앞의 정상 스냅숏이 사라지고 반쪽 파일이 남는다.
 * 쓰기 전에 계약을 보고, 쓴 뒤에 읽어서 같은지 본다 — 디스크가 차서 일부만 쓰인 경우는
 * 쓰기 호출이 성공해도 일어난다. 어느 단계든 실패하면 임시 파일을 지우고 던지며, 앞의
 * 파일은 그대로다.
 *
 * 다른 실행(`run.runId`가 다른)의 정상 스냅숏은 덮지 않는다. 깨진 파일은 덮는다 — 그것은
 * 보존할 값이 없다.
 */
export function writeSnapshotAtomic(path, snapshot, fs = nodeFs) {
  const problems = snapshotProblems(snapshot)
  if (problems.length) throw new Error(`계약에 맞지 않는 스냅숏은 쓰지 않는다:\n  - ${problems.join('\n  - ')}`)
  if (fs.existsSync(path)) {
    const existing = parseSnapshot(fs.readFileSync(path, 'utf8'))
    if (existing.value && existing.value.run.runId !== snapshot.run.runId) {
      throw new Error(`${path}는 다른 실행(${existing.value.run.runId})의 스냅숏이다 — 덮지 않는다`)
    }
  }
  writeTextAtomic(path, `${JSON.stringify(snapshot, null, 2)}\n`, { fs, verify: written => parseSnapshot(written).error })
}

const STATUS_TEXT = {
  complete: '완료',
  partial: '부분 완료 — `FAILED orchestration`, 완료된 리뷰로 요약하지 않는다',
  failed: '실패 — `FAILED orchestration`, 수집한 모듈 결과가 없다',
}
const MISSING_TEXT = {
  'no-record': '결과 없음 — 작업 대장이 내준 기록(`module.start`)도 끝 기록(`module.done`)도 없다',
  // `module.start`는 작업 대장이 모듈을 내줄 때 적는다 — 리뷰어가 뜬 시각이 아니다(2026-11-25 실행은 24분 차이)
  unfinished: '결과 없음 — 작업 대장이 내줬지만 끝 기록(`module.done`)이 없다 — 리뷰어를 띄우기 전에 멈췄거나, 도중에 끊겼거나, 결과를 받지 못했다',
  'status-outside-list': '결과 없음 — `module.done`의 status가 ok도 failed도 아니다',
  'not-collected': '결과 없음 — 성공으로 기록됐지만 수집되지 않았다',
  halted: '결과 없음 — 디스패치를 멈춰 띄우지 않았다',
}
const HALT_TEXT = {
  'max-tasks': '호출 한도를 다 썼다',
  'max-duration': '시간 상한이 지났다',
  user: '사용자가 멈췄다',
  'agent-unavailable': '리뷰 에이전트가 없다',
}
const short = id => (typeof id === 'string' && OBJECT_ID.test(id) ? id.slice(0, 12) : String(id))

function driftDetailProblems(snapshot) {
  const detail = snapshot.driftDetail
  if (!isObject(detail)) return ['driftDetail이 객체가 아니다']
  const problems = []
  const paths = value => Array.isArray(value) && value.every(nonEmpty)
  const filesOk = detail.files === null
    ? detail.fileCount === null
    : paths(detail.files) && count(detail.fileCount) && detail.fileCount >= detail.files.length
  if (!filesOk) problems.push('driftDetail.files · fileCount가 맞지 않는다 — 재지 못했으면 둘 다 null이다')
  if (detail.newCommits !== null && !count(detail.newCommits)) problems.push('driftDetail.newCommits가 0 이상의 정수도 null도 아니다')
  if (typeof detail.verified !== 'boolean') problems.push('driftDetail.verified가 참·거짓이 아니다')
  if (detail.inScope !== null && !paths(detail.inScope)) problems.push('driftDetail.inScope가 경로 배열도 null도 아니다')
  if (!paths(detail.findings)) problems.push('driftDetail.findings가 후보 ID 배열이 아니다')
  const checkpointOk = point => isObject(point) && DRIFT_CHECKPOINTS.has(point.phase) && (point.sinceStartSec === null || count(point.sinceStartSec)) && typeof point.same === 'boolean'
  if (!Array.isArray(detail.checkpoints) || !detail.checkpoints.every(checkpointOk)) problems.push('driftDetail.checkpoints가 { phase, sinceStartSec, same }의 배열이 아니다')
  const moved = (snapshot.drift ?? []).some(entry => entry?.field === 'head' || entry?.field === 'worktree')
    || (Array.isArray(detail.checkpoints) && detail.checkpoints.some(point => point?.same === false))
  if (!moved) problems.push('driftDetail은 head나 worktree가 바뀌었거나 단계 끝에 잰 대상이 시작 때와 달랐던 스냅숏에만 있다')
  return problems
}

const checkpointAt = point => `${DRIFT_CHECKPOINTS.get(point.phase).name} 끝${point.sinceStartSec === null ? '' : `(${point.sinceStartSec.toLocaleString('en-US')}초)`}`

/**
 * 무엇이 바뀌었는지 — `head \`a\` → \`b\`(커밋 1개)` 꼴. 시작한 커밋이 지금 커밋의 조상이 아니면 그렇게 적는다. 끝의 HEAD와
 * 작업 트리가 시작 때와 같은데 단계 끝에 달랐으면 도중에 바뀌었다가 돌아왔다고 적는다.
 */
export function driftChangesText(snapshot) {
  const detail = snapshot.driftDetail
  const parts = (snapshot.drift ?? []).map(entry => {
    const base = `${entry.field} ${codeSpan(short(entry.recorded))} → ${codeSpan(short(entry.current))}`
    if (entry.field !== 'head' || !detail || detail.files === null) return base
    return detail.newCommits === null ? `${base}(시작한 커밋이 지금 커밋의 조상이 아니다)` : `${base}(커밋 ${detail.newCommits}개)`
  })
  const finalMoved = (snapshot.drift ?? []).some(entry => entry.field === 'head' || entry.field === 'worktree')
  if (detail && !finalMoved) parts.unshift('도중에 바뀌었다가 지금은 시작 때와 같다(HEAD · 작업 트리)')
  return parts.join(' · ')
}

/**
 * 시작 때 코드를 읽은 쪽(`before`)과 바뀐 코드를 읽었을 수 있는 쪽(`after`). 마지막으로 시작 때와 같았던 단계 끝까지 끝난
 * 단계에서 코드를 읽은 쪽은 시작 때 코드를 읽었고, 그 뒤 단계에서 읽는 쪽은 바뀐 코드를 읽었을 수 있다. 검증자는 검증을
 * 돌린 실행에서만 센다(`verified` — 그 값이 없는 예전 기록은 돌린 것으로 본다). 종합은 코드를 읽지 않는다.
 */
export function driftReaders(detail) {
  const points = detail.checkpoints ?? []
  const firstChanged = points.findIndex(point => !point.same)
  const lastSame = firstChanged === -1 ? points.at(-1) : points[firstChanged - 1]
  const cut = lastSame ? CHECKPOINT_ORDER.indexOf(lastSame.phase) : -1
  const reading = CHECKPOINT_ORDER.filter(phase => {
    const stage = DRIFT_CHECKPOINTS.get(phase)
    return stage.reader && (!stage.needsVerification || detail.verified !== false)
  })
  const readersOf = phases => phases.map(phase => DRIFT_CHECKPOINTS.get(phase).reader)
  return {
    before: readersOf(reading.filter(phase => CHECKPOINT_ORDER.indexOf(phase) <= cut)),
    after: readersOf(reading.filter(phase => CHECKPOINT_ORDER.indexOf(phase) > cut)),
  }
}

/**
 * 언제 바뀌었는지 — 단계 끝에 잰 대상으로 가른다(`driftReaders`). 단계 끝 사이에 바뀌었다가 돌아온 것은 기록으로 알 수 없다.
 */
export function driftTimingText(detail) {
  const points = detail.checkpoints ?? []
  if (!points.length) return '언제 바뀌었는지는 기록에 없다 — 단계가 끝날 때 잰 대상이 없다.'
  const { before, after } = driftReaders(detail)
  const who = list => list.join('와 ')
  const firstChanged = points.findIndex(point => !point.same)
  if (firstChanged === -1) {
    const later = after.length ? ` ${who(after)}는 바뀐 코드를 읽었을 수 있다.` : ''
    return `${checkpointAt(points.at(-1))}까지 대상은 시작 때와 같았다 — ${who(before)}는 시작 때 코드를 읽었다. 바뀐 것은 그 뒤다.${later}`
  }
  const first = points[firstChanged]
  if (firstChanged === 0) {
    return `${checkpointAt(first)}에 이미 바뀌어 있었다 — ${who(after)}가 시작 때 코드와 바뀐 코드 중 어느 쪽을 읽었는지 기록으로 가를 수 없다.`
  }
  const read = after.length
    ? `${who(before)}는 시작 때 코드를 읽었고, ${who(after)}는 바뀐 코드를 읽었을 수 있다.`
    : `${who(before)}는 시작 때 코드를 읽었다. 그 뒤에 코드를 읽은 단계는 없다 — 종합은 코드를 다시 읽지 않는다.`
  return `${checkpointAt(points[firstChanged - 1])}까지는 시작 때와 같았고 ${checkpointAt(first)}에는 바뀌어 있었다 — ${read}`
}

/** 바뀐 파일에 있는 지적 — 리포트의 규칙 ID와 위치로 적는다(후보 ID는 리포트에서 찾을 수 없다). */
export function driftFindingRefs(snapshot) {
  const ids = new Set(snapshot.driftDetail?.findings ?? [])
  return (snapshot.findings ?? [])
    .filter(finding => ids.has(finding.candidateId))
    .map(finding => `${codeSpan(finding.ruleId)} ${codeSpan(`${finding.location.path}${finding.location.line ? `:${finding.location.line}` : ''}`)}`)
}

/** 바뀐 파일 · 리뷰 범위와 겹치는 파일 · 그 파일의 지적. */
export function driftFilesText(snapshot, { limit = 10 } = {}) {
  const detail = snapshot.driftDetail
  if (detail.files === null) return '바뀐 파일은 재지 못했다.'
  if (detail.fileCount === 0) return '파일 내용은 시작 때와 같다 — 다시 리뷰할 파일은 없다.'
  const how = '시작 때의 작업 트리(커밋하지 않은 변경 포함)와 지금 작업 트리를 견줬다'
  const shown = detail.files.slice(0, limit)
  const rest = detail.fileCount - shown.length
  const scope = detail.inScope === null ? '' : ` — 리뷰 범위 안 ${detail.inScope.length}개`
  const refs = driftFindingRefs(snapshot)
  const findings = refs.length ? `그 파일에 있는 지적: ${refs.join(' · ')}.` : '그 파일에 있는 지적은 없다.'
  return `바뀐 파일 ${detail.fileCount}개(${how}): ${shown.map(codeSpan).join(' · ')}${rest > 0 ? ` 외 ${rest}개` : ''}${scope}. ${findings}`
}

const PREVIOUS_STATUS_TEXT = { persisting: '미해결', resolved: '해결 확인', recheck: '재확인 필요' }
const RECHECK_REASON_TEXT = {
  ambiguous: '같은 규칙·같은 자리에 지적이 여럿이라 어느 것과 이어지는지 모른다',
  'location-unverified': '위치를 확인하지 못한 지적이라 잇지 못했다',
  'not-reviewed': '이번 실행에서 이 지적을 낸 모듈의 결과가 없다',
  'rule-changed': '규칙 문서가 바뀌었다',
  'file-deleted': '파일이 지워졌다',
  absent: '이번 리뷰가 같은 자리에서 다시 내지 않았다',
  'previous-not-reviewed': '이전 리뷰가 이 모듈을 검토하지 않았다',
  'claim-unavailable': '이전 지적의 글을 읽지 못했다',
  'verification-off': '검증을 끈 실행이라 재확인하지 않았다',
  'no-recheck-verdict': '재확인 판정을 받지 못했다',
  'recheck-needs-context': '재확인 검증자가 파일 밖을 봐야 한다고 했다',
  'recheck-unlocated': '재확인 검증자가 해결을 막는 코드의 위치를 대지 못했다',
  'recheck-location-wrong': '재확인 검증자가 결함은 남아 있고 위치만 다르다고 했다 — 해결이 아니다',
  'identity-unconfirmed': '같은 자리의 이번 지적과 같은 결함인지 확인하지 못했다',
  'identity-different': '같은 자리의 이번 지적은 다른 결함이다 — 이 지적은 따로 재확인해야 한다',
  'current-rejected': '이어진 이번 지적을 교차검증이 반박했다 — 해결인지는 따로 재확인해야 한다',
  'current-scope-open': '이어진 이번 지적의 검증이 범위를 확정하지 못했다',
  'current-unverified': '이어진 이번 지적의 검증이 판정을 내지 못했다',
}

/** 이전 리뷰와 비교한 결과의 블록. 이어진 미해결 지적은 이번 상세 지적에 있으므로 표에는 나머지만 싣는다. */
function comparisonMarkdown(comparison) {
  const { counts, current, previous } = comparison
  const lines = [
    `**이전 리뷰와 비교** — 이전 실행 ${codeSpan(previous.runId)}(HEAD ${codeSpan(short(previous.head))})의 지적 ${comparison.entries.length}개: 미해결 ${counts.persisting} · 해결 확인 ${counts.resolved} · 재확인 필요 ${counts.recheck}. 이번 지적: 신규 ${current.new} · 이전 지적과 이어짐 ${current.linked} · 재확인 필요 ${current.recheck}.`,
    '',
    `재사용 ${comparison.reused} — 이번 실행은 적용 대상 모듈을 모두 다시 리뷰했다. 이전 결과를 가져다 쓰지 않았다. 해결 확인은 그 지적을 지금 코드로 다시 판정해 막는 코드의 위치를 댄 것뿐이다 — 이번에 안 나왔다는 것은 해결의 증거가 아니다.`,
  ]
  if (comparison.carried) lines.push('', `이전 실행이 계속 추적하던 지적 ${comparison.carried}개를 이어받아 함께 비교했다.`)
  if (comparison.recheck === 'verification-off') lines.push('', '검증을 끈 실행이라 이전 지적을 재확인하지 않았다 — 이어지지 않은 이전 지적은 모두 재확인 필요다.')
  if (typeof comparison.claims === 'string' && comparison.claims !== 'available') lines.push('', `이전 지적의 글을 읽지 못해 재확인 작업을 만들지 않았다: ${escapeProse(comparison.claims.replace(/^unavailable — /, ''))}`)
  const rows = comparison.entries.filter(entry => entry.status !== 'persisting' || (entry.basis !== 'linked' && entry.basis !== 'identity')).map(entry => {
    const detail = entry.status === 'resolved'
      ? `재확인 판정이 막는 코드를 댔다(${codeSpan(entry.rebuttalKind)})`
      : entry.status === 'persisting'
        ? '재확인 판정이 지금도 성립한다고 했다'
        : RECHECK_REASON_TEXT[entry.reason] ?? codeSpan(entry.reason)
    const first = entry.firstReason !== undefined && entry.firstReason !== entry.reason ? ` (처음 이유: ${RECHECK_REASON_TEXT[entry.firstReason] ?? codeSpan(entry.firstReason)})` : ''
    return `| ${codeSpan(entry.ref)} | ${codeSpan(entry.ruleId)} | ${PREVIOUS_STATUS_TEXT[entry.status]} | ${detail}${first} |`
  })
  if (rows.length) lines.push('', '| 이전 지적 | 규칙 | 상태 | 근거 |', '|------|------|------|------|', ...rows)
  return lines
}

/**
 * `실행 계획`에 붙일 블록. **스냅숏 객체만 읽는다** — 그래서 리포트의 블록과 JSON은 같은
 * 것을 말하고, 저장된 JSON에서 언제든 같은 블록을 다시 만들 수 있다.
 */
export function renderSnapshotMarkdown(snapshot) {
  const { counts, modules } = snapshot.scope
  // 적용 수가 무엇으로 이뤄졌는지 함께 적는다 — 2026-12-21 리포트는 "적용 20개"(번호 모듈 19 + 예외 패스)와 요약의 "번호
  // 모듈 19개"가 같은 리포트 안에서 달라 보였다
  const appliedOf = kind => modules.filter(module => module.kind === kind && module.state !== 'skipped' && module.state !== 'unknown').length
  const makeup = [['module', '번호 모듈'], ['digest', '압축 규칙 리뷰어'], ['pass', '특수 패스']]
    .map(([kind, text]) => [text, appliedOf(kind)]).filter(([, n]) => n > 0).map(([text, n]) => `${text} ${n}`).join(' · ')
  const lines = [
    `**검토 상태: ${STATUS_TEXT[snapshot.status]}** — 적용 ${counts.applied}개${makeup ? `(${makeup})` : ''} 중 수집 ${counts.ok} · \`FAILED\` ${counts.failed} · 결과 없음 ${counts.missing} (띄우지 않음: \`SKIPPED\` ${counts.skipped} · \`UNKNOWN\` ${counts.unknown})`,
  ]
  const rows = modules.filter(module => module.state !== 'ok').map(module => {
    const reason = module.state === 'failed'
      ? `시도 ${module.attempt}${module.failureClass !== undefined ? ` · ${codeSpan(module.failureClass)}` : ''}${module.cancelReason !== undefined ? ` · ${HALT_TEXT[module.cancelReason] ?? codeSpan(module.cancelReason)}` : ''}`
      : module.state === 'missing'
        ? `${MISSING_TEXT[module.reason]}${module.reason === 'halted' ? ` (${HALT_TEXT[module.haltReason] ?? codeSpan(module.haltReason)})` : ''}`
        : module.reason !== undefined ? escapeCell(module.reason) : '사유가 기록되지 않았다'
    const state = { failed: '`FAILED`', missing: '결과 없음', skipped: '`SKIPPED`', unknown: '`UNKNOWN`' }[module.state]
    return `| ${codeSpan(module.name)} | ${state} | ${module.state === 'missing' ? reason.replace(/^결과 없음 — /, '') : reason} |`
  })
  if (rows.length) lines.push('', '| 모듈 | 상태 | 사유 |', '|------|------|------|', ...rows)
  // 워크플로우가 덧붙이던 줄 — 2.31.7까지 오케스트레이터가 틀을 보고 썼다. 같은 사실이라 여기서 쓴다
  if (modules.some(module => module.kind === 'digest')) {
    lines.push('', '리뷰어 하나(`fast`)가 압축 규칙 · 공통 규칙 · 정확성 기준을 한 패스에서 봤다 · 교차검증: 꺼짐(fast는 하지 않는다).')
  } else if (snapshot.run?.workflow === 'full') {
    // `10-principles`는 모듈 표에 없다 — 빠진 것이 아니라 독립 패스로 돌지 않는다(2026-12-21 사용자 질문: "10번은 왜 없나")
    lines.push('', '`10-principles`(개발 원칙)는 독립 패스로 띄우지 않는다 — 교차검증 뒤 종합 단계에서 서로 다른 모듈의 지적을 공통 원인으로 묶는 데 쓰고, 결과는 `요약`의 공통 원인 묶음이다.')
  }

  const halted = snapshot.dispatch?.halted
  if (halted?.reason === 'agent-unavailable') {
    // 리뷰 에이전트가 없어 멈춘 실행(C-6) — 결과 없는 모듈을 "지적 없음"으로 읽지 않게 첫 줄에서 말한다
    lines.push('', `**리뷰 에이전트가 없어 리뷰를 멈췄다** — 호스트에서 \`react-code-review-plugin:rule-module-reviewer\`를 띄울 수 없었다(${codeSpan(halted.at)}). 표의 모듈은 검토하지 않았다 — 지적 없음이 아니다. 호스트의 플러그인·에이전트 설정을 고친 뒤 새 실행으로 다시 리뷰한다(C-6).`)
  } else if (halted) {
    lines.push('', `**디스패치를 멈췄다** — ${HALT_TEXT[halted.reason] ?? codeSpan(halted.reason)}(${codeSpan(halted.at)}). 멈춘 뒤 띄우지 못한 모듈과 검증 작업은 이 실행이 검토하지 않은 범위다 — 판정을 받지 못한 지적은 \`검증 실패\`로 표시된다.`)
  }

  if (snapshot.comparison) lines.push('', ...comparisonMarkdown(snapshot.comparison))

  const { target, run } = snapshot
  const worktree = target.worktree === 'clean' ? 'clean' : `커밋하지 않은 변경 ${target.dirtyFiles}개 (${codeSpan(target.worktree.slice(0, 19))}…)`
  lines.push('', `검토 대상: HEAD ${codeSpan(short(target.head))} · 작업 트리 ${worktree} · base ${codeSpan(target.base)} (${'baseHead' in target ? `끝 ${codeSpan(short(target.baseHead))}` : '끝 SHA 미기록'} · merge-base ${codeSpan(short(target.mergeBase))}) · 실행 ID ${codeSpan(run.runId)}`)
  // 뺀 범위는 "검토 상태: 완료" 옆에 있어야 한다 — 없으면 백엔드까지 검토한 것으로 읽힌다(C-5)
  if (target.outside) {
    lines.push('', `**검토 안 함 ${target.outside.files}개** — React 규칙이 다루지 않는 언어의 파일이라 지적 대상에서 뺐다: ${outsideSummary({ outside: target.outside.files, otherApps: target.outside.otherApps }, codeSpan)}. 지적 없음이 아니다 — 이 실행은 이 파일들을 검토하지 않았다(C-5).`)
  }
  // base가 앞서 나가 같은 파일을 바꿨으면 도구 결과를 읽는 법이 달라진다(C-6). 리뷰 diff에는 보이지 않는 사실이라 여기서 적는다.
  if (target.baseAhead > 0 && target.baseOverlapCount > 0) {
    const shown = target.baseOverlap.slice(0, 5).map(codeSpan).join(', ')
    const rest = target.baseOverlapCount - Math.min(5, target.baseOverlap.length)
    // 도구를 돌렸는지는 기록(`tools`)으로 정한다. 2026-11-10 fast 실행은 도구를 돌리지 않았는데 "돌았다"고 그렸다.
    // 도구가 모두 통과한 실행에도 맞는 문장이어야 한다 — 이 스냅숏은 도구의 통과·실패를 싣지 않는다
    const sortOut = '실패가 있으면 그것이 base를 따라잡지 않은 탓인지는 이 브랜치를 base에 합친 트리에서 다시 돌려 봐야 가릴 수 있다 — 파일이 겹친다는 것만으로 이 변경의 실패가 아니라고 하지 않는다(C-6).'
    const toolLine = !Array.isArray(snapshot.tools)
      ? `lint·typecheck·test를 돌렸다면 base를 따라잡지 않은 HEAD에서 돈 것이다. ${sortOut}`
      : snapshot.tools.length
        ? `${snapshot.tools.map(codeSpan).join('·')}는 base를 따라잡지 않은 HEAD에서 돌았다. ${sortOut}`
        : '도구(lint·typecheck·test)는 돌리지 않았다 — 이 실행이 본 코드는 base를 따라잡지 않은 HEAD다. base에 합친 뒤에도 같은지는 합친 트리에서 다시 봐야 안다(C-6).'
    lines.push('', `**base가 앞서 있다** — ${codeSpan(target.base)}이 merge-base 뒤로 ${target.baseAhead}커밋 앞서 있고, 이 브랜치와 같은 파일 ${target.baseOverlapCount}개를 바꿨다: ${shown}${rest > 0 ? ` 외 ${rest}개` : ''}. ${toolLine}`)
  } else if (target.baseAhead > 0) {
    lines.push('', `base ${codeSpan(target.base)}이 merge-base 뒤로 ${target.baseAhead}커밋 앞서 있다 — 이 브랜치가 바꾼 파일은 건드리지 않았다.`)
  }
  if (snapshot.reuse) lines.push('', reuseLine(snapshot.reuse, target, snapshot.verification?.state))
  if (snapshot.drift.length || snapshot.driftDetail) {
    const detail = snapshot.driftDetail
    const changes = driftChangesText(snapshot)
    if (detail) {
      lines.push('', `**검토 도중 대상이 바뀌었다** — ${changes}. ${driftTimingText(detail)}`, '', driftFilesText(snapshot))
      if (detail.checkpoints.length) {
        lines.push('', `단계 끝에 잰 대상: ${detail.checkpoints.map(point => `${checkpointAt(point)} ${point.same ? '같음' : '다름'}`).join(' · ')}.`)
      }
    } else {
      lines.push('', `**검토 도중 대상이 바뀌었다** — ${changes}. 이 실행의 결과는 한 시점의 코드에 대한 것이 아니다.`)
    }
  }
  lines.push('', `출처: \`review-snapshot.mjs\` · ${codeSpan(`.timing/${run.name}.snapshot.json`)}`)
  return lines.join('\n')
}

const REUSE_SNAPSHOT_STATES = ['done', 'lost', 'timed-out', 'running', 'planned', 'unplanned']
const REUSE_MISSED_CAUSES = ['failed', 'error', 'limit']
const REUSE_MISSED_LIMIT = 20
const REUSE_STATUS_TEXT = [['complete', '완료'], ['partial', '부분 완료'], ['failed', '실패']]

/** 기존 구현 검색 줄. 수와 문장은 기록에서 나온다 — 오케스트레이터가 다시 쓰지 않는다. */
function reuseLine(reuse, target, verificationState) {
  const unanswered = '05는 검색 근거 없이 돌았다.'
  if (reuse.state === 'done' && reuse.status === 'not-applicable') return '**기존 구현 검색** — 검색 대상이 없다. 리뷰 파일마다 제외 사유를 남겼다.'
  if (reuse.state === 'done' && reuse.status === 'failed') return `**기존 구현 검색이 실패했다**${reuse.reason ? ` (${reuse.reason})` : ''}${reuse.problems?.length ? ` — ${reuse.problems.join('; ')}` : ''}. ${unanswered}`
  if (reuse.state !== 'done') {
    const why = reuse.reason ?? (reuse.state === 'running' ? '검색이 아직 돌고 있다' : reuse.state)
    return `**기존 구현 검색이 ${reuse.started ? '끝나지 않았다' : '돌지 않았다'}** — ${why}. ${unanswered}`
  }
  const targets = reuse.targets ?? {}
  const total = Object.values(targets).reduce((sum, value) => sum + value, 0)
  const parts = REUSE_STATUS_TEXT.filter(([key]) => targets[key]).map(([key, text]) => `${text} ${targets[key]}`).join(' · ')
  const omittedParts = reuse.omitted ? [
    reuse.omitted.candidates ? `생략한 후보 ${reuse.omitted.candidates}개` : null,
    reuse.omitted.hits ? `hit ${reuse.omitted.hits}개` : null,
    reuse.omitted.quotes ? `잘린 원문 ${reuse.omitted.quotes}개` : null,
  ].filter(Boolean) : []
  const omitted = omittedParts.length ? ` (상한으로 ${omittedParts.join(' · ')})` : ''
  const by = reuse.partialBy
  const reached = by ? REUSE_LIMIT_TEXT.filter(([key]) => by[key]).map(([key]) => `${reuseLimitLabel(key, reuse.limits)}에 ${by[key]}개`).join(' · ') : ''
  const reachedText = `${reached ? ` 부분 완료 대상이 닿은 상한: ${reached}${by.quoteOnly ? `(원문 길이만 닿고 오류가 없는 대상 ${by.quoteOnly}개는 후보를 다 받았다)` : ''}.` : ''}${by?.limitedWithErrors ? ` 상한에 닿고 검색 일부도 오류로 끝난 대상 ${by.limitedWithErrors}개.` : ''}${by?.errorsOnly ? ` 상한이 아니라 검색 일부가 오류로 끝나 부분 완료인 대상 ${by.errorsOnly}개.` : ''}${targets.failed ? ` 실패한 대상 ${targets.failed}개는 git 검색이 한 번도 끝나지 않았다 — 상한이 아니다.` : ''}`
  const where = `HEAD ${codeSpan(short(target.head))}${'baseHead' in target && target.baseHead !== target.mergeBase ? ` · base 끝 ${codeSpan(short(target.baseHead))}` : ''}`
  // 검증을 끈 실행은 그 지적을 검증하지 않았다 — 보냈다고 쓰지 않는다(C-6B)
  const verification = !reuse.verification?.crossFileEvidence ? ''
    : verificationState === 'disabled'
      ? ` 다른 파일과 견준 05-7 지적 ${reuse.verification.crossFileEvidence}개 — 검증을 끈 실행이라 검증하지 않았다.`
      : ` 다른 파일과 견준 05-7 지적 ${reuse.verification.crossFileEvidence}개를 검증으로 보냈다(검증 작업 ${reuse.verification.verificationTasksAdded >= 0 ? '+' : ''}${reuse.verification.verificationTasksAdded}).`
  const missed = reuse.givenTo05 === false ? ' 다만 05는 이 결과가 나오기 전에 돌아 검색 근거 없이 리뷰했다.' : ''
  return `**기존 구현 검색** — 검색 대상 ${total}개 중 ${parts || '0'}${omitted}.${reachedText} ${where}에서 찾았다.${missed}${verification}`
}
