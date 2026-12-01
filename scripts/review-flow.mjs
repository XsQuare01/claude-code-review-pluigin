#!/usr/bin/env node
// full 리뷰의 다음 할 일을 낸다 — 오케스트레이터는 이 출력의 `do`를 하고 다시 부른다.
//
// Usage:
//   review-flow.mjs next --dir <리포트 디렉터리> --run <리포트 basename>
//
// 실행 기록(`.timing/<run>.jsonl`)·사이드카 파일·작업 대장 상태(`review-tasks.mjs status --json`)를 읽어 지금
// 단계를 정하고 JSON 하나를 낸다: `step`(지금 단계), `done`(끝난 단계), `do`(할 일 — `shell`은 명령,
// `judge`는 모델이 판단해 쓸 것과 그 재료), `then`(그다음). 이 스크립트는 아무것도 쓰지 않는다 — 몇 번을
// 불러도 기록이 바뀌지 않으므로, 문맥이 압축된 뒤에도 다시 부르면 같은 자리를 찾는다.
//
// 단계 표와 판정은 `lib/flow-steps.mjs`에 있다(왜 있는지도 거기).

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { decideStep } from './lib/flow-steps.mjs'
import { readJsonFile } from './lib/read-text.mjs'
import { readEvents } from './lib/run-record.mjs'
import { inspectParts } from './lib/report-parts.mjs'
import { segmentOf } from './lib/task-ledger.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const [command, ...rest] = process.argv.slice(2)
if (command !== 'next') die('usage: review-flow.mjs next --dir <리포트 디렉터리> --run <리포트 basename>')
const values = new Map()
for (let at = 0; at < rest.length; at += 1) {
  const arg = rest[at]
  if (!arg.startsWith('--')) die(`unexpected argument ${JSON.stringify(arg)} — 값에 공백이 있으면 따옴표로 감싼다`)
  const name = arg.slice(2)
  if (!['dir', 'run'].includes(name)) die(`unknown flag ${arg}`)
  const value = rest[at + 1]
  if (value === undefined || value.startsWith('--')) die(`${arg}에 값이 없다`)
  values.set(name, value)
  at += 1
}
const dir = values.get('dir')
const run = values.get('run')
if (!dir || !run) die('--dir와 --run을 준다 — preflight에 준 값 그대로')
if (/\.md$/i.test(run)) die(`--run에는 확장자를 붙이지 않는다: ${run}`)

const timing = name => join(dir, '.timing', `${run}.${name}`)
const sidecar = timing('jsonl')

let events = null
if (existsSync(sidecar)) {
  try {
    events = readEvents(sidecar)
  } catch (error) {
    die(`실행 기록을 읽지 못했다: ${sidecar} — ${error.message}`)
  }
}

let ledger = null
let scope = null
let segmentIndex = 0
if (events?.length) {
  segmentIndex = segmentOf(events)?.index ?? 0
  const status = spawnSync(process.execPath, [join(HERE, 'review-tasks.mjs'), 'status', '--json', '--dir', dir, '--run', run], { encoding: 'utf8' })
  if (status.status === 0 && status.stdout) {
    try {
      const parsed = JSON.parse(status.stdout)
      ledger = {
        module: parsed.stages?.module ? { complete: parsed.stages.module.complete === true } : undefined,
        verify: parsed.stages?.verify ? { complete: parsed.stages.verify.complete === true } : undefined,
        halted: parsed.halted ?? null,
        perTaskNotification: parsed.host?.perTaskNotification === true,
      }
    } catch {
      ledger = null
    }
  }
  if (!ledger) die(`작업 대장 상태를 읽지 못했다 — review-tasks.mjs status --dir … --run ${run}를 직접 불러 오류를 본다: ${(status.stderr || '').trim()}`)
  if (existsSync(timing('scope.json'))) {
    try {
      scope = readJsonFile(timing('scope.json'))
    } catch {
      scope = null
    }
  }
}

let verifyTargets = null
if (existsSync(timing('routed.json'))) {
  try {
    const counts = readJsonFile(timing('routed.json'))?.counts
    verifyTargets = Number.isInteger(counts?.verify) ? counts.verify : null
  } catch {
    verifyTargets = null
  }
}

// 도구 결과를 받았는지 — `review-tool.mjs --wait --out`이 쓴 파일
let toolResults = null
if (existsSync(timing('tools.json'))) {
  try {
    toolResults = readJsonFile(timing('tools.json'))
  } catch {
    toolResults = null
  }
}

const parts = events?.length ? inspectParts({ dir, run, events, segmentIndex, sidecar }) : null

const decision = decideStep({
  dir, run, events, segmentIndex, ledger, scope, verifyTargets, parts, toolResults,
  files: { intent: existsSync(timing('intent.md')), evidence: existsSync(timing('evidence.json')), rechecks: existsSync(timing('rechecks.json')) },
})
process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`)
