import { test } from 'node:test'
import assert from 'node:assert/strict'

import { lintOrchestratorText } from '../scripts/lib/report-parts.mjs'
import { reportSections } from '../scripts/lib/report-sections.mjs'

// 리포트의 판정 · 요약 · 도구 실행 결과 · 미해결은 조립이 기록에서 쓴다. 2.31.7까지 오케스트레이터가 이 네 섹션을 다시
// 썼고, 2026-12-21 두 실행(sidiz · modified-at)은 같은 사실을 서로 다른 말로 적었다. 아래 데이터는 그 두 실행의 기록을
// 줄인 것이다 — 같은 기록이면 같은 문장이 나오고, 그 문장에 조립이 거부하는 말이 없어야 한다.

const RUN = 'code-review-full-x-2026-12-21'
const entry = (label, title, extra = {}) => ({
  candidateId: `${label.split(' ')[0]}#1`, label, ruleId: label.split(' ')[0], title, impact: 'low', confidence: 'high', severity: '🟡',
  crossLabel: '대상 아님', disposition: null, anchor: '`src/a.ts:1`', locationCheck: 'ok', group: 'module', ...extra,
})
const high = (label, title) => entry(label, title, { impact: 'high', severity: '🔴', crossLabel: '유지', disposition: 'confirmed' })
const facts = extra => ({
  runId: 'r-1', workflow: 'full', blockingLine: '0건', entries: [], passStates: [], moved: [], removals: { high: [], lowCount: 0 },
  synthesis: { state: 'ok', clusters: [], dropped: [] }, ...extra,
})
const snapshot = extra => ({
  run: { runId: 'r-1', name: RUN, workflow: 'full' }, status: 'complete', drift: [], dispatch: { halted: null }, reuse: null, openQuestions: [],
  target: { base: 'origin/main', mergeBase: '1d8fdff5c46539c49f97fc27ae439bfcc9fb1bcc', baseAhead: 0, baseOverlapCount: 0, outside: { files: 0 } },
  scope: { modules: [{ name: '04-state', kind: 'module', state: 'ok' }], counts: { applied: 1, ok: 1, failed: 0, missing: 0, skipped: 0, unknown: 0 } },
  ...extra,
})
const sections = ({ f = facts(), s = snapshot(), tools = null, events = [] } = {}) => reportSections({ facts: f, snapshot: s, tools, events, run: RUN })
const allLines = out => [out.verdict, out.summary, out.tools, out.followups].join('\n').split('\n')

test('sidiz 실행의 기록 — 높은 영향 3건, 그중 둘을 담은 묶음, 지침 파일이 막은 baseline, 부분 완료 검색', () => {
  const entries = [
    high('04-3', '프로필 전환 중 이전 프로필 이름으로 새 아이템 상태를 저장할 수 있습니다'),
    high('17-2', '프로필 전환 응답 순서에 따라 다른 프로필의 아이템 순서가 적용됩니다'),
    { ...high('EX-1', '저장 실패를 성공처럼 처리해 순서 변경 UI가 조용히 되돌아갑니다'), group: 'exception' },
    entry('01-4', '아이템 순서 변경 행동이 pages 레이어에 구현되어 있습니다'),
  ]
  const f = facts({
    entries, blockingLine: '3건 — 교차검증 `유지` 3건',
    synthesis: { state: 'ok', clusters: [{ title: '프로필 전환 중 서로 다른 프로필의 비동기 결과가 결합됨', labels: ['04-3', '17-2'] }, { title: '책임 경계 없음', labels: ['01-4', '05-2'] }], dropped: [] },
  })
  const s = snapshot({
    drift: [{ field: 'head', recorded: '9d53c3262e85aaaa', current: 'dd581188ee2abbbb' }],
    reuse: { state: 'done', status: 'partial', givenTo05: true, targets: { complete: 5, partial: 7 }, partialBy: { time: 0, hits: 0, candidates: 4, 'candidates-total': 0, quote: 3, limited: 7, errorsOnly: 0, quoteOnly: 2 } },
  })
  const tools = { done: [
    { name: 'lint', callId: 'a1', command: 'npm run lint', packageRoot: 'apps/frontend', exit: 0, durationSec: 172.9, summary: null },
    { name: 'test', callId: 'f616f172', command: 'npm run test', packageRoot: 'apps/frontend', exit: 1, durationSec: 972.3, log: 'C:/d/.timing/x.tool.test.f616f172.log',
      summary: { kind: 'vitest', files: { total: 606, failed: 0 }, tests: { total: 5898, failed: 0 }, errors: 8 },
      failures: { parsed: true, inChange: [], outsideChange: ['src/CorrectionSettings.test.tsx', 'src/header-update.test.tsx'], untracked: [], unlocated: [],
        unhandledFiles: [{ path: 'src/CorrectionSettings.test.tsx', errors: 3 }, { path: 'src/header-update.test.tsx', errors: 5 }] } },
  ] }
  const events = [{ phase: 'tool.uncompared', name: 'test', callId: 'f616f172', reasonCode: 'instructions', source: 'C:/Users/u/.claude/CLAUDE.md', reason: '새 worktree를 만들지 말라는 지침' }]
  const out = sections({ f, s, tools, events })

  assert.equal(out.verdictCode, 'blocking')
  assert.match(out.verdict, /^높은 영향 지적 3건 — 머지 전에 고치거나 확인한다\.\n- 🔴 `04-3` [^\n]* — 교차검증 `유지`\n/)
  // 높은 영향 지적 둘을 담은 묶음만 판정에 적는다 — 영향 낮은 지적끼리의 묶음은 요약에만 있다
  assert.match(out.verdict, /`04-3` · `17-2`는 공통 원인 묶음 「프로필 전환 중 서로 다른 프로필의 비동기 결과가 결합됨」에 함께 들었다/)
  assert.doesNotMatch(out.verdict, /책임 경계 없음/)
  assert.match(out.verdict, /검토 도중 대상이 바뀌었다 — head `9d53c3262e85` → `dd581188ee2a`/)
  // 도구 결과: 처리되지 않은 오류가 난 파일과 건수, 지침 파일의 경로 그대로
  assert.match(out.tools, /\| `test` \| `npm run test` \| `apps\/frontend` \| 리뷰 대상 \| 1 \| 972\.3초 \| 실패 — 테스트 파일 606개 · 테스트 5,898개 중 실패한 테스트 0건 · 실패한 테스트 파일 0개 · 처리되지 않은 오류 8건 \|/)
  assert.match(out.tools, /`src\/CorrectionSettings\.test\.tsx`\(처리되지 않은 오류 3건\), `src\/header-update\.test\.tsx`\(처리되지 않은 오류 5건\)/)
  assert.match(out.tools, /baseline 미측정 — 지침 파일이 비교할 트리를 만드는 일을 막았다 \(지침 파일 `C:\/Users\/u\/\.claude\/CLAUDE\.md`\)/)
  assert.doesNotMatch(out.tools, /저장소 지침/)
  // 미해결: 검색의 영향은 05의 중복 구현 판단, 다시 잴 트리 · 폴더 · 명령
  assert.match(out.followups, /기존 구현 검색이 부분 완료다 — 대상 12개 중 7개가 상한에 닿았다\. 상한마다 닿은 대상: 대상별 후보 상한에 4개 · 원문 길이 상한에 3개 — 한 대상이 여러 상한에 닿을 수 있다\. 검색 결과는 `05` 리뷰어만 받는다 — `05`의 중복 구현 판단이 영향을 받는다/)
  assert.match(out.followups, /`test` 실패를 baseline과 비교하지 않았다 — merge-base `1d8fdff5c465`를 꺼낸 트리의 같은 폴더\(`apps\/frontend`\)에서 같은 명령\(`npm run test`\)을 돌려/)
  assert.match(out.followups, /검토 도중 대상이 바뀌었다 — 바뀐 뒤의 코드로 다시 리뷰한다/)
  assert.deepEqual(lintOrchestratorText(allLines(out)), [])
})

