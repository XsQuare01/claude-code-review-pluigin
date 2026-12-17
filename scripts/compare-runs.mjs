#!/usr/bin/env node
// 같은 변경을 두 번 리뷰한 기록을 대조한다. 리뷰를 다시 돌리지 않고, 남은 중간 파일만 읽는다.
//
//   node scripts/compare-runs.mjs <리포트 A.md> <리포트 B.md> [--out <파일>]
//   node scripts/compare-runs.mjs --dir <리포트 폴더> <실행 이름 A> <실행 이름 B> [--out <파일>]
//
// 읽는 것(`<리포트 폴더>/.timing/<실행 이름>.*`): 타임라인 `jsonl`, `routed.json`, `diff`, `prompts/`.
// 쓰는 것: `--out`을 주면 그 파일, 아니면 표준 출력. `.timing`은 건드리지 않는다.
//
// 종료 코드: 0 대조를 냈다 · 2 기록을 읽지 못했다. 지적이 달라도 0이다 — 다른 것이 오류는 아니다.
// 무엇을 답하고 무엇을 답하지 않는지는 `lib/run-diff.mjs`의 머리말에 있다.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { readJsonFile, readTextFile } from './lib/read-text.mjs'
import { compareConditions, comparePrompt, findingOf, matchFindings, modulesOf, renderRunDiff, splitCommonPromptLines } from './lib/run-diff.mjs'

const die = message => {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const argv = process.argv.slice(2)
const positional = []
const flags = {}
for (let at = 0; at < argv.length; at += 1) {
  const arg = argv[at]
  if (arg === '--dir' || arg === '--out') {
    if (argv[at + 1] === undefined) die(`${arg}에 값이 없다`)
    flags[arg.slice(2)] = argv[at += 1]
  } else if (arg.startsWith('--')) die(`모르는 옵션: ${arg}`)
  else positional.push(arg)
}
if (positional.length !== 2) {
  die('usage: compare-runs.mjs <리포트 A.md> <리포트 B.md> [--out <파일>]\n       compare-runs.mjs --dir <리포트 폴더> <실행 이름 A> <실행 이름 B> [--out <파일>]')
}

/** 리포트 경로나 실행 이름에서 `.timing` 폴더와 실행 이름을 정한다. */
function locate(arg) {
  const isPath = /[\\/]/.test(arg) || /\.md$/i.test(arg)
  if (!isPath && flags.dir === undefined) die(`실행 이름 ${JSON.stringify(arg)}만으로는 기록을 찾지 못한다 — 리포트 경로를 주거나 --dir을 준다`)
  const dir = isPath ? dirname(resolve(arg)) : resolve(flags.dir)
  return { timing: join(dir, '.timing'), name: basename(arg).replace(/\.md$/i, '') }
}

function load(arg) {
  const { timing, name } = locate(arg)
  const file = suffix => join(timing, `${name}.${suffix}`)
  if (!existsSync(file('jsonl'))) die(`타임라인이 없다: ${file('jsonl')}`)
  const events = readTextFile(file('jsonl')).split('\n').filter(Boolean).map((line, at) => {
    try { return JSON.parse(line) } catch { return die(`${file('jsonl')} ${at + 1}번째 줄이 JSON이 아니다`) }
  })
  const start = events.find(event => event?.phase === 'run.start')
  if (!start) die(`${file('jsonl')}에 run.start가 없다`)
  if (!existsSync(file('routed.json'))) die(`지적 목록이 없다: ${file('routed.json')} — 검증 준비(prepare-verification)까지 간 실행만 대조한다`)
  const routed = readJsonFile(file('routed.json'))
  if (!Array.isArray(routed?.candidates)) die(`${file('routed.json')}에 candidates 배열이 없다`)

  const prompts = new Map()
  const promptDir = file('prompts')
  if (existsSync(promptDir)) {
    for (const entry of readdirSync(promptDir)) {
      if (!entry.endsWith('.md')) continue
      prompts.set(entry.slice(0, -3), { text: readTextFile(join(promptDir, entry)), runName: name, runId: start.runId })
    }
  }
  const diffSha = existsSync(file('diff')) ? `sha256:${createHash('sha256').update(readFileSync(file('diff'))).digest('hex')}` : undefined
  const scope = events.find(event => event?.phase === 'scope.done')
  return { name, start, events, diffSha, scopeFiles: scope?.files, prompts, modules: modulesOf(events), candidates: routed.candidates }
}

const a = load(positional[0])
const b = load(positional[1])
if (a.name === b.name && a.start.runId === b.start.runId) die('같은 실행을 두 번 줬다')
a.findings = a.candidates.map(candidate => findingOf(candidate, 'a'))
b.findings = b.candidates.map(candidate => findingOf(candidate, 'b'))

const conditions = compareConditions(a.start, b.start, [
  { key: 'diff', label: '리뷰어가 받은 diff 파일', a: a.diffSha, b: b.diffSha },
  { key: 'scopeFiles', label: '검토 대상 파일 수', a: a.scopeFiles, b: b.scopeFiles },
])
const sameHead = conditions.find(row => row.key === 'head')?.same === true
const moduleNames = [...new Set([...a.modules.keys(), ...b.modules.keys(), ...a.prompts.keys(), ...b.prompts.keys()])].sort()
const { common: promptCommon, rows: promptRows } = splitCommonPromptLines(moduleNames.map(module => ({
  module,
  a: a.modules.get(module),
  b: b.modules.get(module),
  prompt: comparePrompt(a.prompts.get(module), b.prompts.get(module)),
})))
const match = matchFindings(a.findings, b.findings, { byLine: sameHead })
const text = `${renderRunDiff({ a, b, conditions, promptRows, promptCommon, match })}\n`

if (flags.out !== undefined) {
  writeFileSync(resolve(flags.out), text)
  process.stdout.write(`대조를 썼다: ${resolve(flags.out)}\n`)
} else process.stdout.write(text)
