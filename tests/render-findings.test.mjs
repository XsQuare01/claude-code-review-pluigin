import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  validateCandidates, loadVocabulary, renderFinding, severityOf, escapeCell, escapeProse, codeSpan,
  withInstanceNumbers, labelFor, dispositionOf, compareCandidates, loadModuleSections, loadSpecialistPasses, render, lineageLine,
  checkCardinality, deletionBasis, deletionPhaseLine, gateDeletion, validateDeletionApproval, renderSynthesisBlock,
  quoteBlock, NO_FINDINGS_NOTE, validateClusters, relabelCandidateIds, moduleOfRule, movedFact,
} from '../scripts/render-findings.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'render-findings.mjs')
const RULES = join(ROOT, 'review-rules')

// renderFinding 테스트 전용 어휘 — loadVocabulary가 실제 계약에서 읽어오는
// { categoryLabels, crossVerification, rebuttalKinds, deletionAllowingKinds } 모양만
// 흉내 낸 최소 fixture다. 실제 계약 파일을 읽는 경로는 위 loadVocabulary 테스트가
// 이미 검증한다. 반박 kind 두 목록은 계약과 같게 둔다 — 반박된 지적을 지울지는 이
// 목록이 정하고(#45), 목록이 없으면 labelFor가 던진다.
const REBUTTAL_KINDS = ['guard-exists', 'idempotent-or-safe', 'unreachable', 'contract-differs', 'location-wrong', 'other']
const DELETION_ALLOWING_KINDS = ['guard-exists', 'idempotent-or-safe', 'unreachable', 'contract-differs']
const VOCAB = {
  categoryLabels: { 'data-loss': '데이터 손상·유실', 'user-malfunction': '사용자에게 보이는 오동작 또는 사용 불가' },
  crossVerification: { upheld: '유지', 'not-eligible': '대상 아님' },
  rebuttalKinds: REBUTTAL_KINDS,
  deletionAllowingKinds: DELETION_ALLOWING_KINDS,
}

const ok = extra => ({
  candidateId: '04-3#1', ruleId: '04-3', impact: 'high', confidence: 'high',
  category: 'data-loss', eligibility: 'SKIP-VERIFY', route: 'none',
  location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'const a = 1' },
  // `prepare-verification.mjs`가 이 위치를 실제 트리에 맞춰 본 결과다.
  // 렌더러가 요구하는 필드이며, `location`을 갈아끼우는 테스트는 이 값도
  // 같이 갈아끼워야 한다 — `unverified`에는 `not-applicable`이 짝이다.
  locationCheck: 'location-ok',
  content: { title: '제목', body: '본문' },
  ...extra,
})

test('멀쩡한 후보는 사유를 내지 않는다', () => {
  assert.deepEqual(validateCandidates([ok()]), [])
})

test('모르는 impact는 거부한다 — 등급을 만들 수 없다', () => {
  const [why] = validateCandidates([ok({ impact: 'medium' })])
  assert.match(why, /04-3#1/)
  assert.match(why, /impact/)
})

test('모르는 confidence는 거부한다', () => {
  assert.match(validateCandidates([ok({ confidence: 'maybe' })])[0], /confidence/)
})

test('모르는 location.kind는 거부한다', () => {
  assert.match(validateCandidates([ok({ location: { kind: 'guessed' } })])[0], /location\.kind/)
})

test('필수 필드가 없으면 거부한다', () => {
  const broken = ok()
  delete broken.content.body
  assert.match(validateCandidates([broken])[0], /body/)
})

test('producer가 금지된 severity를 넣으면 거부한다', () => {
  assert.match(validateCandidates([ok({ severity: '🔴' })])[0], /severity/)
})

test('여러 건이면 전부 나열한다', () => {
  const why = validateCandidates([ok({ impact: 'medium' }), ok({ candidateId: '07-1#1', confidence: 'x' })])
  assert.equal(why.length, 2)
})

// PR #85 리뷰 지적 5 — 계약(REVIEW_RESULT_CONTRACT_V1의 location.variants)은
// endLine에 `positive-and-gte-line`(verified) / `positive-and-gte-lineBefore`
// (deleted) 제약을 건다. endLine이 시작 줄보다 작으면 위치 줄이 거꾸로
// 뒤집힌 범위(`10-5`)로 그려지는데, 이 계약 위반을 validateCandidates가
// 여태 잡지 않았다 — 등급뿐 아니라 위치도 "만들 수 없는" 입력이다.
test('verified location의 endLine이 line보다 작으면 거부한다', () => {
  const [why] = validateCandidates([ok({ location: { kind: 'verified', path: 'src/a.ts', line: 10, endLine: 5, quote: 'x' } })])
  assert.match(why, /endLine/)
})

test('deleted location의 endLine이 lineBefore보다 작으면 거부한다', () => {
  const [why] = validateCandidates([ok({ location: { kind: 'deleted', path: 'src/a.ts', lineBefore: 10, endLine: 5, quote: 'x' } })])
  assert.match(why, /endLine/)
})

test('endLine이 시작 줄과 같거나 크면 거부하지 않는다', () => {
  assert.deepEqual(validateCandidates([ok({ location: { kind: 'verified', path: 'src/a.ts', line: 10, endLine: 10, quote: 'x' } })]), [])
  assert.deepEqual(validateCandidates([ok({ location: { kind: 'verified', path: 'src/a.ts', line: 10, endLine: 12, quote: 'x' } })]), [])
})

// 2026-09-28 실행 리뷰 — `locationCheck`는 렌더러의 입력(routed.json)에 이미
// 들어 있었는데 렌더러가 보지 않았다. 없으면 "확인 안 함"이 아니라 "확인했는지
// 알 수 없다"이므로, 기본값으로 흘려보내면 확인되지 않은 주장이 확인된 위치처럼
// 찍힌다.
test('locationCheck가 없으면 거부한다 — 확인했는지 알 수 없다', () => {
  const candidate = ok()
  delete candidate.locationCheck
  const [why] = validateCandidates([candidate])
  assert.match(why, /locationCheck/)
})

test('locationCheck가 닫힌 목록 밖이면 거부한다', () => {
  const [why] = validateCandidates([ok({ locationCheck: 'maybe' })])
  assert.match(why, /locationCheck/)
})

// `not-applicable`은 checkLocation이 `unverified`에만 주는 값이다. 맞춰 볼 수
// 있는 위치에 이 값이 붙으면 검사를 요구한 의미가 그대로 사라진다.
test('verified 위치에 not-applicable이 붙으면 거부한다', () => {
  const [why] = validateCandidates([ok({ locationCheck: 'not-applicable' })])
  assert.match(why, /not-applicable/)
})

// -------------------------------------------------------------- loadVocabulary
//
// 실제 계약 파일이 categoryLabels를 잃는 사고는 리뷰에서 안 걸린다 — Markdown은
// 그대로 보이고, 깨지는 건 JSON 블록 안 키 하나뿐이다. 이 가드가 실제로
// 실행되는지를 테스트가 확인하지 않으면, 가드는 있어도 아무도 그게 살아있는지
// 모른다.

// 저장소의 진짜 workflow-contract.md를 건드리지 않고, impact.categoryLabels가
// 없는 상황만 흉내 낸 임시 rules 디렉터리를 만든다.
const writeBrokenRulesDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-rules-'))
  const contract = [
    '<!-- REVIEW_RESULT_CONTRACT_V1:BEGIN -->',
    '```json',
    JSON.stringify({ contractName: 'REVIEW_RESULT_CONTRACT_V1', schemaVersion: 1, impact: {} }),
    '```',
    '<!-- REVIEW_RESULT_CONTRACT_V1:END -->',
    '',
    '<!-- CROSS_VERIFICATION_RENDER_TOKENS:BEGIN -->',
    '```json',
    JSON.stringify({ label: '교차검증', tokens: {} }),
    '```',
    '<!-- CROSS_VERIFICATION_RENDER_TOKENS:END -->',
  ].join('\n')
  writeFileSync(join(dir, 'workflow-contract.md'), contract, 'utf8')
  return dir
}

test('impact.categoryLabels가 없으면 loadVocabulary가 거부한다', () => {
  const dir = writeBrokenRulesDir()
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.ok(result.error, 'error가 없다')
  assert.match(result.error, /categoryLabels/)
})

// 잘못된 `--rules`(오타·존재하지 않는 경로)는 사용자가 가장 저지르기 쉬운
// 실수다. loadModuleSections/loadSpecialistPasses처럼 sibling loader는 이미
// readFileSync를 감싸 { error }를 낸다 — loadVocabulary만 감싸지 않아 raw
// ENOENT를 그대로 던지면 CLI가 exit 2 대신 stack trace와 exit 1로 죽는다.
// 2026-09-28 라운드 리뷰 지적 2 — categoryLabels는 맵의 존재만 봐도 됐다.
// 라벨이 빠지면 원시 enum이 그려져 리포트에 흔적이 남기 때문이다. 교차검증
// 토큰은 다르다. 키 하나가 빠지면 라벨이 undefined가 되고 축 줄이 통째로
// 사라져, 검증을 끈 실행이 "교차검증 축 자체가 없는 워크플로우"와 구분되지
// 않는다. 그 상태로도 렌더는 성공한다.
const writeTokenRulesDir = (tokens, rebuttal = { kindEnum: REBUTTAL_KINDS, deletionAllowingKinds: DELETION_ALLOWING_KINDS }) => {
  const dir = mkdtempSync(join(tmpdir(), 'render-rules-'))
  writeFileSync(join(dir, 'workflow-contract.md'), [
    '<!-- REVIEW_RESULT_CONTRACT_V1:BEGIN -->',
    '```json',
    JSON.stringify({ impact: { categoryLabels: { 'data-loss': '데이터 손상·유실' } } }),
    '```',
    '<!-- REVIEW_RESULT_CONTRACT_V1:END -->',
    '',
    '<!-- REVIEW_VERDICT_CONTRACT_V1:BEGIN -->',
    '```json',
    JSON.stringify({ rebuttal }),
    '```',
    '<!-- REVIEW_VERDICT_CONTRACT_V1:END -->',
    '',
    '<!-- CROSS_VERIFICATION_RENDER_TOKENS:BEGIN -->',
    '```json',
    JSON.stringify({ label: '교차검증', tokens }),
    '```',
    '<!-- CROSS_VERIFICATION_RENDER_TOKENS:END -->',
  ].join('\n'), 'utf8')
  return dir
}

const ALL_TOKENS = {
  upheld: '유지',
  'rejected-shadow': '반박됨 — 관찰 중',
  'rejected-other': '반박 시도 — 분류 밖',
  'rejected-location-wrong': '위치 이견 — 결함 유지',
  'scope-open': '범위 미확정',
  'verification-unavailable': '검증 실패',
  'not-eligible': '대상 아님',
  'verification-disabled': '꺼짐',
}

test('교차검증 토큰이 하나라도 빠지면 loadVocabulary가 거부한다', () => {
  const { 'verification-disabled': _dropped, ...partial } = ALL_TOKENS
  const dir = writeTokenRulesDir(partial)
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.ok(result.error, '키가 빠졌는데 통과했다 — 축 줄이 조용히 사라진다')
  assert.match(result.error, /verification-disabled/)
})

test('교차검증 토큰이 빈 문자열이어도 거부한다', () => {
  const dir = writeTokenRulesDir({ ...ALL_TOKENS, 'scope-open': '' })
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.ok(result.error, '빈 문자열이 통과했다')
  assert.match(result.error, /scope-open/)
})

test('교차검증 토큰이 전부 있으면 통과한다', () => {
  const dir = writeTokenRulesDir(ALL_TOKENS)
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.ok(!result.error, `거부하면 안 되는데 거부했다: ${result.error}`)
  assert.equal(result.value.crossVerification['verification-disabled'], '꺼짐')
})

test('workflow-contract.md를 읽지 못하면 거부한다 — loadVocabulary', () => {
  const result = loadVocabulary(join(tmpdir(), 'no-such-rules-dir'))
  assert.ok(result.error, 'error가 없다')
  assert.match(result.error, /workflow-contract\.md/)
})

test('실제 review-rules에서는 두 어휘 맵이 모두 채워진다', () => {
  const result = loadVocabulary(RULES)
  assert.ok(result.value, `error가 나왔다: ${result.error}`)
  assert.ok(Object.keys(result.value.categoryLabels).length > 0)
  assert.ok(Object.keys(result.value.crossVerification).length > 0)
  // 실제 계약에 있는 카테고리 하나를 골라 라벨이 한글인지 확인한다 — 객체가
  // 비어있지 않다는 것만으론 raw enum이 그대로 새어나오지 않는다는 걸 보장 못 한다.
  assert.equal(result.value.categoryLabels['data-loss'], '데이터 손상·유실')
})

// 반박이 지적을 지울 수 있는지는 판정 manifest의 deletionAllowingKinds가 정하고, 렌더러가
// 그것을 읽는다(#45). 실제 계약에서 결함을 인정한 반박(location-wrong)과 위치 없는
// 반박(other)은 그 목록 밖이어야 한다.
test('실제 계약의 삭제 허용 kind에는 location-wrong과 other가 없다', () => {
  const { value } = loadVocabulary(RULES)
  assert.deepEqual(value.deletionAllowingKinds, DELETION_ALLOWING_KINDS)
  assert.equal(value.crossVerification['rejected-location-wrong'], '위치 이견 — 결함 유지')
})

test('판정 manifest를 읽지 못하면 loadVocabulary가 거부한다 — 무엇을 지울지 기본값으로 정하지 않는다', () => {
  const dir = writeBrokenRulesDir()
  writeFileSync(join(dir, 'workflow-contract.md'), [
    '<!-- REVIEW_RESULT_CONTRACT_V1:BEGIN -->', '```json', JSON.stringify({ impact: { categoryLabels: {} } }), '```', '<!-- REVIEW_RESULT_CONTRACT_V1:END -->',
    '<!-- CROSS_VERIFICATION_RENDER_TOKENS:BEGIN -->', '```json', JSON.stringify({ label: '교차검증', tokens: ALL_TOKENS }), '```', '<!-- CROSS_VERIFICATION_RENDER_TOKENS:END -->',
  ].join('\n'), 'utf8')
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.match(result.error ?? '', /REVIEW_VERDICT_CONTRACT_V1/)
})

test('deletionAllowingKinds가 없으면 loadVocabulary가 거부한다', () => {
  const dir = writeTokenRulesDir(ALL_TOKENS, { kindEnum: REBUTTAL_KINDS })
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.match(result.error ?? '', /deletionAllowingKinds/)
})

