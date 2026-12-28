import { test } from 'node:test'
import assert from 'node:assert/strict'

import { missingRestatements } from '../scripts/lib/contract-blocks.mjs'
import { fullSkillBundle } from '../scripts/lib/full-skill.mjs'

// #48: 검사가 `owner.includes(문구)`여서, 문구가 코드 블록이나 부정문이나 무관한 문단에 있어도 통과했다.
const PHRASE = 'coverage 숫자의 출처를 함께 적는다'
const required = { 'counts-provenance': PHRASE }
const wrap = body => `# 단계\n\n<!-- OWNER_RESTATEMENTS:BEGIN -->\n${body}\n<!-- OWNER_RESTATEMENTS:END -->\n`

test('표시한 블록 안의 목록 한 줄이 그 문구 그대로면 통과한다', () => {
  assert.deepEqual(missingRestatements(wrap(`- ${PHRASE}`), required), [])
  assert.deepEqual(missingRestatements(wrap(`- ${PHRASE}`).replace(/\n/g, '\r\n'), required), [])
})

test('블록 밖으로 옮기면 실패한다', () => {
  assert.deepEqual(missingRestatements(`${wrap('- 다른 문장')}\n- ${PHRASE}\n`, required), ['counts-provenance'])
})

test('부정하면 실패한다', () => {
  assert.deepEqual(missingRestatements(wrap(`- ${PHRASE}는 규칙은 따르지 않아도 된다`), required), ['counts-provenance'])
  assert.deepEqual(missingRestatements(wrap(`- 다음은 하지 않는다: ${PHRASE}`), required), ['counts-provenance'])
})

test('코드 블록에 넣으면 실패한다 — 블록 안의 코드든, 코드 안의 블록이든', () => {
  assert.deepEqual(missingRestatements(wrap(`\`\`\`\n- ${PHRASE}\n\`\`\``), required), ['counts-provenance'])
  assert.deepEqual(missingRestatements(`\`\`\`md\n${wrap(`- ${PHRASE}`)}\`\`\`\n`, required), ['counts-provenance'])
})

test('단계 파일마다 블록을 나눠 둘 수 있고, full 스킬이 계약의 문구를 모두 담는다', () => {
  assert.deepEqual(missingRestatements(`${wrap('- 가')}${wrap('- 나')}`, { a: '가', b: '나' }), [])
  assert.deepEqual(missingRestatements(fullSkillBundle(), {
    'shadow-still-blocks': 'rollout-shadow에서 반박된 finding도 원 severity를 유지하며 판정에서 차단 후보로 계산한다',
    'candidate-id-mapping': 'candidate ID를 리포트에 쓰면 finding과의 매핑을 같은 리포트 안에 싣는다',
    ...required,
  }), [])
})
