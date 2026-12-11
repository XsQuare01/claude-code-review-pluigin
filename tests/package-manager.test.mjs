import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { packageManagerOf } from '../scripts/lib/package-manager.mjs'

const repoWith = (t, files) => {
  const top = mkdtempSync(join(tmpdir(), 'pm-'))
  t.after(() => rmSync(top, { recursive: true, force: true }))
  mkdirSync(join(top, 'apps', 'web'), { recursive: true })
  for (const [path, text] of Object.entries(files)) writeFileSync(join(top, path), text)
  return { top, web: join(top, 'apps', 'web') }
}
const all = { available: () => true }

test('packageManager 필드와 lockfile로 고르고, 가까운 폴더가 먼저다', t => {
  const root = repoWith(t, { 'pnpm-lock.yaml': '', 'apps/web/package.json': '{"name":"web"}' })
  assert.equal(packageManagerOf(root.web, root.top, all), 'pnpm', '저장소 루트의 lockfile')
  const declared = repoWith(t, { 'package.json': '{"packageManager":"yarn@4.1.0"}', 'pnpm-lock.yaml': '', 'apps/web/package.json': '{}' })
  assert.equal(packageManagerOf(declared.web, declared.top, all), 'yarn', '같은 폴더에서는 packageManager가 lockfile보다 먼저다')
  const nearer = repoWith(t, { 'pnpm-lock.yaml': '', 'apps/web/package.json': '{}', 'apps/web/bun.lock': '' })
  assert.equal(packageManagerOf(nearer.web, nearer.top, all), 'bun')
})

test('아무것도 없거나 고른 매니저가 설치돼 있지 않으면 npm이다', t => {
  const none = repoWith(t, { 'apps/web/package.json': '{}' })
  assert.equal(packageManagerOf(none.web, none.top, all), 'npm')
  const missing = repoWith(t, { 'pnpm-lock.yaml': '', 'apps/web/package.json': '{}' })
  assert.equal(packageManagerOf(missing.web, missing.top, { available: () => false }), 'npm')
  // 저장소 밖으로는 올라가지 않는다
  const outside = repoWith(t, { 'yarn.lock': '', 'apps/web/package.json': '{}' })
  assert.equal(packageManagerOf(outside.web, outside.web, all), 'npm')
})
