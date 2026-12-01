// 리포트 조각 — 조립(`assemble-report.mjs`)이 틀에 끼우는 파일들과, 그 파일이 이 실행의 것인지 보는 검사.
//
// 조립과 흐름(`review-flow.mjs`)이 같은 검사를 쓴다. 흐름은 조각이 다 맞을 때만 조립 단계를 내준다 — 2.29.5
// 처음 판은 `render.start`만 보고 조립으로 넘어가, 스냅숏 생성이 실패해 조각이 하나도 없는데도 조립을 시켰다
// (PR #116 리뷰에서 재현). 검사가 둘로 갈라지면 흐름은 넘기고 조립은 거부하는 자리가 다시 생긴다.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { codeSpan } from '../render-findings.mjs'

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
 * @param {{ run: string, runId: string, sidecar: string, eventCount: number, path: string }} ctx
 */
export function partProblem(name, text, { run, runId, sidecar, eventCount, path }) {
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
    if (Number(source[2]) !== eventCount) {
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
        ? partProblem(name, text, { run, runId: start.runId, sidecar, eventCount: events.length, path })
        : 'run.start에 runId가 없다 — review-preflight.mjs로 시작한 실행만 조립한다'
      if (!problem && name !== 'timeline' && Number.isFinite(startedAt) && statSync(path).mtimeMs < startedAt) {
        problem = `${path}은 이 구간의 render.start(${renderStart.at})보다 먼저 쓴 조각이다 — 다시 쓴다`
      }
    } catch (error) {
      problem = `${path}을 읽지 못했다 — ${error.message}`
    }
    parts[name] = problem ? { ok: false, problem } : { ok: true }
  }
  return parts
}
