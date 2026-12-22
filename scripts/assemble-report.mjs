#!/usr/bin/env node
// 리포트를 조립한다 — 오케스트레이터가 쓴 틀에 스크립트가 만든 조각 셋을 그대로 끼운다.
//
// 왜 있는가: `실행 계획`(스냅숏)·`상세 지적`과 `특수 패스`(렌더러)·`실행 타임라인`(`--summary`)은 이미 완성된
// Markdown이고, 오케스트레이터가 새로 쓰는 것은 판정·요약·도구 실행 결과·미해결뿐이다. 그런데 조각을 셸이 표준
// 출력으로 받아 옮기면 PowerShell 5.1이 node의 UTF-8 출력을 시스템 코드 페이지로 읽어 한글을 깨뜨린다. 2026-10-13
// 실행은 세 출력을 셸 변수로 받아 틀의 자리표시자를 바꾸는 스크립트를 그 자리에서 지어 썼고, 한글이 깨진 리포트를
// 저장한 뒤에야 알아채 다시 조립했다. 조각은 각 스크립트가 `--out`으로 파일에 쓰고, 여기서 파일끼리 잇는다 —
// 글이 셸을 지나지 않는다.
//
// Usage:
//
//   assemble-report.mjs --dir <리포트 디렉터리> --run <리포트 basename> --template <틀 경로>
//
// 틀은 오케스트레이터가 파일 쓰기 도구로 쓴 Markdown이다. 스크립트가 만든 조각이 들어갈 자리에 아래 줄을 **그 줄만**
// 둔다. 각각 정확히 한 번 있어야 한다:
//
//   {{plan}}      → .timing/<run>.plan.md      (review-snapshot.mjs --out)
//   {{findings}}  → .timing/<run>.findings.md  (render-findings.mjs --out)
//   {{timeline}}  → .timing/<run>.timeline.md  (review-timeline.mjs --summary --out, `render.start` 뒤에 뽑은 것)
//
// 판정 · 요약 · 도구 실행 결과 · 미해결은 이 스크립트가 쓴다(2.31.8부터). 틀에는 아래 줄을 그 줄만 둔다:
//
//   {{verdict}} · {{summary}} · {{tools}} · {{followups}}
//
// 재료는 렌더러가 남긴 `.timing/<run>.render.json`(그린 지적과 집계 — 상세 지적의 해시로 같은 렌더인지 본다),
// 스냅숏 JSON(`.timing/<run>.snapshot.json`), 도구 결과(`.timing/<run>.tools.json`, 없으면 도구를 돌리지 않은 것),
// 그리고 기록이다(`lib/report-sections.mjs`). 이 네 섹션과 `실행 계획`에는 그 줄 말고 다른 글을 두지 않는다 —
// 오케스트레이터가 같은 사실을 다시 쓰던 자리라 실행마다 말이 달라졌다(2026-12-21 두 리포트).
//
// 조각은 이 실행의 것이어야 한다. 스냅숏 블록과 상세 지적은 `run.start`의 실행 ID를, 타임라인 표는 이 실행의 사이드카
// 경로와 지금의 이벤트 수를 적고 있어야 한다. 조립은 지금 구간(마지막 `run.start`·`run.resume` 뒤)의 `render.start`
// 뒤에 하고, 그 구간에 `run.end`가 있으면 하지 않는다.
//
// 리포트는 `<dir>/<run>.md`에 쓰고, 쓴 기록(`render.wrote` — `path`·`lines`·`sha256`·`verdict`)도 이 스크립트가 남긴다.
// 표준 출력은 그 넷을 담은 JSON 하나다. `run.end`에는 그 `verdict`를 남긴다 — 기록이 `render.wrote`의 판정과 다르면 받지
// 않는다. 조립을 거부하면(종료 코드 2) 리포트도 기록도 쓰지 않은 것이다. 리포트를 쓴 뒤 기록이 거부하면 종료 코드 2와 함께
// 그 이유를 낸다.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeOutFile } from './lib/atomic-write.mjs'
import { readEvents, recordPhase, requireStartedTimeline } from './lib/run-record.mjs'
import { endState, segmentOf } from './lib/task-ledger.mjs'
import { lintOrchestratorText, partProblem, reportParts, SCRIPT_SECTIONS, SECTION_SLOTS, sectionInputs } from './lib/report-parts.mjs'
import { reportSections } from './lib/report-sections.mjs'

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const VALUE_FLAGS = new Set(['dir', 'run', 'template'])
const values = new Map()
{
  const argv = process.argv.slice(2)
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    // 값에 공백이 있으면 셸이 거기서 쪼갠다 — 남은 토큰을 조용히 버리지 않는다(review-preflight.mjs와 같은 이유).
    if (!arg.startsWith('--')) die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싸라`)
    const name = arg.slice(2)
    if (!VALUE_FLAGS.has(name)) die(`unknown flag ${arg}`)
    if (values.has(name)) die(`--${name}이 두 번 왔다`)
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) die(`${arg} needs a value`)
    values.set(name, value)
    at += 1
  }
}
const dir = values.get('dir')
const run = values.get('run')
const templatePath = values.get('template')
if (!templatePath) die('usage: assemble-report.mjs --dir <리포트 디렉터리> --run <리포트 basename> --template <틀 경로>')

const sidecar = requireStartedTimeline(dir, run)
const events = readEvents(sidecar)
// 조립은 지금 구간의 `render.start`와 `run.end` 사이의 일이다(C-7·C-9). 끝은 지금 구간의 `run.end`다 — 한도에
// 닿아 부분 보고로 닫은 실행은 `run.resume`으로 새 구간을 열어 이어 가고(C-12), 그 끝에서 리포트를 다시 조립한다.
// 기록 어딘가에 `run.end`가 있다는 것으로 끝났다고 보면 그 흐름이 막힌다(PR #105 리뷰에서 재현). 끝났는지는
// `review-tasks.mjs`와 같은 정의(`endState`)로 본다.
if (endState(events).ended) die(`이미 끝난 실행이다(${sidecar}의 마지막 구간에 run.end가 있다) — 리포트를 다시 조립하지 않는다. 부분 보고를 이어 가려면 review-tasks.mjs resume으로 새 구간을 먼저 연다`)
const segment = segmentOf(events)
if (!events.some(event => event?.phase === 'render.start')) die('render.start가 없다 — `review-timeline.mjs --phase render.start`를 남긴 뒤 조각을 만들고 조립한다')
// 앞 구간의 `render.start`는 부분 보고를 그릴 때 남긴 것이다. 새 구간은 검증을 다시 하므로 렌더도 다시 시작한다 —
// 그 전에 조립하면 부분 보고의 조각이 실린다.
if (!events.slice(segment.index).some(event => event?.phase === 'render.start')) {
  die('이 구간에 render.start가 없다 — 앞 구간(부분 보고)의 render.start다. `review-timeline.mjs --phase render.start`를 남긴 뒤 조각을 다시 만들고 조립한다')
}
// 조각이 이 실행의 것인지는 실행 ID로 본다. 이름(`--run`)은 날짜까지만 담아 다른 디렉터리에 같은 이름의 실행이 있을 수 있다.
// 스냅숏·검증 준비와 같은 `run.start`(첫 줄)를 읽는다 — 그 둘이 조각에 적는 실행 ID가 그것이다.
const runId = events.find(event => event?.phase === 'run.start')?.runId
if (typeof runId !== 'string' || !runId) die(`run.start에 runId가 없다 — 조각이 이 실행의 것인지 대조할 수 없다. review-preflight.mjs로 시작한 실행만 조립한다`)

// full은 공통 원인 묶음(`{{synthesis}}`, `요약` 안)도 조각으로 받는다 — SKILL이 따로 보이라고 한 종합 결과가 틀에 자리가
// 없어, 2026-11-30 한 실행은 한 문장으로 옮기고 다른 실행은 빠뜨렸다. fast는 종합을 돌리지 않는다.
const workflow = events.find(event => event?.phase === 'run.start')?.workflow
const PARTS = reportParts(workflow)
const partPath = name => join(dir, '.timing', `${run}.${name}.md`)

let template
try {
  template = readFileSync(templatePath, 'utf8')
} catch (error) {
  die(`--template을 읽지 못했다: ${templatePath} — ${error.message}`)
}

const lines = template.replace(/\r\n?/g, '\n').split('\n')
const SLOTS = [...PARTS, ...SECTION_SLOTS]
for (const { name, from } of SLOTS) {
  const at = lines.flatMap((line, index) => (line.trim() === `{{${name}}}` ? [index] : []))
  if (at.length !== 1) {
    die(`틀에 {{${name}}} 줄이 ${at.length}개다 — 정확히 한 번, 그 줄만 둔다. 그 자리에 ${from}${PARTS.some(part => part.name === name) ? `이 쓴 ${partPath(name)}` : ''}이 들어간다`)
  }
}
// 남은 자리표시자는 채우지 않은 칸이다. 그대로 저장하면 리포트에 `{{VERDICT}}`가 남는다.
const leftover = [...new Set(lines.flatMap(line => line.match(/\{\{[^{}\n]*\}\}/g) ?? []))]
  .filter(token => !SLOTS.some(({ name }) => token === `{{${name}}}`))
if (leftover.length) die(`틀에 채우지 않은 자리표시자가 있다: ${leftover.join(', ')} — 오케스트레이터가 쓸 칸이면 내용을 쓰고, 스크립트 조각이면 ${SLOTS.map(({ name }) => `{{${name}}}`).join('·')} 중 하나다${leftover.includes('{{synthesis}}') ? ' (`{{synthesis}}`는 full만 쓴다)' : ''}`)
// 스크립트가 쓰는 섹션에는 자리표시자 줄만 둔다. 오케스트레이터가 판정 아래에 한 줄을 보태면 스크립트가 고친 말이
// 그 한 줄로 다시 들어온다 — 2.31.7까지 실행마다 새로 틀린 문장이 바로 이 자리에서 나왔다.
let heading = null
for (const [index, line] of lines.entries()) {
  const match = line.match(/^## (.+?)\s*$/)
  if (match) {
    heading = match[1]
    continue
  }
  if (!SCRIPT_SECTIONS.includes(heading) || !line.trim()) continue
  if (!SLOTS.some(({ name }) => line.trim() === `{{${name}}}`)) {
    die(`틀 ${index + 1}번째 줄: \`## ${heading}\`은 스크립트가 쓰는 섹션이다 — 자리표시자 줄만 두고 다른 글을 쓰지 않는다: ${JSON.stringify(line.slice(0, 80))}`)
  }
}
// 오케스트레이터가 쓰는 나머지 줄(제목 · 리뷰 기준 · 타임라인 검사 결과)에 내부 이름이 섞이지 않았는지 본다
const lint = lintOrchestratorText(lines.filter(line => !SLOTS.some(({ name }) => line.trim() === `{{${name}}}`)))
if (lint.length) die(`틀에 리포트 독자가 모르는 말이 있다 — ${lint.join(' · ')}`)