test('modified-at 실행의 기록 — 높은 영향 0건, 반박된 지적은 교차검증 표기로만, base 앞섬 · 검토 안 한 파일', () => {
  const entries = [
    entry('01-4', '컨베이어 저장 후처리가 app provider에 들어갔습니다', { crossLabel: '유지', disposition: 'confirmed' }),
    entry('13-3', '아이템 목록 갱신 패턴이 세 가지로 갈라져 있습니다', { crossLabel: '반박됨 — 관찰 중', disposition: 'rejected' }),
  ]
  const s = snapshot({ target: { base: 'origin/main', mergeBase: 'b'.repeat(40), baseAhead: 5, baseOverlapCount: 5, outside: { files: 11 } } })
  const tools = { done: [{ name: 'test', callId: 't1', command: 'npx vitest run --changed origin/main', packageRoot: 'apps/frontend', exit: 0, durationSec: 873.4,
    summary: { kind: 'vitest', files: { total: 606 }, tests: { total: 5898, skipped: 3 } } }] }
  const out = sections({ f: facts({ entries }), s, tools })

  assert.equal(out.verdictCode, 'no-high-impact')
  assert.match(out.verdict, /^확인한 범위에서 영향이 높은 지적은 없다\.\n검토하지 않은 변경 파일 11개는 이 판정에 들지 않는다/)
  // 요약 목록은 지적 블록의 표기만 옮긴다 — 내부 단계 이름이나 출처 문장을 붙이지 않는다
  assert.match(out.summary, /- 🟡 `13-3` 아이템 목록 갱신 패턴이 세 가지로 갈라져 있습니다 — `src\/a\.ts:1` · 교차검증 `반박됨 — 관찰 중`\n/)
  assert.match(out.summary, /\*\*높은 영향의 차단 후보\*\* — 0건\./)
  assert.match(out.tools, /통과 — 테스트 파일 606개 · 테스트 5,898개\(건너뜀 3\)/)
  assert.match(out.followups, /base `origin\/main`이 merge-base 뒤로 5커밋 앞서 있고 이 브랜치와 같은 파일 5개를 바꿨다 — base를 따라잡은\(rebase\) 뒤/)
  assert.match(out.followups, /검토하지 않은 변경 파일 11개/)
  assert.deepEqual(lintOrchestratorText(allLines(out)), [])
  assert.doesNotMatch(allLines(out).join('\n'), /rollout-shadow|중복 검색|반박 후 정책상 유지/)
})

test('검토 상태가 완료가 아니면 판정 첫 줄이 FAILED orchestration이고, 모으지 못한 모듈을 미해결에 옮긴다', () => {
  const s = snapshot({ status: 'partial', scope: {
    modules: [{ name: '04-state', kind: 'module', state: 'ok' }, { name: '06-jsx', kind: 'module', state: 'failed' }, { name: '07-naming', kind: 'module', state: 'missing' }],
    counts: { applied: 3, ok: 1, failed: 1, missing: 1, skipped: 0, unknown: 0 } } })
  const out = sections({ s, f: facts({ entries: [high('04-3', '상태가 반영되지 않는다')] }) })
  assert.equal(out.verdictCode, 'partial')
  assert.match(out.verdict, /^`FAILED orchestration` — 검토 상태 부분 완료: 적용 3개 중 수집 1 · `FAILED` 1 · 결과 없음 1\./)
  assert.match(out.followups, /결과를 모으지 못한 모듈 2개\(`06-jsx`, `07-naming`\) — `review-tasks\.mjs resume`/)
})

test('fast — 패스 표의 첫 행은 `fast` 리뷰어, 도구는 fast 기본값, 지적이 없으면 「지적 없음.」과 미해결 「없음」', () => {
  const s = snapshot({ run: { runId: 'r-1', name: RUN, workflow: 'fast' }, scope: { modules: [{ name: 'fast', kind: 'digest', state: 'ok' }], counts: { applied: 1, ok: 1, failed: 0, missing: 0, skipped: 0, unknown: 0 } } })
  const out = sections({ s, f: facts({ workflow: 'fast', synthesis: { state: 'not-applicable', clusters: [], dropped: [] } }) })
  assert.match(out.summary, /^지적 없음\.\n/)
  assert.match(out.summary, /\| `fast` 리뷰어 \| 적용 1개 · 수집 1 · `FAILED` 0 · 결과 없음 0 \| 0 \| 압축 규칙\(`fast\.md`\) · 공통 규칙 · 정확성 기준을 한 패스에서 봤다 \|/)
  assert.equal(out.tools, '실행하지 않음 — fast 기본값(lint · typecheck · test를 돌리지 않는다).')
  assert.equal(out.followups, '없음')
})

test('묶음에 높은 영향 지적이 하나뿐이면 판정에 묶음을 적지 않는다 — 공통 원인 수로 세지 않는다', () => {
  const f = facts({ entries: [high('04-3', '상태'), entry('07-1', '이름')], synthesis: { state: 'ok', clusters: [{ title: '이름과 상태', labels: ['04-3', '07-1'] }], dropped: [] } })
  assert.doesNotMatch(sections({ f }).verdict, /공통 원인/)
})

