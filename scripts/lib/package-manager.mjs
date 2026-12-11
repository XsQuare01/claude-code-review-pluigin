// 패키지의 스크립트를 돌릴 패키지 매니저를 고른다.
//
// 2.31.2는 `npm run <이름>`으로 고정했다. pnpm·yarn·bun을 쓰는 저장소에서는 스크립트가 그 매니저의 기능
// (workspace 필터 등)에 기대면 npm으로 돌 때 실패한다.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { readJsonFile } from './read-text.mjs'

const LOCKFILES = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']]

const installed = name => spawnSync(`${name} --version`, { shell: true, stdio: 'ignore', windowsHide: true, timeout: 15_000 }).status === 0

/**
 * `from`(패키지 루트)에서 `top`(저장소 루트)까지 올라가며 package.json의 `packageManager`, 그다음 lockfile을 본다.
 * 가까운 폴더가 먼저다. 찾지 못했거나, 찾은 매니저가 이 머신에 없으면 `npm`이다 — 스크립트는 npm으로도 대개 돈다.
 *
 * @param {string} from
 * @param {string} top
 * @param {{ available?: (name: string) => boolean }} [options]  매니저가 설치돼 있는지 — 테스트에서 바꾼다
 * @returns {'npm'|'pnpm'|'yarn'|'bun'}
 */
export function packageManagerOf(from, top, { available = installed } = {}) {
  const stop = resolve(top)
  let found = 'npm'
  for (let folder = resolve(from); ; folder = dirname(folder)) {
    let declared
    try {
      declared = /^(npm|pnpm|yarn|bun)@/.exec(readJsonFile(join(folder, 'package.json'))?.packageManager ?? '')?.[1]
    } catch {
      // package.json이 없거나 읽지 못했다 — lockfile을 본다
    }
    const lock = declared ?? LOCKFILES.find(([file]) => existsSync(join(folder, file)))?.[1]
    if (lock) { found = lock; break }
    if (folder === stop || dirname(folder) === folder || !folder.startsWith(stop)) break
  }
  return found === 'npm' || available(found) ? found : 'npm'
}
