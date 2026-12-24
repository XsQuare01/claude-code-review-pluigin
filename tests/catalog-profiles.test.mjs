import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RULES = join(dirname(dirname(fileURLToPath(import.meta.url))), 'review-rules')
const catalog = JSON.parse(readFileSync(join(RULES, 'catalog.json'), 'utf8'))
const moduleOf = id => catalog.modules.find(module => module.id === id)

// #73: 02는 TypeScript 전용인데 전제가 없어 JS만 쓰는 React 프로젝트에도 그대로 돌았다.
test('02 타입 모듈은 typescript 프로파일이 성립할 때만 적용한다', () => {
  assert.deepEqual(moduleOf('02').requires, ['typescript'])
  const signals = catalog.profiles.typescript.detect.any
  assert.ok(signals.some(signal => signal.dependency === 'typescript'))
  // 모노레포의 앱 폴더는 typescript를 루트에만 두기도 한다 — 의존성 하나로만 보면 TypeScript 앱의 02를 건너뛴다.
  assert.ok(signals.some(signal => signal.file === 'tsconfig*.json'))
  assert.ok(signals.some(signal => signal.file === '**/*.tsx'))
})

test('다른 모듈에서 타입에만 기대는 규칙은 규칙 단위로 가린다', () => {
  const gated = moduleOf('07').partial?.find(part => part.rules.includes('07-5'))
  assert.deepEqual(gated?.requires, ['typescript'])
})

test('전제를 모듈 문서와 fast 압축본에도 적는다', () => {
  assert.match(readFileSync(join(RULES, '02-type.md'), 'utf8').split('## 리뷰 전 확인')[0], /TypeScript를 쓰지 않는 프로젝트에는 적용하지 않는다/)
  const fast = readFileSync(join(RULES, 'fast.md'), 'utf8')
  assert.match(fast.split('## 02. 타입 안전성')[1].split('\n## 03.')[0], /\*\*적용 조건\*\*: TypeScript/)
})