test('미해결은 범위 미확정 · 지운 지적 · 종합 실패 · 검색 실패 · 재확인 필요를 모두 옮긴다', () => {
  const f = facts({
    moved: [{ label: '12-2', title: '포커스가 사라진다', reason: '부모 컴포넌트를 봐야 한다', anchor: '`src/b.tsx:4`' }],
    removals: { high: [{ ruleId: '04-1', path: 'src/c.ts', rebuttalKind: 'guarded' }], lowCount: 2 },
    synthesis: { state: 'missing', clusters: [], dropped: [] },
  })
  const s = snapshot({
    reuse: { state: 'done', status: 'failed', targets: {} },
    comparison: { counts: { persisting: 1, resolved: 0, recheck: 2 }, current: { new: 0, linked: 1, recheck: 1 } },
    openQuestions: [{ source: '17-async', title: '재시도 정책', reason: '서버 계약을 봐야 한다', location: { kind: 'verified', path: 'src/d.ts', line: 9 } }],
  })
  const out = sections({ f, s })
  for (const pattern of [
    /`17-async` · `src\/d\.ts:9` · 재시도 정책 — 추가 확인 이유: 서버 계약을 봐야 한다/,
    /`12-2` 포커스가 사라진다 · `src\/b\.tsx:4` — 교차검증 `범위 미확정`: 검증자가 더 봐야 할 것으로 남겼다\(부모 컴포넌트를 봐야 한다\)/,
    /반박돼 상세 지적에서 지운 높은 영향 지적: `04-1` \(`src\/c\.ts`\)/,
    /반박돼 상세 지적에서 지운 영향 낮음 지적 2건/,
    /공통 원인 묶음을 만들지 못했다 — 종합 결과\(`synthesis\.json`\)가 없다/,
    /기존 구현 검색이 실패했다 — 검색 결과는 `05` 리뷰어만 받는다/,
    /이전 리뷰의 지적 2개가 재확인 필요다 — 해결로 세지 않는다/,
    /이번 지적 1개는 이전 리뷰의 지적과 같은 결함인지 확인하지 못했다/,
  ]) assert.match(out.followups, pattern)
  assert.deepEqual(lintOrchestratorText(allLines(out)), [])
})

// 결과를 받지 못한 도구 호출(기다린 시간 안에 안 끝났거나 사라졌다)을 빼고 쓰면 돈 도구가 「실행하지 않음」으로 읽힌다.
// fast는 기본값이 「실행하지 않음」이라 더 그렇다(PR #126 리뷰).
test('결과를 받지 못한 도구 호출은 「실행하지 않음」 대신 받지 못했다고 쓰고 미해결에 다시 돌리라고 옮긴다', () => {
  const tools = { done: [], running: [{ name: 'test', callId: 'c2' }], lost: [{ name: 'lint', callId: 'c1', reason: '프로세스를 띄우지 못했다 — 돌지 않았다' }, { name: 'lint', callId: 'c0', reason: '사라졌다', replacedBy: 'c1' }], timedOut: true }
  const out = sections({ f: facts({ workflow: 'fast' }), tools })
  assert.doesNotMatch(out.tools, /실행하지 않음/)
  assert.match(out.tools, /- `test`\(호출 `c2`\): 결과를 받지 못했다 — 기다린 시간 안에 끝나지 않았다\. 통과로도 실패로도 세지 않는다/)
  assert.match(out.tools, /- `lint`\(호출 `c1`\): 결과를 받지 못했다 — 돌지 않았다 — 프로세스를 띄우지 못했다/)
  // 다시 돌린 호출이 대신한 것은 그 호출의 결과가 자리를 채운다
  assert.doesNotMatch(out.tools, /`c0`/)
  assert.match(out.followups, /`test`\(호출 `c2`\)의 결과를 받지 못했다\(기다린 시간 안에 끝나지 않았다\) — 같은 명령을 `--detach` 없이 다시 돌려 결과를 확인한다\./)
})

// `location-wrong`은 검증자가 결함을 인정한 반박이다(C-6B). 판정이 모든 반박을 「확인된 결함 아님」으로 풀어 쓰면, 지적 블록의
// 「위치 이견 — 결함 유지」와 판정이 서로 반대 말을 한다(PR #126 리뷰에서 재현).
test('판정은 반박을 종류대로 풀어 쓴다 — 위치 이견은 결함을 인정한 것이다', () => {
  const rejected = (label, crossLabel, rebuttalKind) => ({ ...high(label, `제목 ${label}`), crossLabel, disposition: 'rejected', rebuttalKind })
  const out = sections({ f: facts({ entries: [
    rejected('04-3', '위치 이견 — 결함 유지', 'location-wrong'),
    rejected('17-2', '반박 시도 — 분류 밖', 'other'),
    rejected('13-1', '반박됨 — 관찰 중', 'not-reproducible'),
  ] }) })
  const line = label => out.verdict.split('\n').find(text => text.includes(`\`${label}\``))
  assert.match(line('04-3'), /교차검증 `위치 이견 — 결함 유지` · 검증자는 결함을 인정하고 위치만 다르게 짚었다 — 등급은 원 지적의 등급이다$/)
  assert.doesNotMatch(line('04-3'), /확인된 결함 아님/)
  assert.match(line('17-2'), /검증자의 반박이 분류 밖이다 — 결함인지 정하지 않았고/)
  assert.match(line('13-1'), /검증자가 반박했다\(확인된 결함 아님\)/)
})