const parts = new Map()
for (const { name, from } of PARTS) {
  const path = partPath(name)
  if (!existsSync(path)) die(`${path}이 없다 — ${from} "${path}"로 먼저 쓴다`)
  parts.set(name, readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, ''))
}

// 같은 실행의 조각인지 본다 — 검사는 흐름(review-flow.mjs)과 같은 것을 쓴다(lib/report-parts.mjs).
for (const { name } of PARTS) {
  const problem = partProblem(name, parts.get(name), { run, runId, sidecar, eventCount: events.length, events, path: partPath(name) })
  if (problem) die(problem)
}

// 판정 · 요약 · 도구 실행 결과 · 미해결 — 재료가 이 실행 · 이 렌더의 것인지 먼저 본다
const inputs = sectionInputs({ dir, run, runId, events, findingsText: readFileSync(partPath('findings'), 'utf8') })
if (inputs.problem) die(inputs.problem)
const sections = reportSections({ ...inputs.value, events, run })
for (const { name } of SECTION_SLOTS) parts.set(name, sections[name])

const report = `${lines.map(line => {
  const part = SLOTS.find(({ name }) => line.trim() === `{{${name}}}`)
  return part ? parts.get(part.name) : line
}).join('\n').replace(/\n+$/, '')}\n`

// 깨진 글자가 섞였으면 저장하지 않는다. 틀은 파일 쓰기 도구가, 조각은 node가 UTF-8로 쓰므로 정상 경로에서는 나오지 않는다.
if (report.includes('�')) die('조립한 리포트에 깨진 글자(U+FFFD)가 있다 — 틀이나 조각이 UTF-8이 아닌 길로 쓰였다. 셸 출력을 옮겨 쓴 파일이 있는지 본다')

const reportPath = join(dir, `${run}.md`)
let written
try {
  written = writeOutFile(reportPath, report)
} catch (error) {
  die(`리포트를 쓰지 못했다: ${reportPath} — ${error.message}`)
}
// 리포트를 쓴 기록(`render.wrote`)은 조립이 남긴다 — 경로 · 줄 수 · 해시 · 판정 모두 방금 쓴 리포트의 것이다. 2.31.8까지는
// 오케스트레이터가 표준 출력의 값을 옮겨 적었고, 다른 판정을 적어도 기록이 받았다(PR #126 리뷰에서 재현). 기록은 받기 전에
// 파일의 해시와, 렌더 결과 · 스냅숏에서 다시 고른 판정을 맞춰 본다.
const wrote = { path: written.out, lines: written.lines, sha256: written.sha256, verdict: sections.verdictCode }
try {
  recordPhase(dir, run, 'render.wrote', wrote)
} catch (error) {
  die(`리포트는 ${written.out}에 썼지만 render.wrote를 남기지 못했다 — ${String(error.stderr ?? error.message).trim()}`)
}
process.stdout.write(`${JSON.stringify({ ...wrote, recorded: 'render.wrote' })}\n`)
