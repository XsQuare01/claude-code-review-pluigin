// 리포트 조각 — 조립(`assemble-report.mjs`)이 틀에 끼우는 파일들과, 그 파일이 이 실행의 것인지 보는 검사.
//
// 조립과 흐름(`review-flow.mjs`)이 같은 검사를 쓴다. 흐름은 조각이 다 맞을 때만 조립 단계를 내준다 — 2.29.5
// 처음 판은 `render.start`만 보고 조립으로 넘어가, 스냅숏 생성이 실패해 조각이 하나도 없는데도 조립을 시켰다
// (PR #116 리뷰에서 재현). 검사가 둘로 갈라지면 흐름은 넘기고 조립은 거부하는 자리가 다시 생긴다.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { codeSpan } from '../render-findings.mjs'
import { readJsonFile } from './read-text.mjs'
import { verdictCode } from './report-sections.mjs'

/**
 * 조립이 기록에서 쓰는 섹션(`lib/report-sections.mjs`). 틀에는 자리표시자 줄만 둔다.
 * `from`은 거부 메시지에 쓴다.
 */
export const SECTION_SLOTS = [
  { name: 'verdict', from: 'assemble-report.mjs가 쓰는 판정' },
  { name: 'summary', from: 'assemble-report.mjs가 쓰는 요약' },
  { name: 'tools', from: 'assemble-report.mjs가 쓰는 도구 실행 결과' },
  { name: 'followups', from: 'assemble-report.mjs가 쓰는 미해결 / 후속 확인' },
]

/** 스크립트만 쓰는 섹션 — 틀의 이 헤딩 아래에는 자리표시자 줄만 둔다. */
export const SCRIPT_SECTIONS = ['판정', '실행 계획', '요약', '도구 실행 결과', '미해결 / 후속 확인']