// 범위 미확정으로 옮긴 지적은 `미해결 / 후속 확인`이 유일한 자리다 — 본문 · 근거 · 출처 패스 · 위치를 함께 싣고, 판정에는
// 판정에 들지 않았다는 사실을 적는다. 요약 · 패스 표도 그 지적을 「지적 없음」으로 적지 않는다(PR #126 리뷰).
test('범위 미확정으로 옮긴 지적의 본문 · 근거 · 출처 패스를 미해결에 싣고, 판정 · 요약 · 패스 표는 0건으로 적지 않는다', () => {
  const f = facts({
    moved: [{ label: 'A-1', title: '행렬 저장 순서', reason: '호출자를 봐야 한다', impact: 'high', anchor: null,
      locationText: '위치 미확인 사유: 인용한 줄이 diff에 없다', body: '열 우선으로\n읽는다', evidence: '`m[i][j]`를 쓴다', sources: ['math', '04-state'] }],
    passStates: [{ id: 'math', title: '수학', state: 'ran', count: 0, left: { moved: 1, removed: 0 } }],
  })
  const out = sections({ f })
  assert.match(out.followups, /^- `A-1` 행렬 저장 순서 — 교차검증 `범위 미확정`: 검증자가 더 봐야 할 것으로 남겼다\(호출자를 봐야 한다\)\. 상세 지적에서 뺐다\.\n  출처 패스: math, 04-state\n  위치 미확인 사유: 인용한 줄이 diff에 없다\n  본문: 열 우선으로 읽는다\n  근거: `m\[i\]\[j\]`를 쓴다$/m)
  assert.match(out.verdict, /확인한 범위에서 영향이 높은 지적은 없다\.\n범위 미확정으로 옮긴 지적 1건\(높은 영향 1건\)은 이 판정에 들지 않는다/)
  assert.match(out.summary, /^상세 지적에 남은 지적 없음 — 리뷰어가 낸 지적 1건\(범위 미확정 1건\)은 `미해결 \/ 후속 확인`에 있다\./)
  assert.match(out.summary, /\| 수학 \| 실행 \| 0 \| 상세 지적에 남은 지적 없음 — 이 모듈의 지적 1건\(범위 미확정 1건\)은 `미해결 \/ 후속 확인`에 있다\. \|/)
  assert.equal(out.verdictCode, 'no-high-impact')
})

