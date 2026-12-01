// full 리뷰 스킬의 파일들 — SKILL 본문, 단계별 지시 파일, 모듈 리뷰어 지시(MODULE_PROMPT).
//
// 2.30.0부터 오케스트레이터는 절차를 SKILL에서 읽지 않는다. SKILL에는 역할과 `review-flow.mjs next` 반복만 있고,
// 단계마다의 지시는 `steps/<파일>.md`에 있어 `next`가 그 단계일 때만 경로를 낸다. 모듈 리뷰어 지시는 작업 대장이
// 프롬프트 파일을 만들 때 읽는 `module-prompt.md`에 있다 — 오케스트레이터의 문맥에 실릴 이유가 없다.
//
// 검사(`validate-rules.mjs`)는 이 셋을 한 문서로 이어 읽는다. 지시가 어느 파일로 옮겨 갔든 full 스킬이 갖춰야 할
// 문장이 빠지면 잡힌다.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
/**
 * 스킬 폴더. 플러그인 그대로면 `<루트>/skills/`, OpenCode 설치(`install-opencode-skills.mjs`)면 스크립트는 `<대상>/scripts/`,
 * 스킬은 `<대상>/.opencode/skills/`에 놓인다 — 둘 중 SKILL.md가 있는 쪽을 쓴다(PR #117 리뷰: 설치본에서 지시 파일 경로가
 * 없는 파일을 가리켰다).
 */
export const FULL_SKILL_DIR = [join(PLUGIN_ROOT, 'skills', 'code-review-full'), join(PLUGIN_ROOT, '.opencode', 'skills', 'code-review-full')]
  .find(dir => existsSync(join(dir, 'SKILL.md'))) ?? join(PLUGIN_ROOT, 'skills', 'code-review-full')
export const FULL_SKILL_FILE = join(FULL_SKILL_DIR, 'SKILL.md')
export const MODULE_PROMPT_FILE = join(FULL_SKILL_DIR, 'module-prompt.md')

/** `review-flow` 단계 → 지시 파일. 둘 이상의 단계가 한 파일을 쓰면 단계가 바뀌어도 다시 읽지 않는다. */
export const STEP_FILES = {
  preflight: 'preflight.md',
  intent: 'intent.md',
  tools: 'tools.md',
  'plan-modules': 'plan-modules.md',
  'reuse-register': 'reuse.md',
  'reuse-plan': 'reuse.md',
  dispatch: 'dispatch.md',
  'verify-prepare': 'verify-prepare.md',
  verify: 'verify.md',
  tally: 'tally.md',
  synthesis: 'synthesis.md',
  'tools-wait': 'tool-results.md',
  render: 'render.md',
  report: 'report.md',
  end: 'report.md',
}

/** 단계의 지시 파일 경로. 지시 파일이 없는 단계(`finished`)는 null. */
export function stepFile(step) {
  const name = STEP_FILES[step]
  return name ? join(FULL_SKILL_DIR, 'steps', name) : null
}

/** SKILL + 모듈 리뷰어 지시 + 단계 파일(단계 순서, 한 번씩)을 이은 텍스트 — 검사용. */
export function fullSkillBundle() {
  const files = [FULL_SKILL_FILE, MODULE_PROMPT_FILE, ...new Set(Object.values(STEP_FILES).map(name => join(FULL_SKILL_DIR, 'steps', name)))]
  return files.filter(path => existsSync(path)).map(path => readFileSync(path, 'utf8')).join('\n\n')
}