// 리포트 독자가 모르는 내부 이름. 2026-12-21 두 리포트의 오케스트레이터 문장에 `rollout-shadow`(교차검증 단계 이름)와
// `contract-provider`(프로파일 조건 이름)가 그대로 들어갔다.
const INTERNAL_TERMS = [
  [/\b(rollout-shadow|active-deletion)\b/, name => `내부 단계 이름 \`${name}\` — 지적의 교차검증 표기(\`반박됨 — 관찰 중\` 등)로 쓴다`],
  [/\b(contract-provider|server-code)\b/, name => `프로파일 조건 이름 \`${name}\` — 무엇을 판정했는지 말로 쓴다(예: 「외부에 계약(API · IPC · 공개 패키지)을 제공하는지 판정하지 않음」)`],
  [/\b(post-verification-synthesis|deletionAllowingKinds|SKIP-VERIFY|needs-context|not-eligible|verification-unavailable|scope-open)\b/, name => `내부 값 \`${name}\` — 리포트의 표기로 쓴다`],
  // 아래 셋은 code span 안에 있어도 틀린 말이다 — 명령이나 경로를 옮겨 적은 것일 수 없다
  [/\b((?:\d\d|[A-Z]{1,3})-\d+#\d+)\b/, id => `후보 ID \`${id}\` — \`#n\`은 내부 시도 번호라 리포트에서 찾을 수 없다. 리포트의 규칙 ID로 쓴다`, { whole: true }],
  [/(반박 후 정책상 유지)/, () => '옛 표기 「반박 후 정책상 유지」 — 교차검증 표기 `반박됨 — 관찰 중`으로 쓴다', { whole: true }],
  [/(중복 검색)/, () => '「중복 검색」 — 스냅숏과 같은 이름 「기존 구현 검색」으로 쓴다', { whole: true }],
]

/**
 * 오케스트레이터가 쓴 줄(제목 · 리뷰 기준 · 타임라인 검사 결과)에서 리포트 독자가 모르는 말과 채우지 않은 칸을 찾는다.
 * 내부 이름은 code span 안을 보지 않는다 — 명령이나 경로를 옮겨 적은 것일 수 있다. 후보 ID와 옛 표기는 줄 전체를 본다.
 *
 * @param {string[]} lines
 * @returns {string[]} 찾은 것마다 한 문장
 */
export function lintOrchestratorText(lines) {
  const found = []
  for (const line of lines) {
    const prose = line.replace(/`[^`]*`/g, '')
    for (const [pattern, message, { whole = false } = {}] of INTERNAL_TERMS) {
      const match = (whole ? line : prose).match(pattern)
      if (match) found.push(message(match[1]))
    }
    // 틀의 칸 설명(`{…}`)이 그대로 남았다
    const slot = prose.match(/\{[^{}\n]*[가-힣][^{}\n]*\}/)
    if (slot) found.push(`채우지 않은 칸 ${JSON.stringify(slot[0].slice(0, 40))}`)
  }
  return [...new Set(found)]
}

const sha256 = text => createHash('sha256').update(text).digest('hex')

/** 렌더 결과(`render.json`)가 이 실행 · 이 상세 지적의 것인지. 맞으면 null. */
export function renderFactsProblem({ dir, run, runId, findingsText }) {
  const path = join(dir, '.timing', `${run}.render.json`)
  const rerun = `render-findings.mjs --dir … --run ${run} --out으로 상세 지적을 다시 쓴다(렌더러가 함께 쓴다)`
  if (!existsSync(path)) return { problem: `${path}이 없다 — ${rerun}` }
  let facts
  try {
    facts = readJsonFile(path)
  } catch (error) {
    return { problem: `${path}을 읽지 못했다(${error.message}) — ${rerun}` }
  }
  if (facts?.runId !== runId) return { problem: `${path}은 다른 실행(${facts?.runId})의 렌더 결과다 — ${rerun}` }
  if (typeof findingsText === 'string' && facts.findingsSha256 !== sha256(findingsText)) {
    return { problem: `${path}은 지금의 상세 지적(.timing/${run}.findings.md)과 다른 렌더의 결과다 — ${rerun}` }
  }
  if (!Array.isArray(facts.entries)) return { problem: `${path}에 entries가 없다 — ${rerun}` }
  return { facts }
}

/** 스냅숏 JSON이 이 실행의 것인지. 맞으면 null. */
export function snapshotJsonProblem({ dir, run, runId }) {
  const path = join(dir, '.timing', `${run}.snapshot.json`)
  const rerun = `review-snapshot.mjs --dir … --run ${run} --out으로 다시 쓴다`
  if (!existsSync(path)) return { problem: `${path}이 없다 — ${rerun}` }
  let snapshot
  try {
    snapshot = readJsonFile(path)
  } catch (error) {
    return { problem: `${path}을 읽지 못했다(${error.message}) — ${rerun}` }
  }
  if (snapshot?.run?.runId !== runId) return { problem: `${path}은 다른 실행(${snapshot?.run?.runId})의 스냅숏이다 — ${rerun}` }
  if (typeof snapshot.status !== 'string' || !Array.isArray(snapshot.scope?.modules)) return { problem: `${path}에 status · scope.modules가 없다 — ${rerun}` }
  return { snapshot }
}

/**
 * 판정 · 요약 · 도구 실행 결과 · 미해결의 재료. 문제가 있으면 `{ problem }`.
 * 도구 결과(tools.json)는 없어도 된다 — 도구를 돌리지 않은 실행이다.
 */
export function sectionInputs({ dir, run, runId, findingsText, events }) {
  const rendered = renderFactsProblem({ dir, run, runId, findingsText })
  if (rendered.problem) return rendered
  const snap = snapshotJsonProblem({ dir, run, runId })
  if (snap.problem) return snap
  const toolsPath = join(dir, '.timing', `${run}.tools.json`)
  let tools = null
  if (existsSync(toolsPath)) {
    try {
      tools = readJsonFile(toolsPath)
    } catch (error) {
      return { problem: `${toolsPath}을 읽지 못했다(${error.message}) — review-tool.mjs --wait --out으로 다시 받는다` }
    }
  }
  // 기록을 주면(조립) 기록의 도구 호출이 모두 도구 결과에 있는지 본다. 판정만 다시 고를 때(`recomputedVerdict`)는
  // 도구 결과를 쓰지 않으므로 주지 않는다.
  if (Array.isArray(events)) {
    const missing = toolCallsWithoutResult(events, tools)
    if (missing.length) {
      return { problem: `도구 호출 ${missing.map(call => `${call.name}(${call.callId})`).join(', ')}의 결과가 ${tools ? `${toolsPath}에 없다` : `없다(${toolsPath}이 없다)`} — review-tool.mjs --dir … --run ${run} --wait --out "${toolsPath}"로 받은 뒤 다시 조립한다. 받지 않으면 돈 도구가 리포트에 「실행하지 않음」으로 실린다` }
    }
  }
  return { value: { facts: rendered.facts, snapshot: snap.snapshot, tools } }
}

/**
 * 기록에서 띄운(`tool.start`·`tool.queued`) 도구 호출 가운데 도구 결과(`review-tool.mjs --wait --out`이 쓴 tools.json)의
 * `done` · `running` · `lost` 어디에도 없는 것. 기존 구현 검색(`reuse-search`)은 도구가 아니다 — 상태는 `reuse.*` 기록이 말한다.
 *
 * 2.31.8의 fast는 `--wait`에 `--out`을 주라고 하지 않아, 실패한 test가 기록에는 있는데 리포트는 fast 기본값의 「실행하지
 * 않음」을 실었다(PR #126 리뷰에서 재현). 조립이 이 목록이 비어 있지 않으면 쓰지 않는다.
 */
export function toolCallsWithoutResult(events, tools) {
  const received = new Set(['done', 'running', 'lost'].flatMap(key => (Array.isArray(tools?.[key]) ? tools[key] : [])).map(call => call?.callId).filter(Boolean))
  const seen = new Set()
  const missing = []
  for (const event of events) {
    if ((event?.phase !== 'tool.start' && event?.phase !== 'tool.queued') || event.name === 'reuse-search' || typeof event.callId !== 'string') continue
    if (seen.has(event.callId)) continue
    seen.add(event.callId)
    if (!received.has(event.callId)) missing.push({ name: event.name, callId: event.callId })
  }
  return missing
}

/**
 * 이 실행의 기록(렌더 결과 · 스냅숏)에서 다시 고른 판정. 조립이 고르는 값(`verdictCode`)과 같은 함수다.
 *
 * 기록(`review-timeline.mjs`)이 `render.wrote`를 받을 때 넘어온 판정을 이것과 맞춰 본다. 2.31.8까지는 조립이 낸 판정을
 * 오케스트레이터가 `render.wrote`에 옮겨 적었고, `run.end`는 그 옮겨 적은 값하고만 맞춰 봤다 — 조립은 `partial`을
 * 냈는데 둘 다 `blocking`으로 적으면 검사를 지나갔다(PR #126 리뷰에서 재현).
 *
 * @returns {{ verdict: string }|{ problem: string }}
 */
export function recomputedVerdict({ dir, run, runId }) {
  const findingsPath = join(dir, '.timing', `${run}.findings.md`)
  if (!existsSync(findingsPath)) return { problem: `${findingsPath}이 없다 — 상세 지적을 렌더하고 assemble-report.mjs로 조립한다` }
  const inputs = sectionInputs({ dir, run, runId, findingsText: readFileSync(findingsPath, 'utf8') })
  if (inputs.problem) return { problem: inputs.problem }
  return { verdict: verdictCode(inputs.value) }
}

/** 워크플로우가 받는 조각. full만 공통 원인 묶음(`synthesis`)을 받는다. */
export function reportParts(workflow) {
  return [
    { name: 'plan', from: 'review-snapshot.mjs --out' },
    { name: 'findings', from: 'render-findings.mjs --out' },
    ...(workflow === 'full' ? [{ name: 'synthesis', from: 'render-findings.mjs --dir … --run … --out' }] : []),
    { name: 'timeline', from: 'review-timeline.mjs --summary --out' },
  ]
}

/**
 * 조각 하나가 이 실행의 것인지 본다. 맞으면 null, 아니면 무엇이 틀렸고 무엇을 다시 돌리는지 적은 문장.
 *
 * 스냅숏 블록·상세 지적·공통 원인 묶음은 실행 ID를, 타임라인 표는 자기 사이드카 경로와 그때의 이벤트 수를 적는다.
 * 이름이나 개수 하나만 보면 다른 실행의 조각이 지나간다 — 이벤트 수가 같은 두 실행의 표를 바꿔 넣으니 조립이
 * 통과해 다른 브랜치의 기록이 리포트에 실렸다(PR #105 리뷰에서 재현).
 *
 * @param {string} name  조각 이름(plan·findings·synthesis·timeline)
 * @param {string} text  조각 내용(줄바꿈은 LF)
 * @param {{ run: string, runId: string, sidecar: string, eventCount: number, events?: object[], path: string }} ctx
 *   `events`를 주면 표를 뽑은 뒤 늘어난 기록이 조립의 `render.wrote`뿐인 경우를 같은 시점으로 본다.
 */
export function partProblem(name, text, { run, runId, sidecar, eventCount, events, path }) {
  const runIdMark = `실행 ID ${codeSpan(runId)}`
  if (name === 'plan') {
    if (!text.includes(`.timing/${run}.snapshot.json`) || !text.includes(runIdMark)) {
      return `${path}은 이 실행(${run}, ${runIdMark})의 스냅숏 블록이 아니다 — review-snapshot.mjs --dir … --run ${run} --out으로 다시 쓴다`
    }
    return null
  }
  if (name === 'synthesis') {
    return text.includes(runIdMark) ? null : `${path}은 이 실행(${runIdMark})의 공통 원인 묶음이 아니다 — render-findings.mjs --dir … --run ${run} --out을 다시 돌린다`
  }
  if (name === 'findings') {
    return text.includes(runIdMark) ? null : `${path}은 이 실행(${runIdMark})의 상세 지적이 아니다 — 이 실행의 routed 출력(.timing/${run}.routed.json)으로 render-findings.mjs --out을 다시 돌린다`
  }
  if (name === 'timeline') {
    const source = text.match(/> 출처: `([^`]+)` · 이벤트 (\d+)개 · 마지막 `([^`]+)`/)
    if (!source) return `${path}에 출처 줄이 없다 — review-timeline.mjs --summary --out이 쓴 표가 아니다`
    // 사이드카 경로는 `--dir`을 준 모양 그대로 적힌다. 같은 자리를 다르게 쓴 것(상대·절대, 구분자, Windows의 대소문자)은 같은 것으로 본다.
    const same = (a, b) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b))
    if (!same(source[1], sidecar)) {
      return `${path}은 다른 기록에서 뽑은 표다(${source[1]}) — 이 실행의 기록은 ${sidecar}다. review-timeline.mjs --dir … --run ${run} --summary --out을 다시 돌린다`
    }
    // `--summary`는 `render.start`를 남긴 뒤에 뽑는다(C-7). 그 뒤로 기록이 늘었거나 줄었으면 다른 시점의 표다 — 2026-09
    // 한 리포트가 교차검증 직후에 뽑은 4줄짜리 표를 실었고, 빠진 9줄에 두 번째로 긴 구간이 있었다. 기록은 덧붙이기만
    // 하므로 경로와 개수가 같으면 같은 기록이다.
    // 조립(`assemble-report.mjs`)이 리포트를 쓰고 남긴 `render.wrote`는 표를 낡게 하지 않는다 — 틀을 고쳐 다시 조립할 때
    // 그 줄 때문에 타임라인을 다시 뽑으라고 하면, 다시 뽑은 표에는 조립한 기록이 들어가 리포트가 리포트를 싣는다.
    const counted = Number(source[2])
    const grownByAssembly = Array.isArray(events) && counted <= events.length && events.slice(counted).every(event => event?.phase === 'render.wrote')
    if (counted !== eventCount && !grownByAssembly) {
      return `${path}은 이벤트 ${source[2]}개일 때 뽑은 표인데 지금 기록은 ${eventCount}개다 — render.start를 남긴 뒤 review-timeline.mjs --summary --out을 다시 돌린다`
    }
    return null
  }
  return `알 수 없는 조각 ${name}`
}

/**
 * 이 구간의 리포트 조각이 다 맞는지 본다(흐름이 렌더 단계를 닫을지 정할 때). 이 구간에 `render.start`가 없으면 null.
 *
 * 조립과 같은 검사(`partProblem`)에, 이 구간의 `render.start` 뒤에 썼는지를 더 본다 — 실행 ID는 구간이 바뀌어도
 * 같아서, 앞 구간(부분 보고)의 조각은 실행 ID 검사를 지나간다. 타임라인 표는 이벤트 수로 이미 시점이 맞는다.
 *
 * @returns {Record<string, { ok: boolean, problem?: string }>|null}
 */
export function inspectParts({ dir, run, events, segmentIndex = 0, sidecar }) {
  const renderStart = events.slice(segmentIndex).findLast(event => event?.phase === 'render.start')
  if (!renderStart) return null
  const start = events.find(event => event?.phase === 'run.start') ?? {}
  const startedAt = Date.parse(renderStart.at)
  const parts = {}
  for (const { name } of reportParts(start.workflow)) {
    const path = join(dir, '.timing', `${run}.${name}.md`)
    if (!existsSync(path)) {
      parts[name] = { ok: false, problem: `${path}이 없다` }
      continue
    }
    let problem = null
    try {
      const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
      problem = typeof start.runId === 'string' && start.runId
        ? partProblem(name, text, { run, runId: start.runId, sidecar, eventCount: events.length, events, path })
        : 'run.start에 runId가 없다 — review-preflight.mjs로 시작한 실행만 조립한다'
      if (!problem && name !== 'timeline' && Number.isFinite(startedAt) && statSync(path).mtimeMs < startedAt) {
        problem = `${path}은 이 구간의 render.start(${renderStart.at})보다 먼저 쓴 조각이다 — 다시 쓴다`
      }
      // 판정 · 요약을 쓸 재료도 같은 조각에 딸려 있다 — 상세 지적이 맞아도 렌더 결과가 없거나 다른 렌더의 것이면,
      // 스냅숏 블록이 맞아도 스냅숏 JSON이 다른 실행의 것이면 조립이 거부한다
      if (!problem && name === 'findings') problem = renderFactsProblem({ dir, run, runId: start.runId, findingsText: readFileSync(path, 'utf8') }).problem ?? null
      if (!problem && name === 'plan') problem = snapshotJsonProblem({ dir, run, runId: start.runId }).problem ?? null
    } catch (error) {
      problem = `${path}을 읽지 못했다 — ${error.message}`
    }
    parts[name] = problem ? { ok: false, problem } : { ok: true }
  }
  return parts
}