// 도구 실패의 후속 확인은 C-6의 비교 규칙을 따른다(`flow-steps.mjs`의 `failedToolsNotCompared`). 이유를 가리지 않고 모두
// "merge-base에서 다시 돌린다"고 적던 때에는 추적하지 않는 파일만의 실패 · 다시 돌려 통과한 시간 초과(둘 다 실패로 세지
// 않는다)와 합친 트리에서도 남은 실패(baseline은 base 끝)에서 계약과 다른 일을 시켰다(PR #126 리뷰).
test('도구 실패의 후속 확인은 비교 트리와 비교하지 않은 이유대로 고른다', () => {
  const failed = (callId, extra = {}) => ({ name: 'test', callId, command: `npm run test -- ${callId}`, packageRoot: 'apps/frontend', exit: 1, durationSec: 10, summary: null, ...extra })
  // 비교 호출은 돈 트리의 커밋(`treeSha`)을 남긴다 — 없으면 결과를 읽지 못한 비교다(흐름과 같은 규칙)
  const compare = (callId, compares, tree, exit) => ({ name: 'test', callId, command: 'npm run test', packageRoot: 'apps/frontend', exit, durationSec: 5, summary: null, compares, tree, treeSha: 'c'.repeat(40) })
  const tools = { done: [
    failed('u1'), failed('r1'), failed('p1'), failed('n1'), failed('q1'),
    failed('m1'), compare('m1c', 'm1', 'merged', 1),
    failed('m2'), compare('m2c', 'm2', 'merged', 0),
    failed('m3'), compare('m3c', 'm3', 'merged', 1), compare('m3t', 'm3', 'base-tip', 1),
    failed('b1'), compare('b1c', 'b1', 'merge-base', 0),
  ] }
  const why = (callId, reasonCode) => ({ phase: 'tool.uncompared', name: 'test', callId, reasonCode, reason: `${reasonCode} 사유` })
  const events = [why('u1', 'untracked-only'), why('r1', 'rerun-passed'), why('p1', 'prep-stage'), why('n1', 'no-comparison-tree')]
  const s = snapshot({ target: { ...snapshot().target, baseHead: 'abcdef1234567890abcdef1234567890abcdef12' } })
  const out = sections({ s, tools, events })
  const about = callId => out.followups.split('\n').filter(line => line.includes(`npm run test -- ${callId}`))
  // 실패로 세지 않는 두 경우는 다시 잴 것이 없다 — 도구 실행 결과는 baseline을 재지 못했다고 하지 않는다
  assert.deepEqual(about('u1'), [])
  assert.deepEqual(about('r1'), [])
  assert.match(out.tools, /- 비교하지 않음\(이 변경 · 저장소와 무관\) — 실패한 자리가 모두 저장소가 추적하지 않는 파일이다: untracked-only 사유/)
  assert.match(out.tools, /- 실패로 세지 않음 — 시간 초과로 실패한 파일만 다시 돌려 통과했다: rerun-passed 사유/)
  assert.match(about('p1').join('\n'), /준비 단계에서 멈췄다 — `도구 실행 결과`의 복구 안내대로 고친 뒤/)
  assert.match(about('n1').join('\n'), /baseline과 비교하지 않았다 — merge-base `1d8fdff5c465`를 꺼낸 트리/)
  assert.match(out.tools, /- baseline 미측정 — 비교할 트리를 만들지 못했다: no-comparison-tree 사유/)
  // 비교도 이유도 없는 실패(fast는 비교를 요구하지 않는다)도 다시 잴 방법을 적는다
  assert.match(about('q1').join('\n'), /baseline과 비교하지 않았다 — merge-base/)
  // 합친 트리에서도 실패했으면 baseline은 base 끝이다
  assert.match(about('m1').join('\n'), /합친 트리에서도 남았다 — 이 변경이 만든 실패인지는 base 끝\(`abcdef123456`\)을 꺼낸 트리의 같은 폴더\(`apps\/frontend`\)에서 .* 이때의 baseline은 merge-base가 아니라 base 끝이다/)
  assert.doesNotMatch(about('m1').join('\n'), /merge-base `/)
  assert.match(out.followups, /`test` 실패가 base에 합친 트리에서는 사라졌다 — rebase 뒤 다시 잰다/)
  // base 끝이나 merge-base에서 쟀으면 답이 나왔다 — 후속 확인이 없다
  assert.deepEqual(about('m3'), [])
  assert.deepEqual(about('b1'), [])
  // 결과(트리 · 코드)를 읽지 못한 비교는 답이 아니다 — 비교하지 않았다고도 적지 않는다
  const lostResult = sections({ s, tools: { done: [failed('x1'), { ...compare('x1c', 'x1', 'merge-base', 0), treeSha: undefined }] } })
  assert.match(lostResult.followups, /`test` 실패의 비교\(호출 `x1c`\)는 어느 트리에서 어떤 코드로 끝났는지 결과에 없어 비교로 세지 않았다 — merge-base `1d8fdff5c465`를 꺼낸 트리/)
})

// 2026-12-24 실행: test 전체가 1,800초에서 멈췄고 로그에 찍힌 실패 파일 셋만 다시 돌려 통과했다. 리포트는 그 호출을 「실패로
// 세지 않음」으로만 적고, 결과가 없는 나머지 테스트를 미해결에 올리지 않았다.
test('도구 전체가 시간 상한에 멈췄으면 실패한 파일만 다시 통과해도 나머지가 미확인이라고 적는다', () => {
  const call = { name: 'test', callId: 't1', command: 'npx vitest run', packageRoot: 'apps/frontend', exit: null, timedOut: true, durationSec: 1800.3, summary: null }
  const events = [{ phase: 'tool.uncompared', name: 'test', callId: 't1', reasonCode: 'rerun-passed', reason: '세 파일이 통과했다' }]
  const out = sections({ tools: { done: [call] }, events })
  assert.doesNotMatch(out.tools, /실패로 세지 않음/)
  assert.match(out.tools, /- 통과로 세지 않음 — 도구 전체가 시간 상한에 멈췄다\. 다시 돌려 통과한 것은 실패한 파일뿐이고 나머지 결과는 없다: 세 파일이 통과했다/)
  assert.match(out.followups, /^- `test`가 1800\.3초에 시간 상한으로 멈췄다 — 끝나지 않은 나머지 결과는 없다\. 상한을 늘려\(`review-tool\.mjs --timeout`\) 같은 폴더\(`apps\/frontend`\)에서 같은 명령\(`npx vitest run`\)을 다시 돌려 확인한다\.$/m)
  // 비교하지 않은 이유가 달라도 같다 — 비교와 별개로 끝까지 돌지 않았다
  const other = sections({ tools: { done: [call] }, events: [{ ...events[0], reasonCode: 'no-comparison-tree' }] })
  assert.match(other.followups, /`test`가 1800\.3초에 시간 상한으로 멈췄다/)
})

test('도구 전체가 시간 상한에 멈췄으면 추적하지 않는 파일만 실패했어도 무관하다고 적지 않는다', () => {
  const call = { name: 'test', callId: 't1', command: 'npx vitest run', exit: null, timedOut: true, durationSec: 1800, summary: null }
  const events = [{ phase: 'tool.uncompared', name: 'test', callId: 't1', reasonCode: 'untracked-only', reason: 'tmp 아래 파일이다' }]
  const out = sections({ tools: { done: [call] }, events }).tools
  assert.doesNotMatch(out, /저장소와 무관/)
  assert.match(out, /- 통과로 세지 않음 — 도구 전체가 시간 상한에 멈췄다\. 멈추기 전에 나온 실패는 모두 저장소가 추적하지 않는 파일이고 나머지 결과는 없다: tmp 아래 파일이다/)
  // 끝까지 돈 호출은 그대로 무관하다고 적는다
  assert.match(sections({ tools: { done: [{ ...call, exit: 1, timedOut: false }] }, events }).tools, /비교하지 않음\(이 변경 · 저장소와 무관\)/)
})

test('띄우지 못한 오류의 code span에 `|`가 있어도 도구 표의 칸이 갈리지 않고, 표 밖에서는 역슬래시를 붙이지 않는다', () => {
  const failed = { name: 'lint', callId: 'l1', command: 'npx eslint .', exit: null, durationSec: 1, spawnError: 'ENOENT `a | b`' }
  const comparison = { ...failed, callId: 'l2', compares: 'l1', tree: 'merge-base' }
  const out = sections({ tools: { done: [failed, comparison] } }).tools
  assert.match(out, /^\| `lint` .*띄우지 못했다 — ENOENT `a \\\| b` \|$/m)
  assert.match(out, /baseline 비교: .*띄우지 못했다 — ENOENT `a \| b`$/m)
})

test('건너뛴 이유의 code span에 `|`가 있어도 요약 표의 칸이 갈리지 않는다', () => {
  const s = snapshot()
  s.scope.modules.push({ name: '12-accessibility', kind: 'module', state: 'skipped', reason: '`a | b`만 바뀌었다' })
  assert.match(sections({ s }).summary, /`a \\\| b`만 바뀌었다/)
})

// 실패 대상만 있는 부분 완료 검색을 "0개가 상한에 닿았다"로 적던 때가 있었다 — 실패 · 오류 · 상한을 따로 적는다(PR #126 리뷰)
test('기존 구현 검색의 후속 확인은 실패한 대상 · 오류로 끝난 대상 · 상한에 닿은 대상을 따로 적는다', () => {
  const followups = reuse => sections({ s: snapshot({ reuse: { state: 'done', status: 'partial', givenTo05: true, ...reuse } }) }).followups
  const onlyFailed = followups({ targets: { complete: 3, failed: 2 } })
  assert.match(onlyFailed, /기존 구현 검색이 부분 완료다 — 대상 5개 중 2개는 검색하지 못했다\(git 검색이 한 번도 끝나지 않았다 — 상한이 아니다\)\. 검색 결과는 `05` 리뷰어만 받는다 — `05`의 중복 구현 판단이 영향을 받는다: 검색하지 못한 대상은 후보 없이 리뷰했다\./)
  assert.doesNotMatch(onlyFailed, /상한에 닿았다/)
  const mixed = followups({ targets: { partial: 3, failed: 1 }, partialBy: { time: 0, hits: 0, candidates: 0, 'candidates-total': 2, quote: 0, limited: 2, errorsOnly: 1, quoteOnly: 0 } })
  assert.match(mixed, /대상 4개 중 2개가 상한에 닿았다, 1개는 상한이 아니라 검색 일부가 오류로 끝났다, 1개는 검색하지 못했다\(git 검색이 한 번도 끝나지 않았다 — 상한이 아니다\)\. 상한마다 닿은 대상: 전체 후보 상한에 2개\. /)
  assert.match(mixed, /상한으로 생략된 후보는 보지 못했다 · 오류로 끝난 검색이 찾았을 후보는 보지 못했다 · 검색하지 못한 대상은 후보 없이 리뷰했다/)
  // PR #127 리뷰 6: 원문 길이 상한에만 닿고 검색 일부가 오류로 끝난 대상 — 상한으로 생략한 후보는 없고, 오류로 놓친 후보가 있다
  const quoteErrors = followups({ targets: { partial: 1 }, partialBy: { time: 0, hits: 0, candidates: 0, 'candidates-total': 0, quote: 1, limited: 1, errorsOnly: 0, quoteOnly: 0, limitedWithErrors: 1 } })
  assert.match(quoteErrors, /대상 1개 중 1개가 상한에 닿았다\(그중 1개는 검색 일부도 오류로 끝났다\)\./)
  assert.match(quoteErrors, /상한으로 생략한 후보는 없고 일부 원문만 잘렸다 · 오류로 끝난 검색이 찾았을 후보는 보지 못했다/)
  assert.doesNotMatch(quoteErrors, /상한으로 생략된 후보/)
  // 2.31.9 이전 스냅숏은 상한과 오류를 가른 내역이 없다 — 상한에 닿았다고 단정하지 않는다
  assert.match(followups({ targets: { partial: 2 }, partialBy: { candidates: 1, hits: 0, quote: 0, quoteOnly: 0 } }), /대상 2개 중 2개는 일부만 검색했다\(대상별 후보 상한에 닿은 대상이 1개 있다 — 상한과 오류를 가른 내역이 없는 예전 기록이다\)/)
})

// 2026-12-22 storage-mesh-sort 실행: test가 도는 동안 같은 worktree에 커밋이 들어갔는데 도구 표가 「리뷰 대상」이라고 적었다.
// 트리 칸은 도구가 잰 대상(시작 · 끝)을 리뷰 대상(`run.start`)과 견줘 적는다.
test('도는 동안 대상이 바뀐 도구와 리뷰 대상과 다른 트리에서 돈 도구는 「리뷰 대상」으로 적지 않고, 미해결에 다시 돌리라고 옮긴다', () => {
  const head = '8197d390571986f42b5cd856edf023cef183b1a5'
  const after = 'c5fa54d485f55a5df5680fdc9de39402ca144061'
  const events = [{ phase: 'run.start', head, worktree: 'clean' }]
  const call = (name, callId, extra) => ({ name, callId, command: `npm run ${name}`, packageRoot: 'apps/frontend', exit: 0, durationSec: 10, treeSha: head, worktree: 'clean', ...extra })
  const tools = { done: [
    call('lint', 'l1'),
    call('typecheck', 'y1', { treeSha: after }),
    call('test', 'af09d210', { changedDuringRun: { head: after, worktree: 'clean' } }),
    // 작업 트리를 남기지 않은 예전 호출은 커밋만 견준다
    call('e2e', 'e1', { worktree: undefined }),
  ] }
  const out = sections({ tools, events })
  assert.match(out.tools, /\| `lint` \| `npm run lint` \| `apps\/frontend` \| 리뷰 대상 \|/)
  assert.match(out.tools, /\| `e2e` \| `npm run e2e` \| `apps\/frontend` \| 리뷰 대상 \|/)
  assert.match(out.tools, /\| `typecheck` \| `npm run typecheck` \| `apps\/frontend` \| 리뷰 대상 아님 \|/)
  assert.match(out.tools, /\| `test` \| `npm run test` \| `apps\/frontend` \| 도는 동안 바뀜 \|/)
  assert.match(out.tools, /- `test`\(호출 `af09d210`\)가 도는 동안 대상이 바뀌었다\(시작 → 끝: HEAD `8197d3905719` → `c5fa54d485f5`\)\. 어느 코드에서 잰 결과인지 정할 수 없어 리뷰 대상의 결과로 세지 않는다\./)
  assert.match(out.tools, /- `typecheck`\(호출 `y1`\)는 리뷰 대상과 다른 트리에서 돌았다\(리뷰 대상 → 이 도구: HEAD `8197d3905719` → `c5fa54d485f5`\)\. 리뷰 대상의 결과가 아니다\./)
  assert.match(out.followups, /`test`\(호출 `af09d210`\)는 도는 동안 대상이 바뀌어 어느 코드의 결과인지 정할 수 없다 — 같은 명령\(`npm run test`\)을 지금 코드에서 다시 돌려 확인한다\./)
  assert.match(out.followups, /`typecheck`\(호출 `y1`\)는 리뷰 대상과 다른 트리에서 돌았다 — 같은 명령\(`npm run typecheck`\)을 지금 코드에서 다시 돌려 확인한다\./)
  assert.doesNotMatch(out.followups, /`lint`|`e2e`/)
  // 작업 트리만 바뀌었으면 커밋하지 않은 변경으로 적는다
  const dirty = sections({ tools: { done: [call('test', 't2', { changedDuringRun: { head, worktree: `sha256:${'a'.repeat(64)}` } })] }, events })
  assert.match(dirty.tools, /도는 동안 대상이 바뀌었다\(시작 → 끝: 작업 트리 clean → 커밋하지 않은 변경 있음\)/)
  assert.deepEqual(lintOrchestratorText(allLines(out)), [])
})

// PR #127 리뷰 1 · 4: 도구 표 · 후속 확인과 실패 비교 판정(`failedToolsNotCompared`)은 같은 기준으로 결과를 센다(`tool-target.mjs`).
// 2.31.10은 비교 트리가 도는 동안 바뀐 비교를 baseline의 답으로 셌고, 끝난 뒤 대상을 재지 못한 호출을 「리뷰 대상 | 통과」로 적었다.
test('끝난 뒤 대상을 재지 못한 호출과 비교 트리가 도는 동안 바뀐 비교는 리뷰 대상의 결과 · baseline의 답으로 세지 않는다', () => {
  const head = '8197d390571986f42b5cd856edf023cef183b1a5'
  const mb = 'c'.repeat(40)
  const events = [{ phase: 'run.start', head, worktree: 'clean' }]
  const call = (name, callId, extra) => ({ name, callId, command: `npm run ${name}`, packageRoot: 'apps/frontend', exit: 0, durationSec: 10, treeSha: head, worktree: 'clean', ...extra })
  const lost = sections({ tools: { done: [call('lint', 'l1', { remeasureFailed: true })] }, events })
  assert.match(lost.tools, /\| `lint` \| `npm run lint` \| `apps\/frontend` \| 끝난 뒤 재지 못함 \|/)
  assert.match(lost.tools, /- `lint`\(호출 `l1`\)는 끝난 뒤 대상을 다시 재지 못했다 — 도는 동안 대상이 바뀌었는지 알 수 없어 리뷰 대상의 결과로 세지 않는다\./)
  assert.match(lost.followups, /`lint`\(호출 `l1`\)는 끝난 뒤 대상을 다시 재지 못해 어느 코드의 결과인지 정할 수 없다 — 같은 명령\(`npm run lint`\)을 지금 코드에서 다시 돌려 확인한다\./)
  // 비교 트리가 도는 동안 바뀐 비교 — 비교로 세지 않고 baseline을 다시 재게 한다
  const moved = { head: mb, worktree: `sha256:${'b'.repeat(64)}` }
  const shaky = sections({ tools: { done: [call('test', 't1', { exit: 1 }), call('test', 'c1', { treeSha: mb, compares: 't1', tree: 'merge-base', changedDuringRun: moved })] }, events })
  assert.match(shaky.tools, /\| `test` \| `npm run test` \| `apps\/frontend` \| 비교 — `merge-base` · 도는 동안 바뀜 \|/)
  assert.match(shaky.tools, / {2}- baseline 비교: `merge-base` 트리에서 종료 코드 0 — 도는 동안 비교 트리가 바뀌어 비교로 세지 않는다/)
  assert.match(shaky.followups, /`test` 실패의 비교\(호출 `c1`\)는 도는 동안 비교 트리가 바뀌었거나 끝난 뒤 재지 못해 비교로 세지 않았다 — merge-base `[0-9a-f]{12}`를 꺼낸 트리의 같은 폴더\(`apps\/frontend`\)에서 같은 명령\(`npm run test`\)을 다시 돌려 이 변경이 만든 실패인지 가린다\./)
  // 같은 명령을 리뷰 대상에서 다시 돌려 통과했으면 그 범위의 결과는 통과다 — 흐름처럼 비교를 요구하지 않는다
  const passedAgain = sections({ tools: { done: [call('test', 't1', { exit: 1 }), call('test', 't2')] }, events })
  assert.doesNotMatch(passedAgain.followups, /baseline과 비교하지 않았다/)
  // 다시 돌린 호출이 도는 동안 바뀌었으면 앞선 실패가 그대로 남는다
  const movedAgain = sections({ tools: { done: [call('test', 't1', { exit: 1 }), call('test', 't2', { changedDuringRun: { head, worktree: moved.worktree } })] }, events })
  assert.match(movedAgain.followups, /`test` 실패를 baseline과 비교하지 않았다/)
  assert.deepEqual(lintOrchestratorText(allLines(shaky)), [])
})

// 2026-12-22 storage-mesh-sort 실행: 판정은 「검토 도중 대상이 바뀌었다 — 이 판정은 한 시점의 코드에 대한 것이 아니다」, 미해결은
// 「바뀐 뒤의 코드로 다시 리뷰한다」만 적었다. 실제로는 종합이 끝난 뒤 리뷰 범위 안 파일 2개를 바꾼 커밋 하나가 들어왔다.
test('storage-mesh-sort 실행의 기록 — 판정에 언제 바뀌었는지와 바뀐 파일 수를, 미해결에 다시 리뷰할 파일을 적는다', () => {
  const files = ['apps/frontend/src/shared/ui/sort-column-header.tsx', 'apps/frontend/src/widgets/mesh-picker/ui/MeshPickerDialog.tsx']
  const point = (phase, sinceStartSec, same = true) => ({ phase, sinceStartSec, same })
  const drifted = extra => snapshot({
    drift: [{ field: 'head', recorded: '8197d390571986f42b5cd856edf023cef183b1a5', current: 'c5fa54d485f55a5df5680fdc9de39402ca144061' }],
    driftDetail: { files, fileCount: 2, newCommits: 1, verified: true, inScope: files, findings: [], checkpoints: [point('dispatch.end', 833), point('crossverify.end', 967), point('synthesis.end', 1065)], ...extra },
    findings: [{ candidateId: '05-7#1', ruleId: '05-7', location: { kind: 'verified', path: files[0], line: 12 } }],
  })
  const out = sections({ s: drifted() })
  assert.match(out.verdict, /검토 도중 대상이 바뀌었다 — head `8197d3905719` → `c5fa54d485f5`\(커밋 1개\)\. 종합 끝\(1,065초\)까지 대상은 시작 때와 같았다 — 리뷰어와 검증자는 시작 때 코드를 읽었다\. 바뀐 것은 그 뒤다\. 바뀐 파일 2개는 모두 리뷰 범위 안이고, 그 파일에 있는 지적은 없다\. 바뀐 파일 목록은 `실행 계획`에 있다\./)
  assert.doesNotMatch(out.verdict, /한 시점의 코드에 대한 것이 아니다/)
  assert.match(out.followups, /검토 도중 바뀐 파일 2개는 바뀐 뒤의 코드를 리뷰하지 않았다 — 그 파일만 다시 리뷰한다: `apps\/frontend\/src\/shared\/ui\/sort-column-header\.tsx` · `apps\/frontend\/src\/widgets\/mesh-picker\/ui\/MeshPickerDialog\.tsx`\./)
  assert.doesNotMatch(out.followups, /바뀐 뒤의 코드로 다시 리뷰한다/)
  assert.deepEqual(lintOrchestratorText(allLines(out)), [])

  // 모듈 리뷰가 끝날 때 이미 바뀌어 있었고 바뀐 파일에 지적이 있으면, 어느 코드를 읽었는지 모른다고 적고 그 지적을 다시 확인하게 한다
  const early = sections({ s: drifted({ inScope: [files[0]], findings: ['05-7#1'], checkpoints: [point('dispatch.end', 833, false)] }) })
  assert.match(early.verdict, /모듈 리뷰 끝\(833초\)에 이미 바뀌어 있었다 — 리뷰어와 검증자가 시작 때 코드와 바뀐 코드 중 어느 쪽을 읽었는지 기록으로 가를 수 없다\. 바뀐 파일 2개 중 1개가 리뷰 범위 안이고, 그 파일에 지적 1건이 있다\(`05-7` `apps\/frontend\/src\/shared\/ui\/sort-column-header\.tsx:12`\)\./)
  assert.match(early.followups, /검토 도중 바뀐 파일 2개는 리뷰어와 검증자가 바뀌기 전과 뒤 중 어느 코드를 읽었는지 가를 수 없다 — 그 파일만 다시 리뷰한다/)
  assert.match(early.followups, /바뀐 파일에 있는 지적 1건\(`05-7` `[^`]+:12`\)은 바뀐 코드에도 남아 있는지 확인한다\./)
  assert.deepEqual(lintOrchestratorText(allLines(early)), [])

  // 바뀐 파일을 재지 못했으면 예전처럼 다시 리뷰하라고만 적는다
  const unmeasured = sections({ s: drifted({ files: null, fileCount: null, inScope: null, checkpoints: [] }) })
  assert.match(unmeasured.verdict, /언제 바뀌었는지는 기록에 없다 — 단계가 끝날 때 잰 대상이 없다\. 바뀐 파일은 재지 못했다\./)
  assert.doesNotMatch(unmeasured.verdict, /목록은 `실행 계획`에 있다/)
  assert.match(unmeasured.followups, /검토 도중 대상이 바뀌었는데 바뀐 파일을 재지 못했다 — 바뀐 뒤의 코드로 다시 리뷰한다\./)

  // PR #127 리뷰 3: 단계 끝에 바뀌어 있다가 끝에 되돌아왔어도 판정과 후속 확인에 싣는다
  const restored = sections({ s: { ...drifted({ newCommits: null, checkpoints: [point('dispatch.end', 833, false), point('synthesis.end', 1065)] }), drift: [] } })
  assert.match(restored.verdict, /검토 도중 대상이 바뀌었다 — 도중에 바뀌었다가 지금은 시작 때와 같다\(HEAD · 작업 트리\)\. 모듈 리뷰 끝\(833초\)에 이미 바뀌어 있었다/)
  assert.match(restored.followups, /검토 도중 바뀐 파일 2개는 리뷰어와 검증자가 바뀌기 전과 뒤 중 어느 코드를 읽었는지 가를 수 없다/)
  assert.deepEqual(lintOrchestratorText(allLines(restored)), [])

  // PR #127 리뷰 8: 검증을 돌리지 않았으면 모듈 리뷰 끝 뒤에 코드를 읽은 단계가 없다 — 바뀐 코드를 리뷰하지 않았다
  const unverified = sections({ s: drifted({ verified: false, checkpoints: [point('dispatch.end', 833), point('synthesis.end', 1065, false)] }) })
  assert.match(unverified.verdict, /— 리뷰어는 시작 때 코드를 읽었다\. 그 뒤에 코드를 읽은 단계는 없다 — 종합은 코드를 다시 읽지 않는다\./)
  assert.doesNotMatch(unverified.verdict, /검증자/)
  assert.match(unverified.followups, /검토 도중 바뀐 파일 2개는 바뀐 뒤의 코드를 리뷰하지 않았다/)
})