test('삭제를 허용하지 않는 kind에 표기 토큰이 없으면 loadVocabulary가 거부한다', () => {
  // unreachable을 삭제 목록에서 빼면 그 반박은 어느 phase에서도 남으므로 rejected-unreachable이 필요하다.
  const dir = writeTokenRulesDir(ALL_TOKENS, { kindEnum: REBUTTAL_KINDS, deletionAllowingKinds: ['guard-exists'] })
  const result = loadVocabulary(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.match(result.error ?? '', /rejected-unreachable/)
})

// -------------------------------------------------------------- renderFinding
//
// 정렬·묶음은 Task 6의 몫이다. 여기서는 finding 한 건이 헤딩·축 줄·위치
// 줄·슬롯으로 정확히 갈라지는지만 본다.

test('등급은 영향 × 확신에서 나온다', () => {
  assert.equal(severityOf('high', 'high'), '🔴')
  assert.equal(severityOf('high', 'low'), '🟡')
  assert.equal(severityOf('low', 'high'), '🟡')
  assert.equal(severityOf('low', 'low'), '🔵')
})

test('verified 위치는 경로와 인용을 낸다', () => {
  const md = renderFinding(ok(), { label: '유지', vocabulary: VOCAB })
  assert.equal(md, [
    '#### 🔴 `04-3` 제목',
    '영향: 높음 (데이터 손상·유실) · 확신: 높음 · 교차검증: `유지`',
    '`src/a.ts:1` — `const a = 1`',
    '본문: 본문',
  ].join('\n'))
})

// PR #85 리뷰 지적 3 — dedup provenance는 exactDedup의 seen.sources까지만
// 살아있고 renderer는 출처 패스 줄 자체를 낸 적이 없었다(이전 리포트에는
// 있었던 줄이라 이는 회귀다). candidate.source/sources가 있으면 축 줄
// 바로 다음, 위치 줄보다 앞에 낸다 — 실제 리포트(profile-slim-export
// 2026-09-18 등)에서 이 줄이 있던 자리와 같다.
test('candidate.source가 있으면 출처 패스 한 줄을 낸다', () => {
  const md = renderFinding(ok({ source: '일반' }), { label: '유지', vocabulary: VOCAB })
  assert.equal(md, [
    '#### 🔴 `04-3` 제목',
    '영향: 높음 (데이터 손상·유실) · 확신: 높음 · 교차검증: `유지`',
    '출처 패스: 일반',
    '`src/a.ts:1` — `const a = 1`',
    '본문: 본문',
  ].join('\n'))
})

test('병합된 finding은 출처 패스에 기여한 라벨을 모두 낸다', () => {
  const md = renderFinding(ok({ source: '일반', sources: ['일반', 'Props'] }), { label: '유지', vocabulary: VOCAB })
  assert.match(md, /^출처 패스: 일반, Props$/m)
})

test('source가 없으면 출처 패스 줄 자체를 내지 않는다', () => {
  const md = renderFinding(ok(), { label: '유지', vocabulary: VOCAB })
  assert.doesNotMatch(md, /출처 패스/)
})

// PR #85 리뷰 지적 4 — `출처 패스`는 producer content(escapeProse)나 code
// slot(codeSpan)을 거치지 않는 유일한 렌더 값이었다. source는 producer가
// 아니라 오케스트레이터가 붙이는 값이라고 해도, 그 값 자체가 신뢰된
// 문자열이라는 보장은 없다 — envelope의 source도 결국 문자열이고, 이 슬롯만
// escape를 건너뛸 이유가 없다. `##`로 시작하면 heading을 새로 열어 이
// 브랜치가 세 라운드에 걸쳐 막아온 것과 같은 구멍이 된다.
test('source에 Markdown 제어 문자가 있으면 이스케이프한다', () => {
  const md = renderFinding(ok({ source: '## 해킹' }), { label: '유지', vocabulary: VOCAB })
  assert.match(md, /출처 패스: \\#\\# 해킹/)
  assert.doesNotMatch(md, /^## 해킹/m, '이스케이프되지 않은 헤딩이 새 줄을 열었다')
})

test('영향이 낮으면 괄호를 붙이지 않는다', () => {
  const md = renderFinding(ok({ impact: 'low', category: undefined }), { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /^#### 🟡 /)
  assert.match(md, /영향: 낮음 · 확신: 높음/)
})

test('deleted 위치는 lineBefore를 쓴다', () => {
  const md = renderFinding(ok({ location: { kind: 'deleted', path: 'src/old.ts', lineBefore: 7, quote: 'gone()' } }),
    { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /`src\/old\.ts:7` — `gone\(\)`/)
})

// 계약 스키마(REVIEW_RESULT_CONTRACT_V1의 location.variants)는 verified·
// deleted 모두에 선택적 endLine을 허용한다. renderer가 start만 쓰면 여러
// 줄짜리 인용의 끝이 리포트에서 사라진다 — `42-45`가 `42`로 접힌다.
test('verified 위치에 endLine이 있고 시작과 다르면 범위로 낸다', () => {
  const md = renderFinding(ok({ location: { kind: 'verified', path: 'src/a.ts', line: 42, endLine: 45, quote: 'x' } }),
    { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /`src\/a\.ts:42-45` — `x`/)
})

test('deleted 위치에 endLine이 있고 시작과 다르면 범위로 낸다', () => {
  const md = renderFinding(
    ok({ location: { kind: 'deleted', path: 'src/old.ts', lineBefore: 7, endLine: 9, quote: 'gone()' } }),
    { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /`src\/old\.ts:7-9` — `gone\(\)`/)
})

test('endLine이 시작 줄과 같으면 범위로 부풀리지 않는다', () => {
  const md = renderFinding(ok({ location: { kind: 'verified', path: 'src/a.ts', line: 1, endLine: 1, quote: 'const a = 1' } }),
    { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /`src\/a\.ts:1` — `const a = 1`/)
  assert.doesNotMatch(md, /:1-1/)
})

test('unverified 위치는 사유 줄이 대신한다', () => {
  const md = renderFinding(ok({ location: { kind: 'unverified', reason: '경로를 찾지 못했습니다.' }, locationCheck: 'not-applicable' }),
    { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /위치 미확인 사유: 경로를 찾지 못했습니다\./)
})

// 2026-09-28 실행 — 후보 5건 중 3건은 주장된 경로가 HEAD에도 merge-base에도
// 없었고, 1건은 인용이 실제 내용과 달랐다. 그 사실을 `prepare-verification`이
// 이미 계산해 뒀는데 렌더러가 보지 않으면 없는 파일의 줄 번호가 사실처럼
// 찍힌다 — 00-10이 🔴로 막는 "틀린 위치를 가리키는 지적".
test('읽지 못한 경로는 확인된 위치처럼 그리지 않는다', () => {
  const md = renderFinding(
    ok({ location: { kind: 'verified', path: 'src/gone.ts', line: 9, endLine: 10, quote: 'precisionValue: 0.3,' },
         locationCheck: 'location-unresolvable' }),
    { label: '검증 실패', vocabulary: VOCAB })
  assert.match(md, /위치 확인 실패: `src\/gone\.ts:9-10` — 리뷰 대상 트리에서 그 경로를 읽지 못했습니다/)
  // 인용을 다시 찍지 않는다 — 그 자리에 없다는 것이 지금 말하는 사실인데,
  // 같은 줄에 한 번 더 찍으면 읽는 사람이 그것을 코드로 읽는다.
  assert.doesNotMatch(md, /precisionValue/)
})

test('인용 불일치는 실제로 그 자리에 있던 것을 함께 낸다', () => {
  const md = renderFinding(
    ok({ location: { kind: 'verified', path: 'src/shared/api/index.ts', line: 1, quote: "export type { CameraDevice } from './types'" },
         locationCheck: 'location-mismatch', observed: '// shared/api 공개 API' }),
    { label: '반박됨', vocabulary: VOCAB })
  assert.match(md, /위치 확인 실패: `src\/shared\/api\/index\.ts:1` — 인용과 실제 내용이 다릅니다 · 실제 `\/\/ shared\/api 공개 API`/)
  assert.doesNotMatch(md, /CameraDevice/)
})

test('인용 불일치인데 읽은 내용이 없으면 실제 칸을 비워 두지 않는다', () => {
  const md = renderFinding(ok({ locationCheck: 'location-mismatch', observed: null }),
    { label: '반박됨', vocabulary: VOCAB })
  assert.match(md, /위치 확인 실패: `src\/a\.ts:1` — 인용과 실제 내용이 다릅니다$/m)
  assert.doesNotMatch(md, /실제 ``/)
})

test('있는 슬롯만 각자 한 줄로 낸다', () => {
  const md = renderFinding(ok({ content: { title: '제목', body: 'B', recommendation: 'R' } }),
    { label: '대상 아님', vocabulary: VOCAB })
  const lines = md.split('\n')
  assert.deepEqual(lines.slice(3), ['본문: B', '개선 제안: R'])
})

// 리뷰 Important — 슬롯 두 개짜리 순서 테스트(위)와 낮은 확신 사유 테스트(아래
// 확신이 낮으면 사유 줄을 낸다)는 각각 슬롯을 둘만 켠다. `recommendation`과
// `reason`이 서로 바뀌어도 두 테스트 모두 통과한다 — SLOTS 배열의 순서 자체를
// 검증하려면 네 슬롯을 동시에 켜고 `lines.slice(...)`로 정확한 순서를 봐야 한다.
test('네 슬롯이 모두 있으면 body·evidence·recommendation·reason 순서를 지킨다', () => {
  const md = renderFinding(ok({
    confidence: 'low',
    content: { title: '제목', body: 'B', evidence: 'E', recommendation: 'R', reason: 'Y' },
  }), { label: undefined, vocabulary: VOCAB })
  const lines = md.split('\n')
  assert.deepEqual(lines.slice(3), ['본문: B', '근거: E', '개선 제안: R', '확신 낮음 사유: Y'])
})

test('확신이 낮으면 사유 줄을 낸다', () => {
  const md = renderFinding(ok({ confidence: 'low', content: { title: '제목', body: 'B', reason: '추정' } }),
    { label: '대상 아님', vocabulary: VOCAB })
  assert.match(md, /확신 낮음 사유: 추정/)
})

test('교차검증 축이 없으면 축 줄에서 뺀다', () => {
  // `undefined`는 "축 없음"이다. `labelFor`의 `null`("렌더링하지 않음")과 다르며,
  // 후자는 `render`가 걸러내므로 여기까지 오지 않는다.
  const md = renderFinding(ok(), { label: undefined, vocabulary: VOCAB })
  assert.match(md, /영향: 높음 \(데이터 손상·유실\) · 확신: 높음\n/)
  assert.doesNotMatch(md, /교차검증/)
})

test('산문이 Markdown 구조를 만들지 못하게 막는다', () => {
  assert.equal(escapeProse('# 헤딩'), '\\# 헤딩')
  assert.equal(escapeProse('a | b'), 'a \\| b')
  assert.equal(escapeProse('```fence'), '\\`\\`\\`fence')
  // 대괄호가 문자 참조가 되면 `[텍스트](url)` 링크가 성립하지 않는다(아래 `수식 구분자` 참고).
  assert.equal(escapeProse('[링크](http://x)'), '&#91;링크&#93;(http://x)')
  assert.equal(escapeProse('> 인용'), '\\> 인용')
})

// 리뷰 Critical 1 — 계약은 raw HTML을 헤딩/펜스/표/링크/인용과 별개의 필수
// escape 대상으로 명시한다. 기존 문자 집합은 그 다섯과만 겹쳤고 `<`는 없었다.
// `>`만 escape하면 여는 델리미터(`<script>`)는 그대로 열려 있고, CommonMark는
// 여는 델리미터만으로 HTML 블록/인라인 HTML을 인식하므로 보호가 안 된다.
test('산문의 raw HTML 여는 델리미터(`<`)를 escape한다', () => {
  assert.equal(escapeProse('<script>alert(1)</script>'), '\\<script\\>alert(1)\\</script\\>')
})

// 리뷰 Critical 2 — 이 태스크가 막아야 했던 결함(슬롯이 한 칸으로 합쳐지는 것)의
// 거울상이다. `본문: ` 라벨 접두어는 producer 텍스트가 0번 컬럼에서 시작하는
// 것만 막을 뿐, 텍스트 안에 박힌 개행이 그 뒤 문자를 다시 0번 컬럼으로 되돌리는
// 것은 못 막는다 — `<div>`뿐 아니라 `---`(thematic break/setext 헤딩)나
// `1. `(리스트 항목)도 같은 경로로 새는데, 그 문자들은 escape 대상 집합에
// 없다. substring 매치는 이 결함을 못 잡는다 — 줄이 샌 채로도 부분 문자열은
// 그대로 들어있기 때문이다. 그래서 반드시 줄 개수를 센다.
test('산문 안의 개행은 한 칸으로 접혀 슬롯이 여러 물리 줄로 새지 않는다', () => {
  const md = renderFinding(ok({ content: { title: '제목', body: 'body line1\n<div>\ninjected' } }),
    { label: undefined, vocabulary: VOCAB })
  const lines = md.split('\n')
  // 헤딩 · 축 줄 · 위치 줄 · 본문 슬롯 — 딱 네 줄이어야 한다. 개행이 escape
  // 되지 않으면 본문 슬롯 하나가 세 줄로 새서 총 6줄이 나온다.
  assert.equal(lines.length, 4, `본문 슬롯이 여러 줄로 샜다: ${JSON.stringify(lines)}`)
  assert.equal(lines[3], '본문: body line1 \\<div\\> injected')
})

test('인용의 backtick과 충돌하지 않는 delimiter를 고른다', () => {
  assert.equal(codeSpan('const a = 1'), '`const a = 1`')
  assert.equal(codeSpan('a `b` c'), '`` a `b` c ``')
  assert.equal(codeSpan('``x``'), '``` ``x`` ```')
})

// 리뷰 라운드 2 — escapeProse에서 고친 것과 같은 종류의 결함이 codeSpan에도
// 있었다. `location.path`/`location.quote`는 producer가 채우는 신뢰하지 않는
// 값인데, 그 안의 개행을 codeSpan이 막지 않았다. 단순 개행은 위치 줄을 여러
// 물리 줄로 새게 하고, 빈 줄(개행 두 번)은 그보다 더 나쁘다 — CommonMark의
// code span은 빈 줄을 담을 수 없어 여는 backtick과 짝이 되는 닫는 backtick이
// 없어지고, 그 지점부터 리포트 구조 전체가 깨진다.
test('quote/path에 박힌 개행은 code span 안에서 한 칸으로 접힌다', () => {
  assert.equal(codeSpan('a\nb'), '`a b`')
})

test('quote 안의 빈 줄(개행 두 번)도 한 칸으로 접힌다 — 이건 스팬을 반영하는 게 아니라 깨는 경우다', () => {
  assert.equal(codeSpan('a\n\nb'), '`a b`')
})

// 위 둘은 codeSpan 단위 테스트라 delimiter 선택 자체는 건드리지 않는다.
// renderFinding까지 내려가서 실제 위치 줄이 여전히 한 줄인지, 그리고
// escapeProse 라운드에서 썼던 것과 같은 방식(line count)으로 확인한다 —
// substring 매치는 줄이 샌 채로도 통과하기 때문이다.
// 2026-12-21 리포트의 `05-2`: 13줄 인용을 code span 한 줄로 접어 읽을 수 없었다. 여러 줄 인용은 코드 블록으로 그린다.
test('여러 줄 인용은 위치 줄 아래 코드 블록으로 그리고, 빈 줄이 있어도 블록이 닫힌 뒤 슬롯이 이어진다', () => {
  const md = renderFinding(ok({ location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'a\n\nb' } }),
    { label: undefined, vocabulary: VOCAB })
  const lines = md.split('\n')
  assert.deepEqual(lines.slice(2, 8), ['`src/a.ts:1` — 인용 3줄:', '```ts', 'a', '', 'b', '```'])
  assert.match(lines[8], /^본문: /)
})

test('인용 안의 backtick 울타리는 더 긴 울타리로 감싸 블록을 닫지 못하게 한다', () => {
  assert.equal(quoteBlock('x\n```\ny', 'src/a.tsx'), '````tsx\nx\n```\ny\n````')
  assert.equal(quoteBlock('한 줄', 'a.ts'), null)
  assert.equal(quoteBlock('a\r\nb\n', 'notes'), '```\na\nb\n```')
})

// path도 같은 codeSpan을 타므로 값싼 확인 하나를 더 둔다.
test('path에 박힌 개행도 위치 줄이 한 줄로 남게 접힌다', () => {
  const md = renderFinding(ok({ location: { kind: 'verified', path: 'src/a.ts\nx', line: 1, quote: 'const a = 1' } }),
    { label: undefined, vocabulary: VOCAB })
  const lines = md.split('\n')
  assert.equal(lines.length, 4, `위치 줄이 여러 줄로 샜다: ${JSON.stringify(lines)}`)
  assert.equal(lines[2], '`src/a.ts x:1` — `const a = 1`')
})

// 리뷰 라운드 3 — round 2에서 codeSpan에 넣은 `\s+` 전체 공백 접기 + trim은
// 개행 결함은 고쳤지만 다른 것을 깼다. quote는 실제 소스 한 줄이고, 들여쓰기는
// 그 줄이 코드에서 얼마나 깊이 있는지를 말해주는 내용이다. escapeProse가
// 다루는 산문은 공백의 양이 의미를 안 갖지만 quote는 다르다 — 그래서
// 컨트롤러가 escapeProse의 처방을 그대로 재사용한 판단을 승인하지 않고
// codeSpan만 되돌리라고 판정했다. 개행(과 개행 연속인 빈 줄)만 한 칸으로
// 바꾸고, 그 외 공백(들여쓰기 포함)과 trim은 손대지 않는다.
test('quote의 들여쓰기는 codeSpan 안에서 그대로 보존된다 — 공백의 양 자체가 내용이다', () => {
  assert.equal(codeSpan('    if (pending) return'), '`    if (pending) return`')
})

test('들여쓰기가 있는 quote로 실제 위치 줄을 그려도 들여쓰기가 살아남는다', () => {
  const md = renderFinding(ok({ location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: '    if (pending) return' } }),
    { label: undefined, vocabulary: VOCAB })
  const lines = md.split('\n')
  assert.equal(lines.length, 4, `위치 줄이 여러 줄로 샜다: ${JSON.stringify(lines)}`)
  assert.equal(lines[2], '`src/a.ts:1` — `    if (pending) return`')
})

// -------------------------------------------------------------- CLI

const runWith = (candidates, args = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verification-state', 'disabled', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  return out
}

test('거부하면 exit 2이고 아무것도 그리지 않는다', () => {
  const out = runWith([ok({ impact: 'medium' })])
  assert.equal(out.status, 2)
  assert.equal(out.stdout, '')
  assert.match(out.stderr, /04-3#1/)
})

test('--phase-high가 없으면 거부한다 — 기본값을 두지 않는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-low', 'rollout-shadow', '--workflow', 'full',
    '--verification-state', 'disabled',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--phase-high/)
})

test('--phase-low가 없으면 거부한다 — high만으로는 low의 phase를 정할 수 없다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--workflow', 'full',
    '--verification-state', 'disabled',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--phase-low/)
})

test('--workflow가 없으면 거부한다 — 섹션 목록을 만들 수 없다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--verification-state', 'disabled',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--workflow/)
})

test('--verification-state가 없으면 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--verification-state/)
})

test('--verification-state가 ran/disabled가 아니면 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verification-state', 'off',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--verification-state/)
})