// 2026-12-22 storage-mesh-sort 실행: 「8개가 상한에 닿았다(대상별 후보 상한 8개 · 원문 길이 상한 5개 …)」의 8과 5가 상한 값처럼
// 읽혔고, 「그 대상들의 기존 구현은 따로 확인한다」는 어느 대상인지 말하지 않았다.
test('기존 구현 검색의 후속 확인은 상한 값을 이름 옆에 적고, 후보를 다 받지 못한 대상의 위치를 적는다', () => {
  const missed = [
    { path: 'src/widgets/MeshFileList.tsx', startLine: 40, endLine: 80, cause: 'limit', omittedCandidates: 112 },
    { path: 'src/widgets/MeshColumnHeaders.tsx', startLine: 10, endLine: 30, cause: 'limit', omittedCandidates: 54 },
    { path: 'src/lib/mesh-list-sort.ts', startLine: 1, endLine: 20, cause: 'limit', omittedCandidates: 9 },
    { path: 'src/lib/visible-mesh-rows.ts', startLine: 3, endLine: 15, cause: 'limit', omittedCandidates: 4 },
    { path: 'src/lib/mesh-column-class.ts', startLine: 1, endLine: 12, cause: 'limit', omittedCandidates: 2 },
    { path: 'src/pages/MeshLibraryLayout.tsx', startLine: 5, endLine: 9, cause: 'limit', omittedCandidates: 1 },
  ]
  const reuse = {
    state: 'done', status: 'partial', givenTo05: true, targets: { complete: 1, partial: 8 },
    limits: { candidatesPerTarget: 5, candidatesTotal: 40, hitsPerQuery: 200, quoteLines: 40, quoteBytes: 4096, timeLimitSec: 300 },
    partialBy: { time: 0, hits: 0, candidates: 8, 'candidates-total': 0, quote: 5, limited: 8, errorsOnly: 0, quoteOnly: 0 },
    missed: { count: 8, targets: missed },
  }
  const out = sections({ s: snapshot({ reuse }) })
  assert.match(out.followups, /기존 구현 검색이 부분 완료다 — 대상 9개 중 8개가 상한에 닿았다\. 상한마다 닿은 대상: 대상별 후보 상한\(대상마다 5개\)에 8개 · 원문 길이 상한\(원문마다 40줄 · 4,096바이트\)에 5개 — 한 대상이 여러 상한에 닿을 수 있다\. 검색 결과는 `05` 리뷰어만 받는다 — `05`의 중복 구현 판단이 영향을 받는다: 상한으로 생략된 후보는 보지 못했다\. 후보를 다 받지 못한 대상 8개: `src\/widgets\/MeshFileList\.tsx:40-80`\(생략한 후보 112개\) · `src\/widgets\/MeshColumnHeaders\.tsx:10-30`\(생략한 후보 54개\) · `src\/lib\/mesh-list-sort\.ts:1-20`\(생략한 후보 9개\) · `src\/lib\/visible-mesh-rows\.ts:3-15`\(생략한 후보 4개\) · `src\/lib\/mesh-column-class\.ts:1-12`\(생략한 후보 2개\) 외 3개 — 이 자리의 기존 구현은 따로 확인한다\./)
  assert.doesNotMatch(out.followups, /그 대상들의 기존 구현은 따로 확인한다/)
  // 검색하지 못한 대상 · 오류로 끝난 대상은 그 까닭을 적는다
  const other = sections({ s: snapshot({ reuse: { ...reuse, targets: { complete: 1, partial: 1, failed: 1 }, partialBy: { time: 0, hits: 0, candidates: 0, 'candidates-total': 0, quote: 0, limited: 0, errorsOnly: 1, quoteOnly: 0 },
    missed: { count: 2, targets: [{ path: 'src/e.ts', startLine: 7, endLine: 7, cause: 'failed' }, { path: 'src/f.ts', startLine: 3, endLine: 3, cause: 'error' }] } } }) })
  assert.match(other.followups, /후보를 다 받지 못한 대상 2개: `src\/e\.ts:7`\(검색하지 못했다\) · `src\/f\.ts:3`\(검색 일부가 오류로 끝났다\) — 이 자리의 기존 구현은 따로 확인한다\./)
  assert.deepEqual(lintOrchestratorText(allLines(out)), [])
})