// PR #85 리뷰 지적 5 — `--verification-state disabled`는 "이 실행은 검증
// 판정이 없다"는 선언이다. 그런데도 `--verdicts`를 함께 주면 CLI는 그 파일을
// 조용히 무시했다 — 호출자가 모순된 두 신호를 보냈는데 아무 쪽도 듣지
// 못했다는 사실을 알 수 없었다. 이제는 명시적으로 거부한다.
test('--verdicts와 --verification-state disabled를 함께 주면 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  const verdictsPath = join(dir, 'verdicts.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  writeFileSync(verdictsPath, JSON.stringify({ verdicts: [] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verification-state', 'disabled', '--verdicts', verdictsPath,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--verdicts/)
  assert.match(out.stderr, /disabled/)
})

test('멀쩡한 후보는 exit 0이고 실제 모듈 리포트를 낸다', () => {
  // 이 테스트가 없으면 flag 파싱 → 입력 로드 → validateCandidates →
  // loadVocabulary → loadModuleSections → loadSpecialistPasses로 이어지는
  // 정상 경로 전체가 CI에서 한 번도 실행되지 않는다. render/loadModuleSections이
  // 스텁이던 시점에는 이 경로가 빈 출력으로 "통과"했는데, 거부 테스트만으로는
  // 그 결함을 못 잡았다. --workflow full의 실제 catalog.json으로 돌리므로
  // 04번 모듈 제목은 이 저장소의 진짜 값("상태 관리 & 사이드이펙트")이어야 한다.
  const out = runWith([ok()])
  assert.equal(out.status, 0)
  assert.equal(out.stderr, '')
  assert.match(out.stdout, /^## 상세 지적\n/)
  assert.match(out.stdout, /### 04 상태 관리 & 사이드이펙트\n/)
  assert.match(out.stdout, /#### 🔴 `04-3` 제목/)
  // 특수 패스 후보가 없어도 그 절은 나오고, 세 패스가 각자 "지적 없음."을 말한다.
  assert.match(out.stdout, /## 특수 패스\n\n### Props\n\n지적 없음\.\n\n### 수학\n\n지적 없음\.\n\n### 예외\n\n지적 없음\./)
})

test('CLI가 특수 패스 규칙 ID 접두를 실제로 예외 섹션으로 묶는다', () => {
  // loadModuleSections와 loadSpecialistPasses를 CLI가 합쳐 sections로 넘기는
  // 배선 자체를 검증한다 — render 단위 테스트는 손으로 만든 SECTIONS를 쓰므로
  // 이 배선이 실제로 맞는지는 CLI를 직접 돌려야만 드러난다.
  const out = runWith([ok({
    candidateId: 'EX-1#1', ruleId: 'EX-1', impact: 'low', category: undefined,
    content: { title: '예외 통합 테스트', body: 'B' },
  })])
  assert.equal(out.status, 0)
  assert.equal(out.stderr, '')
  // 예외 절 바로 아래에 그 지적이 온다 — 앞의 Props·수학은 지적 없음으로 남는다.
  assert.match(out.stdout, /## 특수 패스\n\n### Props\n\n지적 없음\.\n\n### 수학\n\n지적 없음\.\n\n### 예외\n\n#### /)
  assert.match(out.stdout, /`EX-1` 예외 통합 테스트/)
})

// PR #85 리뷰 지적 2a — CLI 전체 경로로도 확인한다. render 단위 테스트는
// 이미 markdown/movedToOpenQuestions 분리를 보지만, stdout·stderr로 실제
// 나뉘어 나오는지는 CLI를 직접 돌려야만 드러난다.
test('CLI가 needs-context finding을 상세 지적에서 빼고 stderr에 이동 알림을 낸다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  const verdictsPath = join(dir, 'verdicts.json')
  writeFileSync(input, JSON.stringify({
    candidates: [ok({
      candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY',
      content: { title: '범위 미확정 CLI 지적', body: 'B' },
    })],
  }), 'utf8')
  writeFileSync(verdictsPath, JSON.stringify({ verdicts: [{ candidateId: '04-3#1', disposition: 'needs-context' }] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verdicts', verdictsPath, '--verification-state', 'ran',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0)
  assert.doesNotMatch(out.stdout, /범위 미확정 CLI 지적/, '상세 지적(stdout)에 그대로 남아있다')
  assert.match(out.stderr, /04-3/, 'stderr 알림에 ruleId가 없다')
  assert.match(out.stderr, /범위 미확정 CLI 지적/, 'stderr 알림에 title이 없다')
})

// 2026-09-28 라운드 리뷰 지적 1 — CLI 전체 경로에서 verdict 파일의 reason이
// stderr 알림까지 살아 오는지 본다. 판정 파일을 읽는 자리는 이 loader 하나뿐이라,
// 거기서 버리면 뒤에서 되찾을 방법이 없다. `정확히 한 번`까지 보는 이유는
// 같은 값을 두 자리에 찍으면 옮겨 적는 쪽이 중복을 만들기 때문이다.
test('CLI가 needs-context의 reason·출처·위치·본문을 stderr로 넘긴다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  const verdictsPath = join(dir, 'verdicts.json')
  writeFileSync(input, JSON.stringify({
    candidates: [ok({
      candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', source: '04-state',
      content: { title: '범위 미확정 CLI 지적', body: '본문 문장', evidence: '근거 문장' },
    })],
  }), 'utf8')
  writeFileSync(verdictsPath, JSON.stringify({
    verdicts: [{ candidateId: '04-3#1', disposition: 'needs-context', reason: '호출자 확인 필요' }],
  }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verdicts', verdictsPath, '--verification-state', 'ran',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0)
  const once = (text, needle) => text.split(needle).length - 1
  assert.equal(once(out.stderr, '추가 확인 이유: 호출자 확인 필요'), 1, 'verifier의 reason이 정확히 한 번 나오지 않는다')
  assert.equal(once(out.stderr, '출처 패스: 04-state'), 1, '출처 패스가 정확히 한 번 나오지 않는다')
  assert.equal(once(out.stderr, '본문: 본문 문장'), 1, '본문이 정확히 한 번 나오지 않는다')
  assert.equal(once(out.stderr, '근거: 근거 문장'), 1, '근거가 정확히 한 번 나오지 않는다')
  assert.match(out.stderr, /`src\/a\.ts:1` — `const a = 1`/, '위치 줄이 없다')
  // stdout은 두 섹션 자리에 그대로 붙일 Markdown 전용이다 — 옮겨 적을 재료가
  // 거기 섞이면 상세 지적에 없는 finding의 본문이 그 자리에 들어간다.
  assert.doesNotMatch(out.stdout, /호출자 확인 필요|본문 문장/, 'stdout에 이동 항목이 샜다')
})

// verifier가 계약을 어겨 reason 없이 needs-context를 내면, 알림이 조용히
// 빈 칸으로 나가지 않고 그 사실을 적는다 — 옮겨 적는 쪽이 "사유가 없다"와
// "사유를 옮기지 못했다"를 구분할 수 있어야 한다.
test('CLI는 reason 없는 needs-context를 빈 칸이 아니라 사실로 적는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  const verdictsPath = join(dir, 'verdicts.json')
  writeFileSync(input, JSON.stringify({
    candidates: [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY' })],
  }), 'utf8')
  writeFileSync(verdictsPath, JSON.stringify({ verdicts: [{ candidateId: '04-3#1', disposition: 'needs-context' }] }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verdicts', verdictsPath, '--verification-state', 'ran',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0)
  assert.match(out.stderr, /추가 확인 이유: \(verifier가 reason을 내지 않았다/)
})

// active-deletion은 승인 파일이 있어야 켜진다(C-6B, #47). 승인의 기준(basis)은 지금 규칙
// 디렉터리에서 잰다 — 손으로 적은 해시는 계약이나 검증자 지시문이 바뀌는 순간 낡는다.
const CURRENT_BASIS = deletionBasis(RULES).value

const approvalFor = (impacts, { routes = ['isolated', 'bundle'], basis = CURRENT_BASIS, ...extra } = {}) => ({
  schemaVersion: 1,
  approvals: Object.fromEntries(impacts.map(impact => [impact, {
    approvedBy: '홍길동',
    approvedAt: '2026-10-01',
    verifierModel: 'claude-opus-5-5 (기록용)',
    falseSuppression: Object.fromEntries(routes.map(route => [route, { measured: 0.02, threshold: 0.05, samples: 120 }])),
    basis,
    ...extra,
  }])),
})

const renderGated = ({ candidates, verdicts, approval, phases, args = [] }) => {
  const dir = mkdtempSync(join(tmpdir(), 'render-gate-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates }), 'utf8')
  const extra = []
  if (verdicts) {
    writeFileSync(join(dir, 'verdicts.json'), JSON.stringify({ verdicts }), 'utf8')
    extra.push('--verdicts', join(dir, 'verdicts.json'))
  }
  if (approval !== undefined) {
    writeFileSync(join(dir, 'approval.json'), typeof approval === 'string' ? approval : JSON.stringify(approval), 'utf8')
    extra.push('--deletion-approval', join(dir, 'approval.json'))
  }
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', phases[0], '--phase-low', phases[1],
    '--workflow', 'full', '--verification-state', verdicts ? 'ran' : 'disabled', ...extra, ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  return out
}

const rejectedHigh = (id, rebuttal, extra = {}) => ({
  candidate: ok({ candidateId: id, ruleId: id.split('#')[0], impact: 'high', eligibility: 'VERIFY', route: 'isolated', content: { title: `지적 ${id.replace('#', ' ')}`, body: 'B' }, ...extra }),
  verdict: { candidateId: id, disposition: 'rejected', rebuttal },
})

// PR #85 리뷰 지적 2 — CLI 전체 경로로도 active-deletion 삭제 채널이
// stderr에 나오는지 본다. needs-context 알림과 같은 이유로 stdout에는 섞지
// 않는다 — stdout은 두 섹션 자리에 그대로 붙일 Markdown 전용이다.
test('CLI가 active-deletion 삭제를 stderr에 낸다', () => {
  const out = renderGated({
    candidates: [ok({
      candidateId: '04-3#1', ruleId: '04-3', impact: 'high', eligibility: 'VERIFY', route: 'isolated',
      location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'x' },
      content: { title: '지워지는 CLI 지적', body: 'B' },
    })],
    verdicts: [{ candidateId: '04-3#1', disposition: 'rejected', rebuttal: { kind: 'guard-exists' } }],
    approval: approvalFor(['high', 'low']),
    phases: ['active-deletion', 'active-deletion'],
  })
  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stdout, /지워지는 CLI 지적/, '상세 지적(stdout)에 그대로 남아있다')
  assert.match(out.stderr, /04-3/, 'stderr 알림에 ruleId가 없다')
  assert.match(out.stderr, /src\/a\.ts/, 'stderr 알림에 anchor path가 없다')
  assert.match(out.stderr, /guard-exists/, 'stderr 알림에 rebuttal.kind가 없다')
})

// --------------------------------------------- active-deletion 승인 (C-6B, #47)
//
// 반박된 지적이 지워지는 것을 막는 것은 `rollout-shadow`가 기본이라는 계약 문장 하나였고,
// `--phase-low active-deletion` 한 단어로 켜졌다. 이제 사람이 잰 승인 파일이 있어야 켜지고,
// 승인이 잰 검증자(반박 kind 목록·검증자 지시문)가 바뀌면 그 impact는 rollout-shadow로 돈다.

for (const phases of [['active-deletion', 'rollout-shadow'], ['rollout-shadow', 'active-deletion']]) {
  test(`승인 파일 없이 ${phases.join('/')}을 주면 exit 2이고 아무것도 그리지 않는다`, () => {
    const out = renderGated({ candidates: [ok()], phases })
    assert.equal(out.status, 2)
    assert.equal(out.stdout, '')
    assert.match(out.stderr, /--deletion-approval/)
    assert.match(out.stderr, /C-6B/)
  })
}

test('승인 파일을 줬는데 지울 phase가 없으면 모순이라 거부한다', () => {
  const out = renderGated({ candidates: [ok()], approval: approvalFor(['high', 'low']), phases: ['rollout-shadow', 'rollout-shadow'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /--deletion-approval/)
})

test('기준이 맞는 승인이면 지우고, 상세 지적 맨 위에 삭제 단계와 승인을 적는다', () => {
  const guard = rejectedHigh('04-3#1', { kind: 'guard-exists' })
  const moved = rejectedHigh('04-4#1', { kind: 'location-wrong', location: { kind: 'verified', path: 'src/real.ts', line: 5, quote: 'real()' } })
  const out = renderGated({
    candidates: [guard.candidate, moved.candidate], verdicts: [guard.verdict, moved.verdict],
    approval: approvalFor(['high']), phases: ['active-deletion', 'rollout-shadow'],
  })
  assert.equal(out.status, 0, out.stderr)
  assert.ok(out.stdout.startsWith('## 상세 지적\n\n삭제 단계: 영향 높음 `active-deletion` (승인 홍길동 · 2026-10-01 · isolated·bundle 경로) · 영향 낮음 `rollout-shadow` — 반박돼 이 절에서 지운 지적의 흔적은 `미해결 / 후속 확인`에 있다\n\n**지적 집계**'), out.stdout.slice(0, 300))
  assert.match(out.stdout, /^### 01 /m)
  assert.doesNotMatch(out.stdout, /지적 04-3 1/, 'guard-exists 반박은 지워져야 한다')
  assert.match(out.stderr, /04-3 \(src\/a\.ts\): guard-exists/)
  // 결함을 인정한 반박은 승인이 있어도 지우지 않는다(#45)
  assert.match(out.stdout, /#### 🔴 `04-4` 지적 04-4 1\n[^\n]*교차검증: `위치 이견 — 결함 유지`\n`src\/a\.ts:1` — `const a = 1`\n검증자가 짚은 위치\(실제 파일 내용과 맞춰 보지 않은 위치\): `src\/real\.ts:5` — `real\(\)`/)
  assert.doesNotMatch(out.stderr, /04-4/, '위치 이견은 삭제 알림에 오르지 않는다')
})

test('승인 뒤에 반박 kind 목록이나 검증자 지시문이 바뀌었으면 rollout-shadow로 돌고 그 사실을 알린다', () => {
  const guard = rejectedHigh('04-3#1', { kind: 'guard-exists' })
  const stale = approvalFor(['low'], { basis: { ...CURRENT_BASIS, rebuttalSha256: '0'.repeat(64) } })
  const out = renderGated({ candidates: [{ ...guard.candidate, impact: 'low', category: undefined }], verdicts: [guard.verdict], approval: stale, phases: ['rollout-shadow', 'active-deletion'] })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, /경고: 영향 낮음의 active-deletion 승인\(홍길동, 2026-10-01\)이 무효다 — 승인 뒤에 반박 kind 목록이 바뀌었다/)
  assert.match(out.stdout, /^## 상세 지적\n\n삭제 단계: 영향 높음 `rollout-shadow` · 영향 낮음 `rollout-shadow` \(active-deletion 승인 무효 — 승인 뒤에 반박 kind 목록이 바뀌었다\) — 반박된 지적은 지우지 않고 모두 이 절에 있다\n/)
  assert.match(out.stdout, /`04-3` 지적 04-3 1\n[^\n]*교차검증: `반박됨 — 관찰 중`/, '무효가 된 승인으로는 지우지 않는다')
  assert.doesNotMatch(out.stderr, /지워진 finding/)
})

test('active-deletion을 준 impact의 승인이 파일에 없으면 exit 2다 — high와 low는 따로 승인한다', () => {
  const out = renderGated({ candidates: [ok()], approval: approvalFor(['low']), phases: ['active-deletion', 'active-deletion'] })
  assert.equal(out.status, 2)
  assert.match(out.stderr, /approvals\.high/)
})

test('승인이 잰 경로 밖의 반박은 active-deletion이어도 지우지 않는다', () => {
  const isolated = rejectedHigh('04-3#1', { kind: 'unreachable' }, { impact: 'low', category: undefined })
  const bundle = rejectedHigh('04-3#2', { kind: 'unreachable' }, { impact: 'low', category: undefined, route: 'bundle' })
  const out = renderGated({
    candidates: [isolated.candidate, bundle.candidate], verdicts: [isolated.verdict, bundle.verdict],
    approval: approvalFor(['low'], { routes: ['isolated'] }), phases: ['rollout-shadow', 'active-deletion'],
  })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /영향 낮음 `active-deletion` \(승인 홍길동 · 2026-10-01 · isolated 경로만\)/)
  assert.doesNotMatch(out.stdout, /지적 04-3 1/, 'isolated 경로의 반박은 지운다')
  assert.match(out.stdout, /지적 04-3 2\n[^\n]*교차검증: `반박됨 — 관찰 중`/, 'bundle 경로의 반박은 승인 밖이라 남는다')
  assert.match(out.stderr, /impact 낮음: 1건/)
})

const brokenApprovals = [
  ['JSON이 아니다', '{ "schemaVersion": 1,', /읽지 못했다/],
  ['모르는 키', { ...approvalFor(['high']), note: 'x' }, /모르는 키 note/],
  ['허용치를 넘는 측정', approvalFor(['high'], { falseSuppression: { isolated: { measured: 0.2, threshold: 0.05, samples: 30 } } }), /허용치 0\.05를 넘는다/],
  ['표본 0', approvalFor(['high'], { falseSuppression: { isolated: { measured: 0, threshold: 0.05, samples: 0 } } }), /samples/],
  ['모르는 경로', approvalFor(['high'], { falseSuppression: { all: { measured: 0, threshold: 0.05, samples: 3 } } }), /경로는 isolated·bundle뿐/],
  ['날짜가 아니다', approvalFor(['high'], { approvedAt: '2026-02-30' }), /approvedAt/],
  ['승인자 없음', approvalFor(['high'], { approvedBy: ' ' }), /approvedBy/],
  ['basis가 해시가 아니다', approvalFor(['high'], { basis: { rebuttalSha256: 'abc', verifierPromptSha256: CURRENT_BASIS.verifierPromptSha256 } }), /rebuttalSha256/],
  ['schemaVersion', { ...approvalFor(['high']), schemaVersion: 2 }, /schemaVersion/],
]
for (const [why, approval, pattern] of brokenApprovals) {
  test(`계약에 맞지 않는 승인 파일은 exit 2다 — ${why}`, () => {
    const out = renderGated({ candidates: [ok()], approval, phases: ['active-deletion', 'rollout-shadow'] })
    assert.equal(out.status, 2)
    assert.equal(out.stdout, '')
    assert.match(out.stderr, pattern)
  })
}

test('--print-deletion-basis는 승인 파일에 적을 지금의 기준을 JSON으로 낸다', () => {
  const out = spawnSync(process.execPath, [SCRIPT, '--print-deletion-basis', '--rules', RULES], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(out.status, 0, out.stderr)
  const printed = JSON.parse(out.stdout)
  assert.deepEqual(printed, { basis: CURRENT_BASIS })
  assert.match(printed.basis.rebuttalSha256, /^[0-9a-f]{64}$/)
  assert.match(printed.basis.verifierPromptSha256, /^[0-9a-f]{64}$/)
})

test('둘 다 rollout-shadow면 삭제 단계 줄 없이 집계와 모듈을 그린다', () => {
  const guard = rejectedHigh('04-3#1', { kind: 'guard-exists' })
  const out = renderGated({ candidates: [guard.candidate], verdicts: [guard.verdict], phases: ['rollout-shadow', 'rollout-shadow'] })
  assert.equal(out.status, 0, out.stderr)
  assert.ok(out.stdout.startsWith('## 상세 지적\n\n**지적 집계**'), out.stdout.slice(0, 200))
  assert.match(out.stdout, /^### 01 /m)
  assert.doesNotMatch(out.stdout, /삭제 단계/)
})

// 같은 계약도 체크아웃에 따라 CRLF로 풀린다. 기준이 줄 끝에 흔들리면 승인을 쓴 기계에서만 삭제가 켜진다.
test('삭제 기준은 줄 끝(CRLF·LF)에 흔들리지 않고, 반박 kind 목록이 바뀌면 달라진다', () => {
  const copy = transform => {
    const dir = mkdtempSync(join(tmpdir(), 'render-basis-'))
    for (const name of ['workflow-contract.md', 'verifier-prompt.md']) {
      writeFileSync(join(dir, name), transform(readFileSync(join(RULES, name), 'utf8').replace(/\r\n/g, '\n')), 'utf8')
    }
    const basis = deletionBasis(dir)
    rmSync(dir, { recursive: true, force: true })
    return basis.value
  }
  const lf = copy(text => text)
  assert.deepEqual(copy(text => text.replace(/\n/g, '\r\n')), lf)
  assert.deepEqual(lf, CURRENT_BASIS)
  const relabelled = copy(text => text.replace('"other": "닫힌 목록 밖의 사유', '"other": "목록 밖의 사유'))
  assert.notEqual(relabelled.rebuttalSha256, lf.rebuttalSha256)
  assert.notEqual(relabelled.verifierPromptSha256, lf.verifierPromptSha256, '검증자 지시문에는 manifest가 주입된다')
})

test('삭제 기준을 만들 재료가 없으면 사유를 낸다', () => {
  assert.match(deletionBasis(join(tmpdir(), 'no-such-rules-dir')).error, /workflow-contract\.md/)
})

test('validateDeletionApproval — 맞는 승인은 문제가 없다', () => {
  assert.deepEqual(validateDeletionApproval(approvalFor(['high', 'low'])), [])
  assert.deepEqual(validateDeletionApproval([]), ['승인 파일이 JSON 객체가 아니다'])
  assert.ok(validateDeletionApproval({ schemaVersion: 1, approvals: { medium: {} } }).some(problem => /high·low뿐/.test(problem)))
})

test('gateDeletion — 승인이 맞는 impact만 지우고, 요청하지 않은 impact의 승인은 쓰지 않는다', () => {
  const gate = gateDeletion({ high: 'rollout-shadow', low: 'active-deletion' }, approvalFor(['high', 'low'], { routes: ['isolated'] }), CURRENT_BASIS)
  assert.deepEqual(gate.value.phaseByImpact, { high: 'rollout-shadow', low: 'active-deletion' })
  assert.deepEqual(gate.value.impacts.low.routes, ['isolated'])
  assert.deepEqual(gate.value.warnings, [])
  const stale = gateDeletion({ high: 'active-deletion', low: 'rollout-shadow' }, approvalFor(['high'], { basis: { ...CURRENT_BASIS, verifierPromptSha256: 'f'.repeat(64) } }), CURRENT_BASIS)
  assert.deepEqual(stale.value.phaseByImpact, { high: 'rollout-shadow', low: 'rollout-shadow' })
  assert.deepEqual(stale.value.impacts.high.invalidated, ['검증자 지시문'])
})

test('render를 승인 정보 없이 active-deletion으로 불러도 삭제 단계 줄은 나온다 — 승인 기록이 없다고 적는다', () => {
  assert.equal(deletionPhaseLine({ high: 'rollout-shadow', low: 'rollout-shadow' }), null)
  const { markdown } = render([ok()], new Map(), { high: 'active-deletion', low: 'rollout-shadow' }, VOCAB, [{ kind: 'module', id: '04', title: '상태와 Effect' }], 'ran')
  assert.ok(markdown.startsWith('## 상세 지적\n\n삭제 단계: 영향 높음 `active-deletion` (승인 기록 없음) · 영향 낮음 `rollout-shadow` — '), markdown)
})

// #45 — 판정 파일의 rebuttal.location이 CLI loader를 지나 렌더까지 살아 와야 한다. loader는
// 판정 파일을 읽는 유일한 자리라, 거기서 버리면 "위치가 틀렸다"는 말만 남는다.
test('CLI가 location-wrong 반박의 위치를 판정 파일에서 읽어 지적 아래에 그린다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  const verdictsPath = join(dir, 'verdicts.json')
  writeFileSync(input, JSON.stringify({
    candidates: [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', route: 'isolated', content: { title: '위치만 틀린 결함', body: 'B' } })],
  }), 'utf8')
  writeFileSync(verdictsPath, JSON.stringify({
    verdicts: [{
      candidateId: '04-3#1', disposition: 'rejected', evidence: 'e', location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'const a = 1' },
      rebuttal: { kind: 'location-wrong', location: { kind: 'verified', path: 'src/real.ts', line: 7, quote: 'real()' } },
    }],
  }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verdicts', verdictsPath, '--verification-state', 'ran',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /#### 🔴 `04-3` 위치만 틀린 결함\n[^\n]*교차검증: `위치 이견 — 결함 유지`\n`src\/a\.ts:1` — `const a = 1`\n검증자가 짚은 위치\(실제 파일 내용과 맞춰 보지 않은 위치\): `src\/real\.ts:7` — `real\(\)`\n/)
})

// PR #85 리뷰 지적 2b/3 — CLI 전체 경로에서도 disabled가 검증 대상(VERIFY)
// finding에 꺼짐 토큰을 찍는지 본다. --verdicts를 아예 안 줘도(검증을
// 껐으므로 판정 파일 자체가 없는 것이 정상) 축이 사라지지 않고 꺼짐으로
// 남아야 한다. eligibility를 명시적으로 VERIFY로 둔다 — `ok()`의 기본값은
// SKIP-VERIFY이고(대상 자체가 아니었던 후보), 그 경우는 disabled에서도
// `대상 아님`을 유지해야 한다(바로 아래 disabled/eligibility 테스트가 그
// 구분을 본다). 이 테스트는 "검증 대상이었는데 껐다"만 확인한다.
test('CLI가 --verification-state disabled에서 검증 대상 finding에 꺼짐을 찍는다', () => {
  const out = runWith([ok({ eligibility: 'VERIFY' })])
  assert.equal(out.status, 0)
  assert.match(out.stdout, /교차검증: `꺼짐`/)
})

// -------------------------------------------------------- 정렬·순번·교차검증 라벨
//
// 이 셋은 Task 6이 조립할 render()가 어떤 순서·모양으로 finding을 묶을지를
// 결정한다. renderFinding 자체(헤딩·축 줄·슬롯)는 이미 위에서 검증했다.

test('같은 규칙 ID가 여럿이면 순번을 붙인다', () => {
  const out = withInstanceNumbers([
    ok({ candidateId: '11-6#1', ruleId: '11-6' }),
    ok({ candidateId: '11-6#2', ruleId: '11-6' }),
    ok({ candidateId: '04-3#1', ruleId: '04-3' }),
  ])
  assert.deepEqual(out.map(c => c.renderedRuleId), ['11-6 (1/2)', '11-6 (2/2)', '04-3'])
})

test('순번의 분모는 리포트 전체 기준이다', () => {
  const out = withInstanceNumbers([
    ok({ candidateId: '07-1#1', ruleId: '07-1' }),
    ok({ candidateId: '07-1#2', ruleId: '07-1' }),
    ok({ candidateId: '07-1#3', ruleId: '07-1' }),
  ])
  assert.deepEqual(out.map(c => c.renderedRuleId), ['07-1 (1/3)', '07-1 (2/3)', '07-1 (3/3)'])
})

test('규칙 ID를 문자열이 아니라 숫자로 정렬한다', () => {
  const sorted = [
    ok({ candidateId: '04-10#1', ruleId: '04-10' }),
    ok({ candidateId: '04-3#1', ruleId: '04-3' }),
  ].sort(compareCandidates)
  assert.deepEqual(sorted.map(c => c.ruleId), ['04-3', '04-10'])
})

test('모듈 번호가 규칙 번호보다 먼저다', () => {
  const sorted = [
    ok({ candidateId: '11-1#1', ruleId: '11-1' }),
    ok({ candidateId: '04-9#1', ruleId: '04-9' }),
  ].sort(compareCandidates)
  assert.deepEqual(sorted.map(c => c.ruleId), ['04-9', '11-1'])
})

// 문자 접두 규칙 ID(EX-/P-/A-/C-, 전문 패스)가 섞여도 compareCandidates가
// 죽지 않는지 본다. 숫자 모듈끼리의 순서만큼 이 저장소가 요구하는 건
// 아니지만, 크래시하면 Task 6의 render 전체가 죽는다.
test('문자 접두 규칙 ID가 섞여도 죽지 않고 정렬된다', () => {
  const sorted = [
    ok({ candidateId: 'EX-2#1', ruleId: 'EX-2' }),
    ok({ candidateId: '04-3#1', ruleId: '04-3' }),
    ok({ candidateId: 'P-1#1', ruleId: 'P-1' }),
    ok({ candidateId: 'A-1#1', ruleId: 'A-1' }),
    ok({ candidateId: 'C-1#1', ruleId: 'C-1' }),
  ].sort(compareCandidates)
  assert.deepEqual(sorted.map(c => c.ruleId), ['04-3', 'A-1', 'C-1', 'EX-2', 'P-1'])
})

test('검증 대상이 아니면 대상 아님이다', () => {
  const label = labelFor(ok({ eligibility: 'SKIP-VERIFY' }), new Map(), { high: 'active-deletion', low: 'active-deletion' }, VOCAB)
  assert.equal(label, '대상 아님')
})

test('판정이 없는 검증 대상은 검증 실패다', () => {
  const label = labelFor(ok({ eligibility: 'VERIFY' }), new Map(), { high: 'active-deletion', low: 'active-deletion' },
    { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'verification-unavailable': '검증 실패' } })
  assert.equal(label, '검증 실패')
})

// 리뷰 fix round 1, Important 2 — verdictByCandidateId의 값은 더 이상 disposition
// 문자열 하나가 아니라 { disposition, rebuttalKind } 객체다(아래
// "rebuttal.kind = other" 절 참고). rebuttal이 없는 판정에서는 rebuttalKind를
// 그냥 생략한다.
test('반박된 finding은 active-deletion에서 사라진다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }]])
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, VOCAB), null)
})

test('반박된 finding은 rollout-shadow에서 관찰 중으로 남는다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'rejected-shadow': '반박됨 — 관찰 중' } }
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, vocab), '반박됨 — 관찰 중')
})

test('needs-context 판정은 범위 미확정이다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'needs-context' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'scope-open': '범위 미확정' } }
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, vocab), '범위 미확정')
})

// PR #85 리뷰 지적 2a — 계약의 상태표(C-6B)는 scope-open을 "openQuestion으로
// 이동"이라고 적는다. `labelFor`가 라벨을 낼 수 있다는 것과, `render`가 그
// finding을 상세 지적에 라벨을 단 채로 남겨도 된다는 것은 다른 이야기다.
// render는 이 renderer가 소유하지 않는 `미해결 / 후속 확인` 섹션으로 빠져야
// 할 후보를 상세 지적에서 빼고, 무엇이 빠졌는지를 돌려줘야 한다 — 조용히
// 사라지면 안 되기 때문이다.
test('needs-context finding은 상세 지적에서 빠지고 이동 목록으로 돌아온다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY',
         content: { title: '범위 미확정 지적', body: 'B' } }),
  ]
  const verdicts = new Map([['04-3#1', { disposition: 'needs-context', reason: '호출자를 diff 밖에서 확인해야 한다' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'scope-open': '범위 미확정' } }
  const { markdown, movedToOpenQuestions } = render(candidates, verdicts,
    { high: 'active-deletion', low: 'active-deletion' }, vocab,
    [{ kind: 'module', id: '04', title: '상태와 Effect' }], 'ran')
  assert.doesNotMatch(markdown, /범위 미확정 지적/, '상세 지적 본문에 그대로 남아있다')
  assert.doesNotMatch(markdown, /교차검증: `범위 미확정`/, '라벨을 단 채로 상세 지적에 남아있다')
  assert.match(markdown, /상세 표시 0건 \+ 범위 미확정 1건/)
  // 지적이 모두 옮겨진 모듈은 「지적 없음.」이 아니다 — 리뷰어가 지적을 냈고 그 지적이 어디 있는지 적는다(PR #126 리뷰)
  assert.match(markdown, /### 04 상태와 Effect\n\n상세 지적에 남은 지적 없음 — 이 모듈의 지적 1건\(범위 미확정 1건\)은 `미해결 \/ 후속 확인`에 있다\./)
  assert.doesNotMatch(markdown, /^지적 없음\.$/m)
  assert.doesNotMatch(markdown, /「지적 없음\.」은/, '「지적 없음.」 절이 없으면 그 뜻을 푼 문장도 없다')
  assert.deepEqual(movedToOpenQuestions, [{
    id: '04-3#1', ruleId: '04-3', title: '범위 미확정 지적',
    reason: '호출자를 diff 밖에서 확인해야 한다', impact: 'high',
    content: { title: '범위 미확정 지적', body: 'B' },
    location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'const a = 1' },
    locationCheck: 'location-ok',
    sources: [],
  }])
})

// 범위 미확정으로 옮긴 지적은 `미해결 / 후속 확인`이 유일한 자리다. 렌더 결과에 제목과 사유만 싣던 때에는 그 지적의 본문 ·
// 근거 · 출처 패스가 리포트에서 사라졌고, 지적이 모두 옮겨진 패스·모듈은 「지적 없음.」으로 찍혔다(PR #126 리뷰).
test('범위 미확정으로 옮긴 지적은 본문 · 근거 · 출처 패스 · 위치를 들고, 그 모듈은 빠진 지적의 행선지를 적는다', () => {
  const candidates = [
    ok({ candidateId: 'A-1#1', ruleId: 'A-1', eligibility: 'VERIFY', sources: ['math', '04-state'],
      location: { kind: 'unverified', reason: '인용한 줄이 diff에 없다' },
      content: { title: '행렬 저장 순서', body: '열 우선으로 읽는다', evidence: '`m[i][j]`를 `m[j][i]`로 쓴다' } }),
    ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', content: { title: '상태 덮어쓰기', body: 'B' } }),
  ]
  const verdicts = new Map([
    ['A-1#1', { disposition: 'needs-context', reason: '호출자의 저장 순서를 봐야 한다' }],
    ['04-3#1', { disposition: 'upheld' }],
  ])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'scope-open': '범위 미확정', upheld: '유지' } }
  const sections = [{ kind: 'module', id: '04', title: '상태' }, { kind: 'pass', id: 'math', title: '수학', prefixes: ['A', 'C'], source: 'math' }]
  const out = render(candidates, verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, vocab, sections, 'ran')
  assert.match(out.markdown, /### 수학\n\n상세 지적에 남은 지적 없음 — 이 모듈의 지적 1건\(범위 미확정 1건\)은 `미해결 \/ 후속 확인`에 있다\./)
  assert.deepEqual(out.passStates, [{ id: 'math', title: '수학', state: 'ran', count: 0, left: { moved: 1, removed: 0 } }])
  assert.deepEqual(movedFact(out.movedToOpenQuestions[0]), {
    label: 'A-1', title: '행렬 저장 순서', reason: '호출자의 저장 순서를 봐야 한다', impact: 'high', anchor: null,
    locationText: '위치 미확인 사유: 인용한 줄이 diff에 없다', body: '열 우선으로 읽는다', evidence: '`m[i][j]`를 `m[j][i]`로 쓴다',
    sources: ['math', '04-state'],
  })
})

// fast는 지적이 있는 모듈만 싣는다 — 지적이 모두 옮겨진 모듈을 빼면, 압축 규칙 줄 아래에 "규칙 모듈에서 나온 지적 없음"만 남는다
test('fast에서 지적이 모두 범위 미확정으로 옮겨진 모듈도 싣고, 「지적 없음」으로 적지 않는다', () => {
  const candidates = [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', content: { title: '상태 덮어쓰기', body: 'B' } })]
  const verdicts = new Map([['04-3#1', { disposition: 'needs-context', reason: '부모를 봐야 한다' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'scope-open': '범위 미확정' } }
  const digest = (id, title) => ({ kind: 'module', id, title, digest: 'fast.md', onlyWithFindings: true })
  const { markdown } = render(candidates, verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, vocab, [digest('01', '구조'), digest('04', '상태')], 'ran')
  assert.match(markdown, /### 04 상태\n\n상세 지적에 남은 지적 없음 — 이 모듈의 지적 1건\(범위 미확정 1건\)/)
  assert.doesNotMatch(markdown, /### 01 /)
  assert.doesNotMatch(markdown, /에서 나온 지적 없음/)
})

// 2026-09-28 라운드 리뷰 지적 1 — 이 채널은 needs-context finding의 **유일한
// 출구**다. 상세 지적에서 빠진 뒤 여기에 없는 것은 리포트 어디에도 없다.
// 그런데 id·ruleId·title만 실어 보내면 받는 쪽이 producer JSON을 다시 열어
// 사유와 본문을 찾아야 하고, 그 왕복이 이 렌더러가 없애려는 수작업이다.
test('needs-context 이동 항목은 옮겨 적을 재료를 전부 들고 나온다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY',
         source: '04-state', sources: ['04-state', 'props'],
         content: { title: '제목', body: '본문', evidence: '근거', recommendation: '제안' } }),
  ]
  const verdicts = new Map([['04-3#1', { disposition: 'needs-context', reason: '범위 밖 호출자 확인 필요' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'scope-open': '범위 미확정' } }
  const [moved] = render(candidates, verdicts, { high: 'active-deletion', low: 'active-deletion' },
    vocab, [{ kind: 'module', id: '04', title: '상태와 Effect' }], 'ran').movedToOpenQuestions
  assert.equal(moved.reason, '범위 밖 호출자 확인 필요', 'verifier가 낸 reason이 유실됐다')
  assert.equal(moved.content.evidence, '근거', '본문 슬롯이 유실됐다')
  assert.deepEqual(moved.sources, ['04-state', 'props'], '출처 패스가 유실됐다')
  assert.equal(moved.location.path, 'src/a.ts', '위치가 유실됐다')
  assert.equal(moved.locationCheck, 'location-ok', '위치 확인 결과가 유실됐다')
})

// source 하나만 있는 경로(exactDedup이 병합하지 않은 보통의 finding)에서도
// sources 배열로 정규화해 돌려준다 — 받는 쪽이 두 모양을 다시 가르지 않게 한다.
test('needs-context 이동 항목은 source 하나도 배열로 정규화한다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', source: '04-state' }),
  ]
  const verdicts = new Map([['04-3#1', { disposition: 'needs-context', reason: 'r' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'scope-open': '범위 미확정' } }
  const [moved] = render(candidates, verdicts, { high: 'active-deletion', low: 'active-deletion' },
    vocab, [{ kind: 'module', id: '04', title: '상태와 Effect' }], 'ran').movedToOpenQuestions
  assert.deepEqual(moved.sources, ['04-state'])
})

// PR #85 리뷰 지적 2b/3 — "검증을 껐다"와 "이 리포트에는 검증 축 자체가
// 없다"는 다른 사실이다(계약이 verification-disabled와
// verification-unavailable을 가르는 것과 같은 이유). 종전에는 --verdicts를
// 안 주면 축 자체가 사라져 두 경우가 구분되지 않았다.
//
// 그런데 verificationState='disabled'가 "판정 유무와 무관하다"는 것이
// "eligibility와도 무관하다"는 뜻은 아니다. disposition 표(C-6B)는
// `verification-disabled`를 "검증을 끈 실행의 **검증 대상**"에만 부여한다
// — SKIP-VERIFY 후보는 이 실행이 검증을 껐든 켰든 애초에 대상이 아니다
// (`not-eligible` — SKIP-VERIFY 후보). eligibility는 후보 자체의 성질이지
// 그 pass가 실제로 돌았는지에 좌우되지 않는다. 이전 버전은 이 교차를
// 놓치고 SKIP-VERIFY 후보에도 꺼짐을 찍었다 — 이 테스트가 그 잘못된 읽기를
// 그대로 하드코딩하고 있었다.
test('verification-state가 disabled여도 대상 아님은 대상 아님으로 남고 검증 대상만 꺼짐이 찍힌다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'SKIP-VERIFY',
         content: { title: '대상 아님이었던 지적', body: 'B1' } }),
    ok({ candidateId: '11-6#1', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'VERIFY',
         content: { title: '검증 대상이었던 지적', body: 'B2' } }),
  ]
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'verification-disabled': '꺼짐' } }
  // verdicts를 하나도 안 줘도(빈 Map) disabled는 라벨을 낸다 — ran과 달리
  // 판정 데이터에 의존하지 않는다.
  const { markdown, movedToOpenQuestions } = render(candidates, new Map(),
    { high: 'active-deletion', low: 'active-deletion' }, vocab,
    [{ kind: 'module', id: '04', title: '상태와 Effect' }, { kind: 'module', id: '11', title: '스타일링' }], 'disabled')
  const axisLines = [...markdown.matchAll(/교차검증: `([^`]+)`/g)].map(m => m[1])
  assert.deepEqual(axisLines, ['대상 아님', '꺼짐'])
  assert.deepEqual(movedToOpenQuestions, [], 'disabled는 needs-context 이동 대상이 없다')
})

test('upheld 판정은 유지다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'upheld' }]])
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, VOCAB), '유지')
})

// 리뷰 fix round 2 — labelFor의 마지막 줄(`return tokens.upheld`)은 닫힌
// 목록 검사 없는 catch-all이었다. 오타나 이 코드가 모르는 disposition이
// 들어오면 반박됐거나 판정이 불확실한 finding에 "교차검증: `유지`"라는
// 거짓 표기가 찍히고, 독자는 리포트만 보고는 그 사실을 알 수 없다.
// tally-verdicts.mjs가 같은 상황(C-6B 닫힌 목록 밖 disposition)에서 죽는
// 것과 같은 이유로 여기서도 조용히 넘기지 않고 던진다.
// 결과 스냅숏(#88 PR 0)과 리포트가 같은 함수로 disposition을 정한다. 두 곳이 각자
// 정하면 JSON과 리포트가 같은 후보를 다르게 말할 수 있다.
test('dispositionOf는 C-6B 표의 값을 낸다 — 오케스트레이터가 부여하는 값까지', () => {
  const verify = ok({ eligibility: 'VERIFY' })
  const skip = ok({ eligibility: 'SKIP-VERIFY' })
  assert.equal(dispositionOf(skip, undefined, 'ran'), 'not-eligible')
  assert.equal(dispositionOf(skip, undefined, 'disabled'), 'not-eligible', 'eligibility는 검증을 껐는지와 무관하다')
  assert.equal(dispositionOf(verify, { disposition: 'upheld' }, 'disabled'), 'verification-disabled', 'disabled는 판정을 보지 않는다')
  assert.equal(dispositionOf(verify, undefined, 'ran'), 'verification-unavailable')
  assert.equal(dispositionOf(verify, { disposition: 'upheld' }, 'ran'), 'upheld')
  assert.equal(dispositionOf(verify, { disposition: 'rejected' }, 'ran'), 'rejected')
  assert.equal(dispositionOf(verify, { disposition: 'needs-context' }, 'ran'), 'scope-open')
  assert.throws(() => dispositionOf(verify, { disposition: 'totally-bogus' }, 'ran'), /totally-bogus/)
  assert.throws(() => dispositionOf(verify, undefined, undefined), /ran.*disabled/)
})

test('닫힌 목록 밖 disposition은 유지로 흘려보내지 않고 던진다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'totally-bogus' }]])
  assert.throws(
    () => labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, VOCAB),
    /totally-bogus/,
  )
})

// 리뷰 fix round 1, Important 1 — 위의 정렬 테스트는 전부 ruleId가 다른 후보만
// 썼다. compareCandidates의 candidateId tie-break(같은 ruleId일 때만 타는
// 마지막 줄)은 그 테스트들로는 한 번도 실행되지 않는다. withInstanceNumbers는
// 정렬된 배열의 "그 자리 순서"로 (n/총)을 매기므로, tie-break가 뒤집히거나
// 지워지면 같은 ruleId의 두 finding이 서로의 순번과 — 렌더링에서는 서로의
// 본문까지 — 뒤바뀐 채로 나가는데도 이 파일의 11개 테스트는 전부 그대로
// 통과한다. 그래서 순서 자체를 candidateId로 직접 확인한다.
test('같은 규칙 ID의 형제는 candidateId로 정렬해 순번이 서로 바뀌지 않게 한다', () => {
  const sorted = [
    ok({ candidateId: '11-6#2', ruleId: '11-6' }),
    ok({ candidateId: '11-6#1', ruleId: '11-6' }),
  ].sort(compareCandidates)
  assert.deepEqual(sorted.map(c => c.candidateId), ['11-6#1', '11-6#2'])
})

// -------------------------------------------------------- rebuttal.kind = other
//
// 리뷰 fix round 1, Important 2 — 계약(C-6B)은 `other`가 어떤 phase에서도
// finding을 지우지 않는다고 세 번 못박는다. 그런데 labelFor는 disposition만
// 보고 `rejected`면 active-deletion에서 무조건 null을 냈다 — `other`도 그
// 경로를 탔고, 그러면 차단해야 할 🔴가 계약이 금지한 그 우회로로 사라진다.
// 이걸 구분하려면 verdict 채널이 disposition 문자열 하나가 아니라
// `{ disposition, rebuttalKind }`를 실어야 한다. 이 시점부터
// verdictByCandidateId의 값은 문자열이 아니라 이 객체 모양이다 — 아래 세
// 테스트와 위의 세 판정 테스트(rejected/needs-context/upheld)가 그 모양을
// 쓴다.

test('rebuttal.kind가 other면 active-deletion에서도 사라지지 않는다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'other' }]])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'rejected-other': '반박 시도 — 분류 밖' } }
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, vocab), '반박 시도 — 분류 밖')
})

test('rebuttal.kind가 other면 rollout-shadow에서도 분류 밖으로 남는다 — 관찰 중이 아니다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'other' }]])
  const vocab = {
    ...VOCAB,
    crossVerification: { ...VOCAB.crossVerification, 'rejected-other': '반박 시도 — 분류 밖', 'rejected-shadow': '반박됨 — 관찰 중' },
  }
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, vocab), '반박 시도 — 분류 밖')
})

// 판정 · 요약을 쓰는 스크립트는 렌더 결과의 entries만 본다 — 반박의 종류가 없으면 위치 이견(결함 인정)도 「확인된 결함
// 아님」으로 풀어 쓴다(PR #126 리뷰에서 재현).
test('그린 지적의 목록(entries)은 반박된 지적의 반박 종류를 싣는다', () => {
  const verdicts = new Map([
    ['04-3#1', { disposition: 'rejected', rebuttalKind: 'location-wrong', rebuttalLocation: { kind: 'verified', path: 'src/real.ts', line: 5, quote: 'real()' } }],
    ['04-4#1', { disposition: 'upheld' }],
  ])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'rejected-location-wrong': '위치 이견 — 결함 유지', upheld: '유지' } }
  const { entries } = render([ok({ eligibility: 'VERIFY' }), ok({ candidateId: '04-4#1', ruleId: '04-4', eligibility: 'VERIFY' })], verdicts,
    { high: 'rollout-shadow', low: 'rollout-shadow' }, vocab, [{ kind: 'module', id: '04', title: '상태' }], 'ran')
  assert.deepEqual(entries.map(entry => [entry.label, entry.disposition, entry.rebuttalKind]), [['04-3', 'rejected', 'location-wrong'], ['04-4', 'upheld', undefined]])
})

test('rebuttal.kind가 other가 아니면 active-deletion에서 그대로 사라진다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }]])
  assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, VOCAB), null)
})

// ------------------------------------------------ rebuttal.kind = location-wrong (#45)
//
// `location-wrong`은 "결함은 성립하나 위치가 틀렸다"다 — 검증자가 결함을 인정한 반박이다.
// 그런데 manifest의 deletionAllowingKinds에 들어 있었고, 렌더러는 그 목록을 읽지 않고
// `other`만 살렸다. 그래서 active-deletion에서는 줄 번호가 틀렸다는 이유로 진짜 결함이
// 지워졌다. 이제 삭제 여부는 manifest의 목록이 정하고, 목록 밖의 kind는 어느 phase에서도
// 지적을 남긴다.

const LOCATION_VOCAB = {
  ...VOCAB,
  crossVerification: {
    ...VOCAB.crossVerification,
    'rejected-shadow': '반박됨 — 관찰 중',
    'rejected-other': '반박 시도 — 분류 밖',
    'rejected-location-wrong': '위치 이견 — 결함 유지',
  },
}

for (const phase of ['active-deletion', 'rollout-shadow']) {
  test(`location-wrong 반박은 ${phase}에서도 지워지지 않고 제 이름으로 남는다`, () => {
    const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'location-wrong' }]])
    assert.equal(labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: phase, low: phase }, LOCATION_VOCAB), '위치 이견 — 결함 유지')
  })
}

test('rejected인데 rebuttal.kind가 없거나 목록 밖이면 지우지도 남기지도 않고 던진다', () => {
  for (const verdict of [{ disposition: 'rejected' }, { disposition: 'rejected', rebuttalKind: 'made-up' }]) {
    const verdicts = new Map([['04-3#1', verdict]])
    for (const phase of ['active-deletion', 'rollout-shadow']) {
      assert.throws(() => labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: phase, low: phase }, LOCATION_VOCAB), /rebuttal\.kind/)
    }
  }
})

test('삭제를 허용하는 kind 목록을 받지 못하면 기본값으로 지우지 않고 던진다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }]])
  const { deletionAllowingKinds: _dropped, ...vocab } = LOCATION_VOCAB
  assert.throws(() => labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'active-deletion', low: 'active-deletion' }, vocab), /deletionAllowingKinds/)
})

test('지우지 않는 반박의 표기 토큰이 없으면 축 줄을 조용히 빼지 않고 던진다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'location-wrong' }]])
  assert.throws(() => labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, VOCAB), /rejected-location-wrong/)
})

test('검증 대상이 아니었던 후보는 판정이 있어도 검증자의 자리 줄을 그리지 않는다', () => {
  const candidates = [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'SKIP-VERIFY' })]
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'location-wrong', rebuttalLocation: { kind: 'verified', path: 'src/real.ts', line: 1, quote: 'r' } }]])
  const { markdown } = render(candidates, verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, LOCATION_VOCAB, [{ kind: 'module', id: '04', title: '상태와 Effect' }], 'ran')
  assert.match(markdown, /교차검증: `대상 아님`/)
  assert.doesNotMatch(markdown, /검증자가 짚은 위치/)
})

test('phase가 두 값 밖이면 지우는 쪽으로 넘어가지 않고 던진다', () => {
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }]])
  assert.throws(() => labelFor(ok({ eligibility: 'VERIFY' }), verdicts, { low: 'active-deletion' }, LOCATION_VOCAB), /phase/)
})

const LOCATION_SECTIONS = [{ kind: 'module', id: '04', title: '상태와 Effect' }, { kind: 'module', id: '11', title: '스타일링' }]

test('active-deletion에서 location-wrong 지적은 상세 지적에 원 등급으로 남고, guard-exists 지적만 지워진다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', impact: 'high', confidence: 'high', eligibility: 'VERIFY', route: 'isolated',
         content: { title: '위치만 틀린 결함', body: 'B1' } }),
    ok({ candidateId: '11-6#1', ruleId: '11-6', impact: 'high', confidence: 'high', eligibility: 'VERIFY', route: 'isolated',
         location: { kind: 'verified', path: 'src/guarded.ts', line: 3, quote: 'guarded()' },
         content: { title: '가드가 막는 지적', body: 'B2' } }),
  ]
  const verdicts = new Map([
    ['04-3#1', { disposition: 'rejected', rebuttalKind: 'location-wrong', rebuttalLocation: { kind: 'verified', path: 'src/real.ts', line: 9, endLine: 11, quote: 'real()' } }],
    ['11-6#1', { disposition: 'rejected', rebuttalKind: 'guard-exists', rebuttalLocation: { kind: 'verified', path: 'src/guard.ts', line: 1, quote: 'if (!x) return' } }],
  ])
  const { markdown, activeDeletionRemovals } = render(candidates, verdicts, { high: 'active-deletion', low: 'active-deletion' },
    LOCATION_VOCAB, LOCATION_SECTIONS, 'ran')
  // 등급은 두 축에서 나온 그대로(🔴)이고, 상태는 축 줄 한 곳에서 말한다.
  assert.match(markdown, /#### 🔴 `04-3` 위치만 틀린 결함\n영향: 높음 \(데이터 손상·유실\) · 확신: 높음 · 교차검증: `위치 이견 — 결함 유지`\n`src\/a\.ts:1` — `const a = 1`\n검증자가 짚은 위치\(실제 파일 내용과 맞춰 보지 않은 위치\): `src\/real\.ts:9-11` — `real\(\)`\n본문: B1/)
  assert.doesNotMatch(markdown, /가드가 막는 지적/, 'guard-exists 반박은 active-deletion에서 지워져야 한다 — 회귀 방지')
  assert.deepEqual(activeDeletionRemovals, { high: [{ ruleId: '11-6', path: 'src/guarded.ts', rebuttalKind: 'guard-exists' }], lowCount: 0 })
})

test('rollout-shadow에서도 location-wrong 지적은 관찰 중이 아니라 위치 이견으로 남고 검증자의 자리를 함께 그린다', () => {
  const candidates = [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', content: { title: '위치만 틀린 결함', body: 'B1' } })]
  const verdicts = new Map([['04-3#1', {
    disposition: 'rejected', rebuttalKind: 'location-wrong',
    rebuttalLocation: { kind: 'deleted', path: 'src/old.ts', lineBefore: 4, quote: 'old()' },
  }]])
  const { markdown, activeDeletionRemovals } = render(candidates, verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' },
    LOCATION_VOCAB, LOCATION_SECTIONS, 'ran')
  assert.match(markdown, /교차검증: `위치 이견 — 결함 유지`/)
  assert.doesNotMatch(markdown, /관찰 중/)
  // deleted 위치는 producer 위치 줄과 같은 규칙으로 merge-base의 줄 번호(lineBefore)를 쓴다.
  assert.match(markdown, /\n검증자가 짚은 위치\(실제 파일 내용과 맞춰 보지 않은 위치\): `src\/old\.ts:4` — `old\(\)`\n/)
  assert.deepEqual(activeDeletionRemovals, { high: [], lowCount: 0 })
})

test('location-wrong 판정에 위치가 없으면 빈 칸 대신 그 사실을 적는다', () => {
  const candidates = [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY' })]
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'location-wrong' }]])
  const { markdown } = render(candidates, verdicts, { high: 'active-deletion', low: 'active-deletion' }, LOCATION_VOCAB, LOCATION_SECTIONS, 'ran')
  assert.match(markdown, /\n검증자가 짚은 위치: 판정에 위치가 없다\n/)
})

test('검증자의 자리 줄은 location-wrong에만 붙는다 — 다른 반박의 위치는 막는 코드의 자리라 뜻이 다르다', () => {
  const candidates = [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY' })]
  const verdicts = new Map([['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists', rebuttalLocation: { kind: 'verified', path: 'src/guard.ts', line: 1, quote: 'g' } }]])
  const { markdown } = render(candidates, verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, LOCATION_VOCAB, LOCATION_SECTIONS, 'ran')
  assert.doesNotMatch(markdown, /검증자가 짚은 위치/)
})

// 들어온 후보는 모두 정확히 한 곳으로 간다(#45). 손으로 재구성한 사본으로도 맞는 등식은
// 근거가 되지 못하므로 렌더러가 직접 센다.
test('cardinality — 그린 지적·이동·삭제의 합이 후보 수와 다르면 던진다', () => {
  assert.doesNotThrow(() => checkCardinality(5, { drawn: 2, moved: 1, removedHigh: 1, removedLow: 1 }))
  assert.throws(() => checkCardinality(5, { drawn: 2, moved: 1, removedHigh: 1, removedLow: 0 }), /후보 5건 중 4건/)
})

test('cardinality — render가 돌려주는 세 통의 합은 후보 수와 같다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', impact: 'high', eligibility: 'VERIFY' }),
    ok({ candidateId: '04-3#2', ruleId: '04-3', impact: 'high', eligibility: 'VERIFY' }),
    ok({ candidateId: '11-6#1', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'VERIFY' }),
    ok({ candidateId: '11-6#2', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'VERIFY' }),
    ok({ candidateId: '11-6#3', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'SKIP-VERIFY' }),
  ]
  const verdicts = new Map([
    ['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }],
    ['04-3#2', { disposition: 'rejected', rebuttalKind: 'location-wrong' }],
    ['11-6#1', { disposition: 'rejected', rebuttalKind: 'unreachable' }],
    ['11-6#2', { disposition: 'needs-context', reason: 'r' }],
  ])
  const vocab = { ...LOCATION_VOCAB, crossVerification: { ...LOCATION_VOCAB.crossVerification, 'scope-open': '범위 미확정' } }
  const { markdown, movedToOpenQuestions, activeDeletionRemovals } = render(candidates, verdicts,
    { high: 'active-deletion', low: 'active-deletion' }, vocab, LOCATION_SECTIONS, 'ran')
  const drawn = (markdown.match(/^#### /gm) ?? []).length
  assert.equal(drawn, 2, '위치 이견 하나와 대상 아님 하나가 그려진다')
  assert.equal(drawn + movedToOpenQuestions.length + activeDeletionRemovals.high.length + activeDeletionRemovals.lowCount, candidates.length)
})

// -------------------------------------------------------------- loadModuleSections
//
// 섹션 목록은 손으로 넘기지 않는다. catalog.json에 모듈 제목이 있고
// modules-planned.json에 건너뛴 모듈이 있으므로, 둘을 합치면 결정적으로 나온다.

test('catalog에서 워크플로우의 모듈 섹션을 만든다', () => {
  const { value } = loadModuleSections(RULES, 'full')
  assert.ok(value.length >= 19)
  // `source`는 결과 파일·`collected.sources`가 쓰는 규칙 문서 이름이다.
  assert.deepEqual(value[0], { kind: 'module', id: '01', title: 'FSD 아키텍처', source: '01-fsd' })
  assert.equal(value.some(section => section.id === '00'), false, '공통 규칙은 섹션이 아니다')
  assert.equal(value.some(section => section.id === '10'), false, 'synthesis 전용 모듈은 섹션이 아니다')
})

test('건너뛴 모듈은 섹션에서 뺀다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planned-'))
  const planned = join(dir, 'planned.json')
  writeFileSync(planned, JSON.stringify({
    candidates: 20, applied: 19, unknown: [],
    skipped: [{ module: '21-rsc', status: 'skipped', reasonCode: 'profile-mismatch' }],
  }), 'utf8')
  const { value } = loadModuleSections(RULES, 'full', planned)
  rmSync(dir, { recursive: true, force: true })
  assert.equal(value.some(section => section.id === '21'), false)
})

test('catalog을 읽지 못하면 사유를 낸다 — loadModuleSections', () => {
  assert.match(loadModuleSections(join(tmpdir(), 'no-such-dir'), 'full').error, /catalog/)
})

// -------------------------------------------------------------- loadSpecialistPasses
//
// 리뷰 판정 Ruling 1 — `passLabel`은 어디에도 없다. prepare-verification의
// 입력은 `{ results: [...] }`뿐이라 패스 정보를 안 나른다. 특수 패스는 대신
// 규칙 ID 접두로 가른다. 그 접두를 review-rules 문서 텍스트에서 손으로
// 베끼지 않고 catalog.json의 rulePrefixes에서 읽는다는 것을 이 테스트가 고정한다.

test('catalog에서 특수 패스 접두를 얻는다', () => {
  const { value } = loadSpecialistPasses(RULES)
  assert.deepEqual(value, [
    { kind: 'pass', id: 'props', title: 'Props', prefixes: ['P'], source: 'props' },
    { kind: 'pass', id: 'math', title: '수학', prefixes: ['A', 'C'], source: 'math' },
    { kind: 'pass', id: 'exception', title: '예외', prefixes: ['EX'], source: 'exception' },
    // 선택 패스. full에서 켰을 때만 돈다(#88 PR 1) — catalog의 optIn이 그렇게 말한다.
    { kind: 'pass', id: 'correctness', title: '정확성', prefixes: ['CR'], source: 'correctness', optIn: true },
  ])
})

test('catalog을 읽지 못하면 사유를 낸다 — loadSpecialistPasses', () => {
  assert.match(loadSpecialistPasses(join(tmpdir(), 'no-such-dir')).error, /catalog/)
})

// 리뷰 fix round 1, Important 4 — rulePrefixes가 없거나 빈 배열이면 조용히
// "접두 없음"으로 넘기지 않고 거부한다. catalog를 접두의 단일 소스로 만든
// 것(Ruling 1)은 그 소스가 조용히 사라질 수 있으면 단일 소스가 아니다.
test('specialist 항목에 rulePrefixes가 없으면 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-catalog-'))
  writeFileSync(join(dir, 'catalog.json'), JSON.stringify({
    modules: [
      { id: 'props', role: 'specialist' },
      { id: 'math', role: 'specialist', rulePrefixes: ['A', 'C'] },
      { id: 'exception', role: 'specialist', rulePrefixes: ['EX'] },
    ],
  }), 'utf8')
  const result = loadSpecialistPasses(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.ok(result.error, 'error가 없다')
  assert.match(result.error, /props/)
  assert.match(result.error, /rulePrefixes/)
})

test('specialist 항목의 rulePrefixes가 빈 배열이면 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-catalog-'))
  writeFileSync(join(dir, 'catalog.json'), JSON.stringify({
    modules: [
      { id: 'props', role: 'specialist', rulePrefixes: [] },
      { id: 'math', role: 'specialist', rulePrefixes: ['A', 'C'] },
      { id: 'exception', role: 'specialist', rulePrefixes: ['EX'] },
    ],
  }), 'utf8')
  const result = loadSpecialistPasses(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.match(result.error, /props/)
})

// -------------------------------------------------------------- render — golden
//
// 기대 Markdown 전문을 golden으로 고정한다. 표 형식이나 영어 등급, 축 줄
// 누락을 따로 검사할 필요가 없다 — 한 글자만 달라도 깨진다.
//
// SECTIONS는 CLI가 실제로 만드는 모양(loadModuleSections + loadSpecialistPasses를
// 이어붙인 것)을 흉내 낸다 — `kind: 'module'`은 모듈, `kind: 'pass'`는 특수
// 패스다(리뷰 fix round 1, Important 5). `passLabel` 필드는 애초에 없으므로
// EX-6 후보의 ruleId 접두(`EX`)만으로 "예외" 섹션에 묶인다.

const SECTIONS = [
  { kind: 'module', id: '04', title: '상태와 Effect' },
  { kind: 'module', id: '11', title: '스타일링' },
  { kind: 'pass', id: 'props', title: 'Props', prefixes: ['P'] },
  { kind: 'pass', id: 'math', title: '수학', prefixes: ['A', 'C'] },
  { kind: 'pass', id: 'exception', title: '예외', prefixes: ['EX'] },
]

test('두 섹션 전문을 낸다 — golden', () => {
  const candidates = [
    ok({ candidateId: '11-6#2', ruleId: '11-6', impact: 'low', category: undefined,
         content: { title: '두 번째', body: 'B2' },
         location: { kind: 'unverified', reason: '못 찾음' }, locationCheck: 'not-applicable' }),
    ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY',
         content: { title: '첫 번째', body: 'B1', evidence: 'E1', recommendation: 'R1' } }),
    ok({ candidateId: '11-6#1', ruleId: '11-6', impact: 'low', category: undefined,
         content: { title: '첫 스타일', body: 'B3' },
         location: { kind: 'deleted', path: 'src/x.ts', lineBefore: 4, quote: 'old()' } }),
    ok({ candidateId: 'EX-6#1', ruleId: 'EX-6', impact: 'low', category: undefined,
         content: { title: '예외 지적', body: 'B4' },
         location: { kind: 'unverified', reason: '사유' }, locationCheck: 'not-applicable' }),
  ]
  const verdicts = new Map([['04-3#1', { disposition: 'upheld' }]])
  const vocab = { categoryLabels: { 'data-loss': '데이터 손상·유실' },
    crossVerification: { upheld: '유지', 'not-eligible': '대상 아님' } }

  assert.equal(render(candidates, verdicts, { high: 'rollout-shadow', low: 'rollout-shadow' }, vocab, SECTIONS, 'ran').markdown, [
    '## 상세 지적',
    '',
    '**지적 집계** — 후보 4건 = 상세 표시 4건 + 범위 미확정 0건 + 승인된 삭제 0건.',
    '**높은 영향의 차단 후보** — 1건 — 교차검증 `유지` 1건. 유지 판정은 영향도를 재판정한 결과가 아니다.',
    '건수는 지적 수다. 관련 지적은 같은 위치의 다른 주장일 수 있으며, 독립된 결함 수나 중복 제거 결과를 뜻하지 않는다.',
    NO_FINDINGS_NOTE,
    '',
    '### 04 상태와 Effect',
    '',
    '#### 🔴 `04-3` 첫 번째',
    '영향: 높음 (데이터 손상·유실) · 확신: 높음 · 교차검증: `유지`',
    '`src/a.ts:1` — `const a = 1`',
    '본문: B1',
    '근거: E1',
    '개선 제안: R1',
    '',
    '### 11 스타일링',
    '',
    '#### 🟡 `11-6 (1/2)` 첫 스타일',
    '영향: 낮음 · 확신: 높음 · 교차검증: `대상 아님`',
    '`src/x.ts:4` — `old()`',
    '본문: B3',
    '',
    '#### 🟡 `11-6 (2/2)` 두 번째',
    '영향: 낮음 · 확신: 높음 · 교차검증: `대상 아님`',
    '위치 미확인 사유: 못 찾음',
    '본문: B2',
    '',
    '## 특수 패스',
    '',
    // 지적이 없는 특수 패스도 제 자리에 남는다(아래 `빈 특수 패스` 참고).
    '### Props',
    '',
    '지적 없음.',
    '',
    '### 수학',
    '',
    '지적 없음.',
    '',
    '### 예외',
    '',
    '#### 🟡 `EX-6` 예외 지적',
    '영향: 낮음 · 확신: 높음 · 교차검증: `대상 아님`',
    '위치 미확인 사유: 사유',
    '본문: B4',
    '',
  ].join('\n'))
})

test('적용 대상인데 지적이 없는 모듈은 지적 없음으로 남는다', () => {
  const { markdown: md } = render([], new Map(), { high: 'active-deletion', low: 'active-deletion' },
    { categoryLabels: {}, crossVerification: {} }, [{ kind: 'module', id: '03', title: 'React 규칙' }], 'ran')
  assert.match(md, /### 03 React 규칙\n\n지적 없음\.\n/)
})

// 리뷰 fix round 1, Important 2 — 원래 이 테스트는 `crossVerification: {}`인
// vocab을 썼다. 빈 토큰 테이블에서는 render가 crossVerified를 무시하고
// labelFor를 그냥 불러도 `labelFor`가 모든 경로에서 undefined를 내므로
// `doesNotMatch(md, /교차검증/)`가 통과했다 — 검증하려던 동작(labelFor를
// 부르지 않는 것)이 실패해도 테스트는 못 잡는 헛것이었다. `not-eligible`
// 토큰이 채워진 실제 VOCAB을 쓰면, render가 crossVerified===false에서도
// labelFor를 부르는 회귀가 생기면 "교차검증: `대상 아님`"이 찍혀 이 assert가
// 실제로 깨진다.
test('교차검증을 돌리지 않았으면 축을 아예 내지 않는다', () => {
  const { markdown: md } = render([ok({ eligibility: 'SKIP-VERIFY' })], new Map(), { high: 'active-deletion', low: 'active-deletion' },
    VOCAB, [{ kind: 'module', id: '04', title: '상태와 Effect' }], false)
  assert.doesNotMatch(md, /교차검증/)
  assert.match(md, /영향: 높음 \(데이터 손상·유실\) · 확신: 높음\n/)
})

// 리뷰 fix round 1, Important 1 — labelFor가 null을 내는 finding(반박된
// VERIFY 대상)이 순번 매기기 *전에* 걸러지는지를 직접 본다. `labelFor`
// 단위 테스트(위)는 null이라는 값 자체만 확인하지, render가 그 null을
// 정렬·순번보다 먼저 거르는지는 보지 않는다 — 순서를 바꿔도(순번을 먼저
// 매기고 나중에 거르면) 그 단위 테스트들은 전부 그대로 통과한다. 세 형제
// 중 가운데 하나가 반박되면, 살아남은 둘의 분모는 2여야 한다(반박된 것까지
// 센 3이 아니라).
test('반박된 형제는 순번 분모에서도 빠진다 — 필터링이 정렬·순번보다 먼저다', () => {
  const candidates = [
    ok({ candidateId: '11-6#1', ruleId: '11-6', eligibility: 'VERIFY', impact: 'low', category: undefined,
         content: { title: '살아남음1', body: 'B1' } }),
    ok({ candidateId: '11-6#2', ruleId: '11-6', eligibility: 'VERIFY', impact: 'low', category: undefined,
         content: { title: '반박됨', body: 'B2' } }),
    ok({ candidateId: '11-6#3', ruleId: '11-6', eligibility: 'VERIFY', impact: 'low', category: undefined,
         content: { title: '살아남음2', body: 'B3' } }),
  ]
  const verdicts = new Map([['11-6#2', { disposition: 'rejected', rebuttalKind: 'guard-exists' }]])
  const { markdown: md } = render(candidates, verdicts, { high: 'active-deletion', low: 'active-deletion' }, VOCAB,
    [{ kind: 'module', id: '11', title: '스타일링' }], 'ran')
  assert.doesNotMatch(md, /반박됨/, '반박된 finding 자체가 리포트에 남아있다')
  assert.doesNotMatch(md, /\/3\)/, '걸러지기 전 건수(3)가 분모에 남아있다')
  assert.match(md, /`11-6 \(1\/2\)` 살아남음1/)
  assert.match(md, /`11-6 \(2\/2\)` 살아남음2/)
})

// PR #85 리뷰 지적 1 — phase는 전역이 아니라 impact별 오케스트레이터 설정이다
// (workflow-contract.md, "candidate ID 표기" 절 바로 뒤 deletionPhase 블록).
// high가 아직 rollout-shadow인 동안 low만 active-deletion으로 옮기는 것이
// 정상 구성이고, 그 반대(모두 rollout-shadow)와도 구분돼야 한다. 하나의
// phase 문자열로는 이 독립 승인을 표현할 수 없다.
test('phase는 impact별로 독립이다 — high는 관찰 중으로 남고 low는 사라진다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', impact: 'high', eligibility: 'VERIFY',
         content: { title: '반박된 high', body: 'B1' } }),
    ok({ candidateId: '11-6#1', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'VERIFY',
         content: { title: '반박된 low', body: 'B2' } }),
  ]
  const verdicts = new Map([
    ['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }],
    ['11-6#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }],
  ])
  const vocab = { ...VOCAB, crossVerification: { ...VOCAB.crossVerification, 'rejected-shadow': '반박됨 — 관찰 중' } }
  const { markdown: md } = render(candidates, verdicts, { high: 'rollout-shadow', low: 'active-deletion' }, vocab,
    [{ kind: 'module', id: '04', title: '상태와 Effect' }, { kind: 'module', id: '11', title: '스타일링' }], 'ran')
  assert.match(md, /`04-3` 반박된 high/, 'high는 rollout-shadow이므로 남아있어야 한다')
  assert.match(md, /교차검증: `반박됨 — 관찰 중`/)
  assert.doesNotMatch(md, /반박된 low/, 'low는 active-deletion인데도 리포트에 남아있다')
})

// PR #85 리뷰 지적 2 — 계약(C-6B "오판 가시성")은 `active-deletion`에서
// 지워지는 rejected finding의 흔적을 audit이 아니라 리포트 본문
// (`미해결 / 후속 확인`)에 남기라고 명시한다: impact=high는 건별로
// 규칙 ID·anchor path·rebuttal.kind, impact=low는 건수만. 그런데 render는
// label===null을 만나면 movedToOpenQuestions처럼 돌려주는 채널 없이 그냥
// continue해 버렸다 — needs-context를 위해 만든 "조용히 사라지지 않는다"
// 장치가 active-deletion에는 없었다. 두 번째 채널(activeDeletionRemovals)로
// 이 삭제 사실을 돌려받는지 본다.
test('active-deletion에서 지워진 rejected finding은 두 번째 채널로 돌아온다', () => {
  const candidates = [
    ok({ candidateId: '04-3#1', ruleId: '04-3', impact: 'high', eligibility: 'VERIFY',
         location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'x' },
         content: { title: '사라지는 high', body: 'B1' } }),
    ok({ candidateId: '11-6#1', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'VERIFY',
         location: { kind: 'verified', path: 'src/b.ts', line: 2, quote: 'y' },
         content: { title: '사라지는 low 1', body: 'B2' } }),
    ok({ candidateId: '11-6#2', ruleId: '11-6', impact: 'low', category: undefined, eligibility: 'VERIFY',
         location: { kind: 'verified', path: 'src/c.ts', line: 3, quote: 'z' },
         content: { title: '사라지는 low 2', body: 'B3' } }),
  ]
  const verdicts = new Map([
    ['04-3#1', { disposition: 'rejected', rebuttalKind: 'guard-exists' }],
    ['11-6#1', { disposition: 'rejected', rebuttalKind: 'unreachable' }],
    ['11-6#2', { disposition: 'rejected', rebuttalKind: 'unreachable' }],
  ])
  const { markdown, activeDeletionRemovals } = render(candidates, verdicts,
    { high: 'active-deletion', low: 'active-deletion' }, VOCAB,
    [{ kind: 'module', id: '04', title: '상태와 Effect' }, { kind: 'module', id: '11', title: '스타일링' }], 'ran')
  assert.doesNotMatch(markdown, /사라지는/, '지워진 finding이 상세 지적에 그대로 남아있다')
  assert.deepEqual(activeDeletionRemovals.high, [{ ruleId: '04-3', path: 'src/a.ts', rebuttalKind: 'guard-exists' }])
  assert.equal(activeDeletionRemovals.lowCount, 2, 'low는 건수만 남긴다 — 건별 항목이 아니다')
})

// 리뷰 fix round 1, Important 3 — Ruling 2가 고정한 순서(Props → 수학 →
// 예외)를 loadSpecialistPasses 자체의 deepEqual만으로는 render가 지키는지
// 확인할 수 없다(golden 테스트는 예외 하나만 후보가 있어 Props·수학이
// 통째로 스킵된다). 세 패스에 각각 후보를 하나씩 둬서 실제로 그 순서로
// 나오는지를 직접 본다.
test('특수 패스는 Props → 수학 → 예외 순서로 나온다', () => {
  const candidates = [
    ok({ candidateId: 'EX-1#1', ruleId: 'EX-1', impact: 'low', category: undefined,
         content: { title: '예외 후보', body: 'B' } }),
    ok({ candidateId: 'A-1#1', ruleId: 'A-1', impact: 'low', category: undefined,
         content: { title: '수학 후보', body: 'B' } }),
    ok({ candidateId: 'P-1#1', ruleId: 'P-1', impact: 'low', category: undefined,
         content: { title: 'Props 후보', body: 'B' } }),
  ]
  const { markdown: md } = render(candidates, new Map(), { high: 'active-deletion', low: 'active-deletion' }, VOCAB, SECTIONS, false)
  const order = [...md.matchAll(/^### (Props|수학|예외)$/gm)].map(match => match[1])
  assert.deepEqual(order, ['Props', '수학', '예외'])
})

// 리뷰 fix round 1, Important 5 — sections 항목의 kind가 'module'도 'pass'도
// 아니면 두 분기 모두에서 조용히 빠지지 않고 던진다. 조용히 버리면 그
// 섹션의 지적이 리포트에서 통째로 사라지는데, 원인이 CLI 배선이라 다시
// 돌려도 똑같이 사라진다.
test('sections 항목의 kind가 module·pass가 아니면 조용히 사라지지 않고 던진다', () => {
  assert.throws(
    () => render([], new Map(), { high: 'active-deletion', low: 'active-deletion' }, VOCAB, [{ kind: 'mystery', id: 'zz', title: '?' }], false),
    /kind/,
  )
})

// -------------------------------------------------------------- 판정 파일 모양

// 2026-09-30 실행(2.14.0) — 오케스트레이터가 판정 파일을 `{ tasks: [ …payload… ] }`로
// 만들었다. `tally-verdicts.mjs`는 그 모양을 받아 유지 19건으로 셌는데, 렌더러는
// 최상위 `verdicts`만 봐서 **같은 파일을 판정 0건으로 읽었다.** 그대로 그렸으면
// 검증 대상 23건이 전부 `검증 실패`로 찍혔고, 집계와 리포트가 말없이 어긋났다.
// 오케스트레이터가 렌더러 소스를 읽고 파일 모양을 바꿔서 겨우 피했다.
const runWithVerdicts = verdictsPayload => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  const verdictsPath = join(dir, 'verdicts.json')
  writeFileSync(input, JSON.stringify({
    candidates: [ok({ candidateId: '04-3#1', ruleId: '04-3', eligibility: 'VERIFY', route: 'bundle' })],
  }), 'utf8')
  writeFileSync(verdictsPath, JSON.stringify(verdictsPayload), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verdicts', verdictsPath, '--verification-state', 'ran',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  return out
}

const UPHELD = { candidateId: '04-3#1', disposition: 'upheld', evidence: 'e',
  location: { kind: 'verified', path: 'src/a.ts', line: 1, quote: 'const a = 1' } }

test('CLI가 tally-verdicts가 받는 { tasks: [...] } 판정 파일을 같은 판정으로 읽는다', () => {
  const out = runWithVerdicts({ tasks: [{ schemaVersion: 1, verdicts: [UPHELD] }] })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /교차검증: `유지`/)
  assert.doesNotMatch(out.stdout, /검증 실패/)
})

test('CLI가 payload 배열로 된 판정 파일도 같은 판정으로 읽는다', () => {
  const out = runWithVerdicts([{ schemaVersion: 1, verdicts: [UPHELD] }])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /교차검증: `유지`/)
})

test('CLI가 판정 목록을 찾지 못한 판정 파일을 0건으로 흘리지 않고 거부한다', () => {
  const out = runWithVerdicts({ results: [UPHELD] })
  assert.equal(out.status, 2)
  assert.equal(out.stdout, '')
  assert.match(out.stderr, /verdicts\.json/)
})

// -------------------------------------------------------------- 수식 구분자
//
// 2026-09-30 리포트에서 `[0, 0, 1]`이 세로로 쪼개진 "0 , 0 , 1 0,0,1"로, `-8`이
// 수식 기호 `−8`로 보였다. escapeProse가 링크를 막으려고 `[`·`(`를 `\[`·`\(`로
// 바꿨는데, KaTeX를 쓰는 Markdown 뷰어에서 `\[ … \]`는 수식 블록이고 `\( … \)`는
// 인라인 수식이다. 링크를 막으려던 이스케이프가 수식을 열었다. `$ … $`도 같은
// 이유로 수식이 된다 — producer 산문에는 `${name}` 같은 템플릿 리터럴이 흔하다.
const MATH_OPENERS = /\\[[\]()]|(^|[^\\])\$/

test('산문 이스케이프가 수식 구분자를 만들지 않는다', () => {
  // code span 안은 KaTeX 뷰어도 수식으로 읽지 않는다 — 그 밖만 본다
  const outsideCode = text => text.replace(/`[^`]+`/g, '')
  for (const text of ['Z-up 축 [0, 0, 1]과 방향 [5, -8, 5]', 'names.map(name => x)', '`processed/${name}`', '$$x$$', '값 $a와 `b` 그리고 $c']) {
    assert.doesNotMatch(outsideCode(escapeProse(text)), MATH_OPENERS, text)
  }
})

// 2026-12-21 두 리포트: 리뷰어가 backtick으로 감싼 코드 이름이 본문에서 `\``로 보였다. 짝이 맞는 쌍은 code span으로 살린다.
test('짝이 맞는 backtick은 code span으로 살리고, 짝이 없는 것은 글자로 막는다', () => {
  assert.equal(escapeProse('`useMotionItemOrder`가 `modifiedAt`을 쓴다'), '`useMotionItemOrder`가 `modifiedAt`을 쓴다')
  assert.equal(escapeProse('`processed/${name}`'), '`processed/${name}`')
  assert.equal(escapeProse('`a` 다음 `b'), '`a` 다음 \\`b')
  // 2026-12-24 리포트의 02-3은 유니온 타입의 backtick과 `|` 앞에 역슬래시가 보였다 — 표 밖에서는 막을 것이 없다
  assert.equal(escapeProse('`a | b`'), '`a | b`')
  assert.equal(escapeProse('`**굵게**` 밖은 **굵게**'), '`**굵게**` 밖은 \\*\\*굵게\\*\\*')
})

test('표 칸에서는 code span 안의 `|`도 막는다 — 막지 않으면 칸이 갈린다', () => {
  assert.equal(escapeCell('`a | b` 밖의 | 도'), '`a \\| b` 밖의 \\| 도')
  assert.equal(escapeCell('`a` 다음'), escapeProse('`a` 다음'))
})

test('대괄호는 문자 참조로 바꿔 링크를 막고 값은 그대로 보이게 한다', () => {
  assert.equal(escapeProse('[0, 0, 1]'), '&#91;0, 0, 1&#93;')
  assert.equal(escapeProse('[링크](http://x)'), '&#91;링크&#93;(http://x)')
})

test('달러 기호는 역슬래시로 이스케이프한다', () => {
  assert.equal(escapeProse('a $b$ c'), 'a \\$b\\$ c')
})

// -------------------------------------------------------------- 빈 특수 패스
//
// 2026-09-30 `feat/scene-graph-undo-redo` 리포트의 `특수 패스`에는 `예외`만 있었다.
// Props는 돌아서 지적이 0건이었고, 수학은 적용 범위가 없어 SKIPPED였다 — 둘 다
// 리포트 어디에도 없었다. 번호 모듈은 0건이어도 "지적 없음."이 찍히는데 특수 패스는
// 지적이 없으면 헤딩째 빠졌고, 계약(C-7)이 이 절을 "렌더러 출력 그대로"로 정해 두어
// 오케스트레이터가 채울 수도 없었다. 읽는 쪽은 "돌았는데 0건"과 "안 돌았다"를 가를
// 수 없다. 리포트를 감사한 에이전트 넷도 이것을 못 잡았다.

const PHASES_BOTH = { high: 'active-deletion', low: 'active-deletion' }

test('특수 패스는 지적이 없어도 이름과 "지적 없음."을 낸다', () => {
  const { markdown } = render([], new Map(), PHASES_BOTH, VOCAB, SECTIONS, false)
  assert.match(markdown, /## 특수 패스\n\n### Props\n\n지적 없음\.\n\n### 수학\n\n지적 없음\.\n\n### 예외\n\n지적 없음\./)
})

test('SKIPPED 특수 패스는 사유와 비차단을 낸다', () => {
  const sections = SECTIONS.map(section => (section.id === 'math' ? { ...section, skipped: { reason: '행렬 연산 없음' } } : section))
  const { markdown } = render([], new Map(), PHASES_BOTH, VOCAB, sections, false)
  assert.match(markdown, /### 수학\n\n`SKIPPED` — 행렬 연산 없음 · 비차단\n/)
})

test('SKIPPED 특수 패스의 사유는 본문에는 그대로, 요약 표에 넘기는 값에는 code span 안의 `|`를 막아 낸다', () => {
  const sections = SECTIONS.map(section => (section.id === 'math' ? { ...section, skipped: { reason: '`a | b`만 바뀌었다' } } : section))
  const { markdown, passStates } = render([], new Map(), PHASES_BOTH, VOCAB, sections, false)
  assert.match(markdown, /`SKIPPED` — `a \| b`만 바뀌었다 · 비차단/)
  assert.equal(passStates.find(pass => pass.id === 'math').reason, '`a \\| b`만 바뀌었다')
})

test('CLI가 --planned의 SKIPPED 특수 패스를 그 패스 자리에 표시한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const planned = join(dir, 'planned.json')
  writeFileSync(planned, JSON.stringify({ skipped: [{ module: 'math', reasonCode: 'no-matrix-ops', reason: '행렬 연산 없음' }], unknown: [] }), 'utf8')
  const out = runWith([ok()], ['--planned', planned])
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /### Props\n\n지적 없음\./)
  assert.match(out.stdout, /### 수학\n\n`SKIPPED` — 행렬 연산 없음 · 비차단/)
})

test('--planned 파일에 BOM이 붙어 있어도 읽는다 — PowerShell 5.1의 Set-Content -Encoding UTF8', t => {
  // 2026-10-13 실행은 이 파일을 BOM과 함께 써서 렌더러가 "Unexpected token"으로 멈췄고, BOM을 지운 뒤 다시 돌렸다.
  const dir = mkdtempSync(join(tmpdir(), 'render-bom-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const planned = join(dir, 'planned.json')
  writeFileSync(planned, `﻿${JSON.stringify({ skipped: [{ module: 'math', reasonCode: 'trigger-absent', evidence: '행렬 연산 없음' }], unknown: [] })}`, 'utf8')
  const out = runWith([ok()], ['--planned', planned])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /### 수학\n\n`SKIPPED` — 행렬 연산 없음 · 비차단/)
})

test('--dir·--run이면 실행 계획을 기록의 마지막 modules.planned에서 읽고, --planned와 함께 받지 않는다', t => {
  // 같은 내용을 파일로 한 벌 더 두면 갈린다 — 2026-10-13의 한 실행은 그 파일의 사유 코드가 기록과 달랐다.
  const dir = mkdtempSync(join(tmpdir(), 'render-plan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-feat-x-2026-10-14'
  const log = (phase, data) => {
    const out = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', dir, '--run', run, '--phase', phase, '--data', JSON.stringify(data)], { encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
  }
  log('run.start', { host: 'test', rules: 'r', version: 'x', branch: 'feat/x', changedFiles: 1, workflow: 'full', runId: 'r-1' })
  log('modules.planned', { candidates: 20, applied: 19, skipped: [{ module: 'math', status: 'skipped', reasonCode: 'trigger-absent', evidence: '먼저 적은 사유' }], unknown: [] })
  // 다시 적은 계획이 정본이다(append 전용 기록의 정정)
  log('modules.planned', { candidates: 20, applied: 19, skipped: [{ module: 'math', status: 'skipped', reasonCode: 'trigger-absent', evidence: '행렬 연산 없음' }], unknown: [] })
  const fromRecord = runWith([ok()], ['--dir', dir, '--run', run])
  assert.equal(fromRecord.status, 0, fromRecord.stderr)
  assert.match(fromRecord.stdout, /### 수학\n\n`SKIPPED` — 행렬 연산 없음 · 비차단/)

  const planned = join(dir, 'planned.json')
  writeFileSync(planned, JSON.stringify({ skipped: [], unknown: [] }), 'utf8')
  const both = runWith([ok()], ['--dir', dir, '--run', run, '--planned', planned])
  assert.equal(both.status, 2)
  assert.match(both.stderr, /--planned를 함께 주지 않는다/)
  assert.equal(both.stdout, '')

  const half = runWith([ok()], ['--dir', dir])
  assert.equal(half.status, 2)
  assert.match(half.stderr, /--dir와 --run은 함께 준다/)
})

// 수집 기록과 대조한다. `prepare-verification.mjs --collect`는 결과 파일을 모은 모듈을
// `collected.sources`로 남긴다. 그 목록이 있는데 거기 없는 모듈·패스를 "지적 없음."으로
// 찍으면, 실행이 실패했거나 결과가 빠진 모듈이 0건인 것처럼 보인다.
test('수집 목록이 있으면 결과가 수집되지 않은 모듈과 패스를 지적 없음과 구분한다', () => {
  const sections = [
    { kind: 'module', id: '04', title: '상태와 Effect', source: '04-state' },
    { kind: 'module', id: '11', title: '스타일링', source: '11-styling' },
    ...SECTIONS.filter(section => section.kind === 'pass'),
  ]
  const { markdown } = render([], new Map(), PHASES_BOTH, VOCAB, sections, false, { collected: new Set(['04-state', 'exception']) })
  assert.match(markdown, /### 04 상태와 Effect\n\n지적 없음\.\n/)
  assert.match(markdown, /### 11 스타일링\n\n결과 없음 — /)
  assert.match(markdown, /### Props\n\n결과 없음 — /)
  assert.match(markdown, /### 예외\n\n지적 없음\.\n/)
})

test('CLI가 routed의 collected로 수집되지 않은 모듈을 표시한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()], collected: { sources: ['04-state'] } }), 'utf8')
  const out = spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', 'full', '--verification-state', 'disabled',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /### 01 FSD 아키텍처\n\n결과 없음 — /)
  assert.match(out.stdout, /#### 🔴 `04-3` 제목/)
})

// ------------------------------------------------- 정확성 패스 (#88 PR 1)
//
// 선택 패스는 켰을 때만 돈다. 켜지 않은 실행에서 "지적 없음."을 찍으면 돌았는데 0건인 것처럼
// 보이고, 섹션을 빼면 그런 패스가 있는지조차 보이지 않는다. 켰는지는 prepare-verification이
// run.start에서 읽어 `collected.optIn`으로 넘긴다.

const CORRECTNESS = { kind: 'pass', id: 'correctness', title: '정확성', prefixes: ['CR'], source: 'correctness', optIn: true }
const WITH_CORRECTNESS = [...SECTIONS, CORRECTNESS]
const crFinding = extra => ok({ candidateId: 'CR-1#1', ruleId: 'CR-1', source: 'correctness', impact: 'high', confidence: 'low',
  content: { title: '취소 뒤 늦은 응답이 상태를 덮는다', body: '본문', evidence: '근거', reason: '취소 경로 일부만 읽었다' }, ...extra })

test('켜지 않은 정확성 패스는 SKIPPED와 이유를 낸다 — 지적 없음으로 찍지 않는다', () => {
  const { markdown } = render([], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false,
    { collected: new Set(['props', 'math', 'exception']), optIn: { correctness: 'off' } })
  assert.match(markdown, /### 정확성\n\n`SKIPPED` — 선택 패스, 이 실행에서 켜지 않았다\(`--correctness on` 없음\) · 비차단\n/)
})

test('켜지 않았는데 결과가 있었던 정확성 패스는 모으지 않았다는 사실도 낸다', () => {
  const { markdown } = render([], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false,
    { collected: new Set(), optIn: { correctness: 'off' }, excludedNotRequested: new Set(['correctness']) })
  assert.match(markdown, /### 정확성\n\n`SKIPPED` — 선택 패스, .* 기록이나 결과 파일이 있었지만 이 실행의 결과로 모으지 않았다\./)
})

test('켠 정확성 패스는 다른 특수 패스와 같다 — 지적, 지적 없음, 결과 없음', () => {
  const on = { optIn: { correctness: 'on' } }
  const empty = render([], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false, { ...on, collected: new Set(['correctness']) }).markdown
  assert.match(empty, /### 정확성\n\n지적 없음\.\n/)
  const failed = render([], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false, { ...on, collected: new Set([]) }).markdown
  assert.match(failed, /### 정확성\n\n결과 없음 — /)
  const found = render([crFinding()], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false, { ...on, collected: new Set(['correctness']) }).markdown
  // 출처·영향·확신이 그대로 남는다
  assert.match(found, /### 정확성\n\n#### 🟡 `CR-1` 취소 뒤 늦은 응답이 상태를 덮는다\n영향: 높음 \(데이터 손상·유실\) · 확신: 낮음\n출처 패스: correctness\n/)
})

test('켰는지 모르는 입력(--input 경로)은 CR 지적이 있을 때만 정확성 섹션을 낸다', () => {
  assert.doesNotMatch(render([], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false).markdown, /정확성/)
  assert.match(render([crFinding()], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false).markdown, /### 정확성\n\n#### /)
})

test('같은 자리의 다른 namespace 지적은 관련 지적 줄로 잇는다 — 상세 지적에 없는 것은 그렇다고 적는다', () => {
  const rule = ok({ candidateId: '04-3#1', ruleId: '04-3', relatedCandidateIds: ['CR-1#1'] })
  const cr = crFinding({ relatedCandidateIds: ['04-3#1', '11-6#1'] })
  const { markdown } = render([rule, cr], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false, { optIn: { correctness: 'on' } })
  assert.match(markdown, /#### 🔴 `04-3` 제목\n[^\n]*\n관련 지적: `CR-1` \(영향 높음\)\n/)
  assert.match(markdown, /출처 패스: correctness\n관련 지적: `04-3` \(영향 높음\), `11-6#1` \(상세 지적에 없음\)\n/)
})

// 2026-11-10 full 실행은 같은 원인(모델 변경 뒤 후보 캐시 미갱신)을 모듈 다섯이 냈는데 영향이 높음 둘·낮음 셋으로
// 갈렸다. 관련 지적 줄은 이름만 적어, 같은 자리의 지적이 영향 판정에서 갈렸다는 것이 리포트에 보이지 않았다.
// 판정 정책(반박돼도 높은 영향은 차단 후보)은 그대로 두고, 갈린 것을 읽는 사람에게 보인다.
test('관련 지적 줄은 각 지적의 영향을 적고, 이 지적과 갈렸으면 그렇다고 적는다', () => {
  const high = ok({ candidateId: '04-9#1', ruleId: '04-9', relatedCandidateIds: ['16-3#1', '18-6#1'] })
  const low = ok({ candidateId: '16-3#1', ruleId: '16-3', impact: 'low', category: undefined, relatedCandidateIds: ['04-9#1', '18-6#1'] })
  const other = ok({ candidateId: '18-6#1', ruleId: '18-6', relatedCandidateIds: ['04-9#1', '16-3#1'] })
  const { markdown } = render([high, low, other], new Map(), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, false)
  assert.match(markdown, /관련 지적: `16-3` \(영향 낮음\), `18-6` \(영향 높음\) — 같은 자리 지적과 영향 판정이 갈렸다\(이 지적: 높음\)\. 같은 결함인지는 읽고 판단한다\n/)
  assert.match(markdown, /관련 지적: `04-9` \(영향 높음\), `18-6` \(영향 높음\) — 같은 자리 지적과 영향 판정이 갈렸다\(이 지적: 낮음\)\. 같은 결함인지는 읽고 판단한다\n/)
})

test('상세 지적에 없는 관련 지적도 후보 목록에 있으면 영향을 함께 적는다', () => {
  const rule = ok({ candidateId: '04-3#1', ruleId: '04-3', relatedCandidateIds: ['CR-1#1'] })
  const hidden = crFinding({ impact: 'low', category: undefined, confidence: 'high', content: { title: '숨은 지적', body: '본문' }, relatedCandidateIds: ['04-3#1'] })
  // CR-1#1은 범위 미확정(needs-context)으로 상세 지적에서 빠진다
  const verified = { ...hidden, eligibility: 'VERIFY', route: 'isolated' }
  const { markdown } = render([rule, verified], new Map([['CR-1#1', { candidateId: 'CR-1#1', disposition: 'needs-context', reason: '경로를 끝까지 못 봤다' }]]), PHASES_BOTH, VOCAB, WITH_CORRECTNESS, 'ran', { optIn: { correctness: 'on' } })
  assert.match(markdown, /관련 지적: `CR-1#1` \(상세 지적에 없음 · 영향 낮음\) — 같은 자리 지적과 영향 판정이 갈렸다\(이 지적: 높음\)/)
})

// ------------------------------------------------- 재현 근거 (#88 PR 2)
//
// 근거 줄은 지적이 **어떻게 확인됐는지**를 말한다. 지적의 존부·등급·교차검증은 바꾸지 않는다 —
// 재현하지 못했다는 이유만으로 성립한 결함을 지우지 않는다. 실행하지 않은 것을 실행했다고,
// 다른 대상에서 돈 것을 이 지적의 재현이라고 그리지 않는다.

const assessedHead = extra => ({
  id: 'exec-1', side: 'head', outcome: 'reproduced', exit: 1, artifact: 'run.evidence/exec-1.log', usable: true, ...extra,
})
const evidenceFor = (candidateId, assessment) => new Map([[candidateId, { candidateId, ...assessment }]])
const renderWithEvidence = (assessment, candidate = ok({ candidateId: '04-3#1', ruleId: '04-3' })) =>
  render([candidate], new Map(), PHASES_BOTH, VOCAB, SECTIONS, false, { evidence: evidenceFor(candidate.candidateId, assessment) }).markdown

test('코드 경로 분석은 실행하지 않았다고 쓰고 조건·절차·기대·관찰을 한 줄에 낸다', () => {
  const markdown = renderWithEvidence({ method: 'static-trace', condition: '취소 뒤 응답', procedure: 'load → setState 추적', expected: '상태 유지', observed: '덮어씀' })
  assert.match(markdown, /본문: 본문\n재현 근거: 코드 경로 분석 — 실행하지 않았다\n조건: 취소 뒤 응답 · 절차: load → setState 추적 · 기대: 상태 유지 · 관찰: 덮어씀\n/)
})

test('실행으로 재현한 지적은 결과·종료 코드·실행 ID·로그와 base 비교를 낸다', () => {
  const markdown = renderWithEvidence({
    method: 'executed', condition: 'c', expected: 'e',
    head: assessedHead(), base: assessedHead({ id: 'exec-2', side: 'base', outcome: 'not-reproduced', exit: 0, artifact: 'run.evidence/exec-2.log' }),
    comparison: 'new-regression',
  })
  assert.match(markdown, /재현 근거: 실행 — 재현됨 · 종료 코드 1 · `exec-1` · 변경 전에는 재현 안 됨 → 신규 회귀\n/)
  assert.match(markdown, /실행 로그: `\.timing\/run\.evidence\/exec-1\.log` · base `\.timing\/run\.evidence\/exec-2\.log`/)
})

test('base를 재지 않았으면 미측정이라고 쓴다 — 신규 회귀로 읽지 않는다', () => {
  const markdown = renderWithEvidence({ method: 'executed', condition: 'c', expected: 'e', head: assessedHead(), base: null, comparison: 'base-unmeasured' })
  assert.match(markdown, /`exec-1` · base 미측정 — 기존 결함인지 신규 회귀인지 가르지 않았다/)
})

test('재현 안 됨·환경 실패·판단 불가는 서로 다르게 쓰고, 어느 것도 반증이라고 하지 않는다', () => {
  const notReproduced = renderWithEvidence({ method: 'executed', condition: 'c', expected: 'e', head: assessedHead({ outcome: 'not-reproduced', exit: 0 }), comparison: null })
  assert.match(notReproduced, /재현 근거: 실행 — 재현 안 됨 · 종료 코드 0 · `exec-1` — 반증이 아니다\. 지적의 존부는 교차검증이 정한다/)
  const envFailure = renderWithEvidence({ method: 'executed', condition: 'c', expected: 'e', head: assessedHead({ outcome: 'env-failure', exit: null }), comparison: null })
  assert.match(envFailure, /재현 근거: 실행 — 환경 실패 · 종료 코드 없음 · `exec-1` — 결함 여부와 무관하다/)
  const inconclusive = renderWithEvidence({ method: 'executed', condition: 'c', expected: 'e', head: assessedHead({ outcome: 'inconclusive', exit: 2 }), comparison: null })
  assert.match(inconclusive, /재현 근거: 실행 — 판단 불가 · 종료 코드 2 · `exec-1`/)
  // 등급과 두 축은 그대로다
  for (const markdown of [notReproduced, envFailure, inconclusive]) assert.match(markdown, /#### 🔴 `04-3` 제목\n영향: 높음/)
})

test('다른 대상에서 돈 실행은 이 지적의 재현으로 그리지 않는다', () => {
  const markdown = renderWithEvidence({ method: 'executed', condition: 'c', expected: 'e', head: assessedHead({ usable: false, reason: 'other-target' }), comparison: null })
  assert.match(markdown, /재현 근거: 실행 기록을 근거로 쓰지 않는다 — 이 실행의 대상과 다른 코드에서 돌았다/)
  assert.doesNotMatch(markdown, /재현됨/)
})

test('미실행은 사유를, 계약에 맞지 않는 기록은 그 사실을 쓴다', () => {
  assert.match(renderWithEvidence({ method: 'not-run', reason: '재현할 테스트 환경이 없다' }), /재현 근거: 확인하지 않음 — 재현할 테스트 환경이 없다\n/)
  assert.match(renderWithEvidence({ method: 'executed', problems: ['04-3#1: executed에는 executions가 필요하다'] }),
    // 기록의 글도 escape를 거친다(`#` → `\#`)
    /재현 근거: 기록이 계약에 맞지 않아 쓰지 않는다 — 04-3\\#1: executed에는 executions가 필요하다/)
})

test('근거가 없는 지적은 예전 그대로다', () => {
  const plain = render([ok()], new Map(), PHASES_BOTH, VOCAB, SECTIONS, false).markdown
  const empty = render([ok()], new Map(), PHASES_BOTH, VOCAB, SECTIONS, false, { evidence: new Map() }).markdown
  assert.equal(empty, plain)
  assert.doesNotMatch(plain, /재현 근거/)
})

/** `dir` 아래에 실행 ID가 `runId`인 기록(run.start 한 줄)을 남기고 그 실행 이름을 돌려준다. */
const startedRun = (dir, runId) => {
  const run = `code-review-full-${runId}`
  if (existsSync(join(dir, '.timing', `${run}.jsonl`))) return run
  const started = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', dir, '--run', run, '--phase', 'run.start', '--data',
    JSON.stringify({ host: 'test', rules: 'r', version: 'x', branch: 'feat/x', changedFiles: 1, workflow: 'full', runId })], { encoding: 'utf8' })
  assert.equal(started.status, 0, started.stderr)
  return run
}

test('CLI는 --collect 출력이 아니거나 다른 실행의 근거 파일이면 거부한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-evidence-'))
  const evidence = join(dir, 'run.evidence.json')
  writeFileSync(evidence, JSON.stringify({ schemaVersion: 1, kind: 'review-evidence', run: { runId: 'r-1', head: 'a'.repeat(40), worktree: 'clean', mergeBase: 'b'.repeat(40) }, entries: [] }), 'utf8')
  const withRouted = collected => {
    const input = join(dir, 'targets.json')
    writeFileSync(input, JSON.stringify({ candidates: [ok()], ...(collected ? { collected } : {}) }), 'utf8')
    // 실행 ID가 있는 routed 출력은 그 실행의 기록과 함께 그린다
    const record = collected?.runId ? ['--dir', dir, '--run', startedRun(dir, collected.runId)] : []
    return spawnSync(process.execPath, [
      SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
      '--workflow', 'full', '--verification-state', 'disabled', '--evidence', evidence, ...record,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const legacy = withRouted(null)
  const foreign = withRouted({ sources: [], runId: 'r-2' })
  const same = withRouted({ sources: [], runId: 'r-1' })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(legacy.status, 2)
  assert.match(legacy.stderr, /runId/)
  assert.equal(foreign.status, 2)
  assert.match(foreign.stderr, /다른 실행/)
  assert.equal(same.status, 0, same.stderr)
})

// ── 이전 리뷰와의 관계(C-13) ───────────────────────────────────────────

test('이전 리뷰 줄은 비교한 실행에만 나오고, 신규에는 그 자리가 이번에 바뀌었는지를 적는다', () => {
  assert.equal(lineageLine(undefined), null)
  assert.equal(lineageLine({ status: 'linked', previousRef: 'run-a/04-3#1' }), '이전 리뷰: 이어짐 — 이전 지적 `run-a/04-3#1`이 아직 남아 있다')
  assert.equal(lineageLine({ status: 'new', fileChanged: true }), '이전 리뷰: 신규')
  assert.equal(lineageLine({ status: 'new', fileChanged: false, ruleChanged: true }),
    '이전 리뷰: 신규 — 이번 변경이 이 파일을 바꾸지 않았다 — 이전 리뷰가 놓쳤거나 판단이 달라진 것이다 · 이 지적의 규칙 문서가 바뀌었다')
  assert.match(lineageLine({ status: 'recheck', reason: 'ambiguous' }), /^이전 리뷰: 재확인 필요 — 같은 규칙·같은 자리에/)
})

test('--out은 같은 Markdown을 파일에 UTF-8로 쓰고, 표준 출력에는 쓴 자리만 낸다', t => {
  // 2026-10-13 실행은 이 출력을 PowerShell 변수로 받아 리포트에 끼웠고, 한글이 깨진 리포트를 저장했다.
  const dir = mkdtempSync(join(tmpdir(), 'render-out-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const plain = runWith([ok()])
  assert.equal(plain.status, 0, plain.stderr)
  const path = join(dir, 'findings.md')
  const out = runWith([ok()], ['--out', path])
  assert.equal(out.status, 0, out.stderr)
  assert.equal(readFileSync(path, 'utf8'), plain.stdout)
  const written = JSON.parse(out.stdout)
  assert.deepEqual([written.out, written.lines], [path, plain.stdout.split('\n').length - (plain.stdout.endsWith('\n') ? 1 : 0)])
  const missing = runWith([ok()], ['--out'])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /--out에는 상세 지적을 쓸 파일 경로를 준다/)
})

test('--collect 출력을 그리면 맨 끝에 실행 ID를 적은 출처 줄을 둔다 — 조립이 그것으로 같은 실행인지 본다', t => {
  // 출처 줄이 없으면 다른 실행의 상세 지적이 assemble-report.mjs를 그대로 지나간다(PR #105 리뷰).
  const dir = mkdtempSync(join(tmpdir(), 'render-source-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const renderOf = collected => {
    const input = join(dir, 'code-review-full-feat-x-2026-10-13.routed.json')
    writeFileSync(input, JSON.stringify({ candidates: [ok()], ...(collected ? { collected } : {}) }), 'utf8')
    const record = collected?.runId ? ['--dir', dir, '--run', startedRun(dir, collected.runId)] : []
    return spawnSync(process.execPath, [
      SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
      '--workflow', 'full', '--verification-state', 'disabled', ...record,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const collected = renderOf({ sources: ['04-state'], runId: 'run-20261013-feat-x' })
  assert.equal(collected.status, 0, collected.stderr)
  assert.match(collected.stdout, /\n\n출처: `render-findings\.mjs` · `code-review-full-feat-x-2026-10-13\.routed\.json` · 실행 ID `run-20261013-feat-x`\n$/)
  // 실행 ID가 없는 입력에는 적을 것이 없다
  const withoutId = renderOf({ sources: ['04-state'] })
  const legacy = renderOf(null)
  for (const out of [withoutId, legacy]) {
    assert.equal(out.status, 0, out.stderr)
    assert.doesNotMatch(out.stdout, /출처: `render-findings\.mjs`/)
  }
  // 출처 줄은 그린 섹션 뒤에 덧붙을 뿐 섹션은 그대로다
  assert.ok(collected.stdout.startsWith(withoutId.stdout.replace(/\n+$/, '')))
})

// 2026-10-15 한 실행이 `--workflow code-review-full`로 그렸다. catalog의 이름은 `full`이라 섹션이 될 모듈이 하나도
// 없었고, 렌더러는 지적만 규칙 번호로 묶어 `### 06`처럼 이름 없이 그렸다 — 지적 없는 모듈은 섹션째 사라졌다.
test('catalog에 없는 워크플로우 이름은 섹션을 만들지 않고 거부한다 — 유효한 이름을 보인다', () => {
  const wrong = loadModuleSections(RULES, 'code-review-full', null)
  assert.match(wrong.error, /code-review-full.*catalog에 없다/)
  assert.match(wrong.error, /full/)
  assert.ok(loadModuleSections(RULES, 'full', null).value.length > 0)
})

// 2026-11-11 한 full 실행이 렌더러를 `--dir`·`--run` 없이 불렀다. 실행 계획이 없으니 건너뛴 모듈 14개까지 섹션이 됐고,
// 수집 목록에 없다는 이유로 "결과 없음 — 실행이 실패했거나…"로 그려졌다. 건너뛴 것이 끊긴 것처럼 보였다.
test('실행 ID가 있는 routed 출력은 그 실행의 기록(--dir·--run) 없이 그리지 않는다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'render-plan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-feat-x-2026-11-11'
  const started = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', dir, '--run', run, '--phase', 'run.start', '--data',
    JSON.stringify({ host: 'test', rules: 'r', version: 'x', branch: 'feat/x', changedFiles: 1, workflow: 'full', runId: 'r-1' })], { encoding: 'utf8' })
  assert.equal(started.status, 0, started.stderr)
  const renderOf = (collected, extra = []) => {
    const input = join(dir, 'targets.json')
    writeFileSync(input, JSON.stringify({ candidates: [ok()], ...(collected ? { collected } : {}) }), 'utf8')
    return spawnSync(process.execPath, [
      SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
      '--workflow', 'full', '--verification-state', 'disabled', ...extra,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const bare = renderOf({ sources: ['04-state'], runId: 'r-1' })
  assert.equal(bare.status, 2)
  assert.match(bare.stderr, /실행 r-1의 routed 출력이다 — --dir·--run/)
  assert.equal(bare.stdout, '')
  // 파일로 받은 계획도 받지 않는다 — 기록이 있는 실행의 계획은 기록이 정본이다
  const plannedFile = join(dir, 'planned.json')
  writeFileSync(plannedFile, JSON.stringify({ phase: 'modules.planned', candidates: 1, applied: 1, skipped: [], unknown: [] }), 'utf8')
  assert.equal(renderOf({ sources: ['04-state'], runId: 'r-1' }, ['--planned', plannedFile]).status, 2)
  // 다른 실행의 기록과 섞지 않는다
  const foreign = renderOf({ sources: ['04-state'], runId: 'r-2' }, ['--dir', dir, '--run', run])
  assert.equal(foreign.status, 2)
  assert.match(foreign.stderr, /기록은 실행 r-1의 것이다 — 이 routed 출력은 r-2/)
  assert.equal(renderOf({ sources: ['04-state'], runId: 'r-1' }, ['--dir', dir, '--run', run]).status, 0)
  // 실행 ID가 없는 입력(--collect가 아닌 것)은 예전처럼 그린다
  assert.equal(renderOf({ sources: ['04-state'] }).status, 0)
  assert.equal(renderOf(null).status, 0)
})

test('--dir·--run이면 기록의 워크플로우와 다른 --workflow를 거부한다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'render-workflow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-feat-x-2026-10-15'
  const started = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', dir, '--run', run, '--phase', 'run.start', '--data',
    JSON.stringify({ host: 'test', rules: 'r', version: 'x', branch: 'feat/x', changedFiles: 1, workflow: 'full', runId: 'r-1' })], { encoding: 'utf8' })
  assert.equal(started.status, 0, started.stderr)
  const input = join(dir, 'targets.json')
  writeFileSync(input, JSON.stringify({ candidates: [ok()] }), 'utf8')
  const render = workflow => spawnSync(process.execPath, [
    SCRIPT, '--input', input, '--rules', RULES, '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow',
    '--workflow', workflow, '--verification-state', 'disabled', '--dir', dir, '--run', run,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const mismatch = render('default')
  assert.equal(mismatch.status, 2)
  assert.match(mismatch.stderr, /기록된 워크플로우는 full/)
  assert.equal(mismatch.stdout, '')
  assert.equal(render('full').status, 0)
})

// 2026-11-30: 종합의 후보 ID(`P-1#1`)와 리포트 표기(`P-1 (1/2)`)의 순서가 달랐다. 표기는 렌더러가 매긴 번호에서 가져온다.
test('공통 원인 묶음은 렌더러가 매긴 표기로 지적을 가리키고, 리포트에 없는 후보는 그렇다고 적는다', () => {
  const renderedById = new Map([['P-1#1', 'P-1 (2/2)'], ['P-1#2', 'P-1 (1/2)'], ['13-1#1', '13-1'], ['04-3#1', '04-3']])
  const block = renderSynthesisBlock({
    clusters: [
      { title: '경계가 | 나뉘지 않았다', rootCause: '근본 원인 가설은 내부 자세와 6축 wire 계약을 함께 다뤘다는 것', candidateIds: ['13-1#1', '04-3#1', '02-4#1'] },
      { title: '전달 경로', candidateIds: ['P-1#1', '13-1#1'] },
      { title: '빈 묶음', candidateIds: [] },
    ],
  }, renderedById)
  assert.match(block, /^\*\*공통 원인 묶음\*\* — `10-principles` 종합이 지적 3건을 근본 원인 가설 2개로 묶었다\. 새 지적도 등급도 아니다/)
  assert.match(block, /코드를 다시 읽지 않는다/)
  assert.match(block, /- \*\*경계가 \\| 나뉘지 않았다\*\* — `13-1` · `04-3` · `02-4`\(리포트에 없음\)\n  근본 원인 가설: 내부 자세와 6축 wire 계약을 함께 다뤘다는 것/)
  assert.match(block, /- \*\*전달 경로\*\* — `P-1 \(2\/2\)` · `13-1`/)
  assert.doesNotMatch(block, /빈 묶음/)
  assert.match(renderSynthesisBlock(null, renderedById), /종합 결과\(`synthesis\.json`\)가 없다/)
  assert.match(renderSynthesisBlock({ clusters: [] }, renderedById), /정의에 맞게 묶은 원인이 없다/)
})

// 2026-12-21 두 리포트: 종합이 낸 묶음 9개 중 7개가 정의(서로 다른 모듈의 지적 둘 이상)에 어긋났다 — 지적 1건짜리 4개,
// 한 모듈의 지적만 묶은 3개. 판정 문장이 그 수를 그대로 받아 "공통 원인 2개"라고 적었다.
test('공통 원인 묶음은 서로 다른 모듈의 지적 둘 이상만 남기고, 뺀 묶음과 그 사유를 적는다', () => {
  const renderedById = new Map([['01-4#1', '01-4'], ['01-6#1', '01-6'], ['04-3#1', '04-3'], ['17-2#1', '17-2'], ['05-2#1', '05-2']])
  const synthesis = { clusters: [
    { title: '한 모듈', candidateIds: ['01-4#1', '01-6#1'] },
    { title: '한 건', candidateIds: ['05-2#1'] },
    { title: '`07-1#1`과 같은 원인', rootCause: '`04-3#1`이 저장 시각을 덮어쓴다', candidateIds: ['04-3#1', '17-2#1'] },
  ] }
  const { clusters, dropped } = validateClusters(synthesis, renderedById)
  assert.deepEqual(clusters.map(cluster => cluster.title), ['`07-1#1`과 같은 원인'])
  assert.deepEqual(dropped.map(one => [one.title, one.reason]), [['한 모듈', '지적이 모두 한 모듈(01)의 것이다'], ['한 건', '리포트에 그려진 지적이 1건이다']])
  const block = renderSynthesisBlock(synthesis, renderedById)
  assert.match(block, /지적 2건을 근본 원인 가설 1개로 묶었다/)
  assert.match(block, /정의\(서로 다른 모듈의 지적 둘 이상\)에 맞지 않아 뺀 묶음 2개: 「한 모듈」\(지적이 모두 한 모듈\(01\)의 것이다\) · 「한 건」/)
  // 내부 시도 번호(`#1`)는 리포트에서 찾을 수 없다 — 문장 안의 후보 ID도 리포트 표기로 바꾼다
  assert.match(block, /근본 원인 가설: `04-3`이 저장 시각을 덮어쓴다/)
  assert.match(block, /- \*\*`07-1`과 같은 원인\*\*/)
  assert.doesNotMatch(block, /#1|``/)
  assert.equal(relabelCandidateIds('EX-2#1과 07-1#1', new Map([['EX-2#1', 'EX-2 (1/2)']])), '`EX-2 (1/2)`과 `07-1`')
})

test('상세 지적은 같은 공통 원인 묶음의 다른 지적을 위치가 달라도 잇는다', () => {
  const vocab = { categoryLabels: { 'data-loss': '데이터 손상·유실' }, crossVerification: { upheld: '유지', 'not-eligible': '대상 아님' } }
  const one = (id, path) => ok({ candidateId: id, ruleId: id.split('#')[0], impact: 'high', category: 'data-loss', eligibility: 'SKIP-VERIFY',
    location: { kind: 'verified', path, line: 1, quote: 'x' }, content: { title: `제목 ${id.split('#')[0]}`, body: 'b' } })
  const sections = [{ kind: 'module', id: '04', title: '상태' }, { kind: 'module', id: '17', title: '동시성' }]
  const synthesis = { clusters: [{ title: '저장 시각을 두 곳에서 쓴다', candidateIds: ['04-3#1', '17-2#1'] }] }
  const { markdown, entries } = render([one('04-3#1', 'src/a.ts'), one('17-2#1', 'src/b.ts')], new Map(), { high: 'rollout-shadow', low: 'rollout-shadow' },
    vocab, sections, 'ran', { synthesis })
  assert.match(markdown, /#### 🔴 `04-3` 제목 04-3\n[^#]*같은 공통 원인 묶음 「저장 시각을 두 곳에서 쓴다」: `17-2` \(영향 높음\)/)
  assert.match(markdown, /#### 🔴 `17-2` 제목 17-2\n[^#]*같은 공통 원인 묶음 「저장 시각을 두 곳에서 쓴다」: `04-3` \(영향 높음\)/)
  assert.deepEqual(entries.map(entry => [entry.label, entry.severity, entry.group]), [['04-3', '🔴', 'module'], ['17-2', '🔴', 'module']])
})

// 수학 패스는 접두 `A`와 `C`를 함께 쓴다. 표기의 접두로 모듈을 가르면 `A-1`과 `C-1`이 서로 다른 모듈의 지적이 되어,
// 한 모듈의 지적끼리의 묶음이 공통 원인 묶음의 정의를 지나갔다(PR #126 리뷰에서 재현). 모듈은 카탈로그 접두 목록으로 가른다.
test('공통 원인 묶음의 모듈은 카탈로그 접두 목록으로 가른다 — 수학의 A-1과 C-1은 한 모듈이다', () => {
  const vocab = { categoryLabels: { 'data-loss': '데이터 손상·유실' }, crossVerification: { upheld: '유지', 'not-eligible': '대상 아님' } }
  const one = (id, path) => ok({ candidateId: id, ruleId: id.split('#')[0], impact: 'high', category: 'data-loss', eligibility: 'SKIP-VERIFY',
    location: { kind: 'verified', path, line: 1, quote: 'x' }, content: { title: `제목 ${id.split('#')[0]}`, body: 'b' } })
  const sections = [{ kind: 'module', id: '04', title: '상태' }, { kind: 'pass', id: 'math', title: '수학', prefixes: ['A', 'C'], source: 'math' }]
  const synthesis = { clusters: [
    { title: '행렬 저장 순서', candidateIds: ['A-1#1', 'C-1#1'] },
    { title: '자세 변환과 상태', candidateIds: ['A-1#1', '04-3#1'] },
  ] }
  const out = render([one('A-1#1', 'src/a.ts'), one('C-1#1', 'src/b.ts'), one('04-3#1', 'src/c.ts')], new Map(), { high: 'rollout-shadow', low: 'rollout-shadow' },
    vocab, sections, 'ran', { synthesis })
  assert.deepEqual(out.synthesisCheck.clusters.map(cluster => cluster.title), ['자세 변환과 상태'])
  assert.deepEqual(out.synthesisCheck.dropped.map(one => [one.title, one.reason]), [['행렬 저장 순서', '지적이 모두 한 모듈(수학)의 것이다']])
  assert.equal(moduleOfRule('C-2', sections.filter(section => section.kind === 'pass')), '수학')
  assert.equal(moduleOfRule('04-3', []), '04')
  // 조각을 쓰는 CLI 경로도 같은 모듈 구분을 쓴다
  assert.match(renderSynthesisBlock(synthesis, out.renderedById, { moduleById: out.moduleById }), /뺀 묶음 1개: 「행렬 저장 순서」\(지적이 모두 한 모듈\(수학\)의 것이다\)/)
})

test('full의 --dir·--run·--out은 공통 원인 묶음 조각도 쓰고, 종합 결과가 깨졌어도 상세 지적은 쓴다', t => {
  // PR #115 리뷰: 잘린 synthesis.json 하나로 렌더러가 exit 2로 멈춰 .findings.md가 안 써졌다. 종합 단계 실패는
  // 리포트 실패가 아니다 — 사유를 조각에 적고 넘어간다.
  const dir = mkdtempSync(join(tmpdir(), 'render-synthesis-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = 'code-review-full-feat-x-2026-11-30'
  const started = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', dir, '--run', run, '--phase', 'run.start', '--data',
    JSON.stringify({ host: 'test', rules: 'r', version: 'x', branch: 'feat/x', changedFiles: 1, workflow: 'full', runId: 'r-1' })], { encoding: 'utf8' })
  assert.equal(started.status, 0, started.stderr)
  const findings = join(dir, '.timing', `${run}.findings.md`)
  const synthesisMd = join(dir, '.timing', `${run}.synthesis.md`)
  const synthesisJson = join(dir, '.timing', `${run}.synthesis.json`)

  const none = runWith([ok()], ['--dir', dir, '--run', run, '--out', findings])
  assert.equal(none.status, 0, none.stderr)
  assert.match(readFileSync(synthesisMd, 'utf8'), /종합 결과\(`synthesis\.json`\)가 없다/)

  writeFileSync(synthesisJson, '{"schemaVersion":1,"clusters":[{"title":"잘', 'utf8')
  rmSync(findings)
  const broken = runWith([ok()], ['--dir', dir, '--run', run, '--out', findings])
  assert.equal(broken.status, 0, broken.stderr)
  assert.ok(existsSync(findings))
  assert.match(readFileSync(synthesisMd, 'utf8'), /종합 결과\(`synthesis\.json`\)를 쓸 수 없다: 읽지 못했다/)
  assert.match(broken.stderr, /종합 결과를 읽지 못했다/)

  writeFileSync(synthesisJson, '{"schemaVersion":1}', 'utf8')
  assert.equal(runWith([ok()], ['--dir', dir, '--run', run, '--out', findings]).status, 0)
  assert.match(readFileSync(synthesisMd, 'utf8'), /`clusters` 목록이 없다/)
})
