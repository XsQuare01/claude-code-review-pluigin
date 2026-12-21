// full 리뷰의 단계 표 — 실행 기록을 보고 지금 할 단계와 그 명령을 정한다(`review-flow.mjs`).
//
// 왜 있는가: 2026-11-30 두 full 실행에서 오케스트레이터는 절차를 SKILL(129KB)에서 읽어 기억으로 따라갔다. SKILL이
// 문맥에 두세 번 실렸고, 매 호출마다 그 문맥 전체를 다시 보내 실행당 15M 토큰이 들었다. 절차를 잊은 자리도 있었다 —
// 7axis 실행은 마지막 묶음 뒤 대장의 `next`를 다시 부르지 않아 `dispatch.end`가 남지 않았다. 순서는 기록이 이미
// 알고 있으므로, 다음 단계를 기록에서 정해 그 단계의 명령만 내준다.
//
// 이 모듈은 읽기만 한다. 결정은 순수 함수(`decideStep`)이고, 기록·파일·대장 상태는 부르는 쪽이 모아 넘긴다 —
// 같은 입력이면 같은 단계가 나오므로 실제 실행 기록을 재생해 시험할 수 있다.

import { join } from 'node:path'

import { stepFile } from './full-skill.mjs'
import { reuseLaunched } from './reuse-state.mjs'

/** 도구 셋 — 각각 돌린 기록(`tool.start`)이나 돌리지 않은 이유(`tool.skipped`)가 있어야 한다(C-6). */
export const TOOL_NAMES = ['lint', 'typecheck', 'test']

/**
 * 실패한 도구를 비교하지 않은 이유(`tool.uncompared`의 `reasonCode`) — 닫힌 목록. 시간이 걸린다는 것은 이유가 아니다.
 * - `untracked-only`: 실패한 자리가 모두 저장소가 추적하지 않는 파일이다
 * - `prep-stage`: 도구가 본체에 닿기 전 준비 단계(npm `pre*` 훅 · 코드 생성 · 의존성 확인)에서 멈췄다
 * - `rerun-passed`: 시간 초과로 실패한 파일만 다시 돌려 통과했다
 * - `no-comparison-tree`: 비교할 트리를 만들지 못했거나 그 트리의 의존성을 설치하지 못했다
 * - `user-request`: 사용자가 비교하지 말라고 했다
 * - `instructions`: 지침 파일(`CLAUDE.md` · `AGENTS.md` 등)이 비교할 트리를 만드는 일을 막았다 — `source`에 그 파일의
 *   절대 경로를 남긴다(없거나 그 자리에 파일이 없으면 기록이 거부한다). 2026-12-21 sidiz 실행은 사용자 홈의 전역 지침을
 *   `no-comparison-tree`의 사유 문장에 "저장소 지침"으로 적었다
 */
export const TOOL_UNCOMPARED_REASONS = ['untracked-only', 'prep-stage', 'rerun-passed', 'no-comparison-tree', 'user-request', 'instructions']

/**
 * 비교 호출이 돈 트리(`review-tool.mjs --tree`) — 닫힌 목록. `treeSha`만으로는 가를 수 없다: base에 리뷰한 HEAD를
 * 커밋 없이 합친 트리의 HEAD는 base 끝과 같은 sha다.
 * - `merge-base`: 이 브랜치가 갈라진 자리
 * - `merged`: 지금 base에 리뷰한 HEAD를 합친 트리(base가 같은 파일을 바꾸며 앞서 나갔을 때)
 * - `base-tip`: 합치기 전의 지금 base 끝
 */
export const TOOL_COMPARISON_TREES = ['merge-base', 'merged', 'base-tip']

/** 단계 순서. 앞 단계가 끝나지 않으면 뒤 단계를 내주지 않는다. */
export const STEP_IDS = [
  'preflight', 'intent', 'tools', 'plan-modules', 'reuse-register', 'reuse-plan', 'dispatch',
  'verify-prepare', 'verify', 'tally', 'synthesis', 'tools-wait', 'render', 'report', 'end', 'finished',
]

const quote = value => (/[\s"'$`&|<>()]/.test(value) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value))
/** 명령 하나 — 셸에 넘길 문자열과, 따옴표 문제를 피하고 싶을 때 쓸 인자 배열을 함께 낸다. */
const shell = (argv, note) => ({ kind: 'shell', argv, command: argv.map(quote).join(' '), ...(note ? { note } : {}) })
const judge = (what, writeTo, materials = []) => ({ kind: 'judge', what, ...(writeTo ? { writeTo } : {}), materials })

/** 문서 파일 — 이것만 바뀐 패키지 루트에서는 lint·typecheck·test를 돌리지 않는다 */
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i

/**
 * 도구를 돌릴 패키지 루트(저장소 루트 기준 폴더 이름). `entries`는 preflight `scope.json`의 `packageRoots`다
 * (`{ root, files, dependencies? }` 또는 폴더 이름).
 *
 * - 리뷰 대상 파일마다 가장 깊은 패키지 루트를 주인으로 보고, 문서가 아닌 파일을 가진 루트만 고른다. 2026-12-09 실행은
 *   `docs/` 아래 `.md` 3개 때문에 모노레포의 저장소 루트가 도구를 돌릴 폴더로 안내됐다
 * - 의존성이 하나도 없는 package.json은 아래 패키지의 스크립트를 대신 불러 주는 것뿐이다. 그 아래의 패키지 루트도 돌 때는
 *   뺀다 — 같은 검사를 두 번 돌린다. 혼자 남으면 그대로 둔다(의존성 없이 `node --test`를 돌리는 패키지)
 * - 고른 것이 없으면 빈 배열이다 — 도구를 돌릴 곳이 없다(`no-package-root`). 파일 목록을 받지 못했으면 가르지 않는다
 */
export function toolPackageRoots(entries, files) {
  const list = (entries ?? []).map(entry => (typeof entry === 'string' ? { root: entry } : entry)).filter(entry => typeof entry?.root === 'string')
  const roots = list.map(entry => entry.root)
  if (!Array.isArray(files) || !files.length) return roots
  const depth = root => (root === '.' ? 0 : root.length)
  const under = (root, path) => root === '.' || path === root || path.startsWith(`${root}/`)
  const owner = file => roots.filter(root => under(root, file)).sort((a, b) => depth(b) - depth(a))[0]
  const withCode = new Set(files.filter(file => typeof file === 'string' && !DOC_FILE.test(file)).map(owner).filter(Boolean))
  const picked = roots.filter(root => withCode.has(root))
  const forwardsOnly = root => list.find(entry => entry.root === root)?.dependencies === 0 && picked.some(other => other !== root && under(root, other))
  return picked.filter(root => !forwardsOnly(root))
}

const lastIndex = (events, predicate) => {
  for (let at = events.length - 1; at >= 0; at -= 1) if (predicate(events[at])) return at
  return -1
}

/**
 * 지금 할 단계를 정한다.
 *
 * @param {object} ctx
 * @param {string} ctx.dir              리포트 디렉터리
 * @param {string} ctx.run              리포트 basename
 * @param {object[]|null} ctx.events    실행 기록 전체(없으면 null — preflight 전)
 * @param {number} ctx.segmentIndex     지금 구간이 시작하는 줄(`run.resume` 뒤면 그 줄)
 * @param {{ intent: boolean, evidence?: boolean, rechecks?: boolean }} ctx.files  사이드카 파일이 있는지
 * @param {{ module?: { complete: boolean }, verify?: { complete: boolean }, halted?: object|null, perTaskNotification?: boolean } | null} ctx.ledger
 * @param {{ packageRoots?: Array<{ root: string, files: number }> } | null} ctx.scope
 * @param {number|null} [ctx.verifyTargets]  routed 출력의 `counts.verify`(없으면 null)
 * @param {{ done?: object[], lost?: object[], running?: object[] }|null} [ctx.toolResults]  `review-tool.mjs --wait --out`이 쓴 결과(없으면 null)
 * @param {Record<string, { ok: boolean, problem?: string }>|null} [ctx.parts]  리포트 조각마다 이 구간의 것으로 맞는지
 *   (`lib/report-parts.mjs` 검사 + 이 구간 `render.start` 뒤에 썼는지). 없으면 하나도 맞지 않은 것으로 본다
 */
export function decideStep(ctx) {
  const { dir, run } = ctx
  if (!ctx.events || !ctx.events.length) {
    return {
      step: 'preflight',
      instructions: stepFile('preflight'),
      do: [judge('리포트 자리($REPORT_DIR)와 이름(code-review-full-{브랜치}-{날짜})을 정하고 preflight를 부른다. 대상 저장소 루트는 안 된다',
        null, ['사용자가 이번 요청에서 정한 곳 → CLAUDE.md·AGENTS.md의 문서 저장 위치(적힌 폴더 그대로 — 그 아래에 review-reports 같은 폴더를 덧붙이지 않는다) → ./review-reports/'])],
      then: 'preflight가 끝나면 review-flow.mjs next를 다시 부른다',
    }
  }
  const events = ctx.events
  const start = events.find(event => event?.phase === 'run.start') ?? {}
  const segment = events.slice(ctx.segmentIndex ?? 0)
  const has = (phase, list = events) => list.some(event => event?.phase === phase)
  const rules = start.rules
  const scripts = rules ? join(rules, '..', 'scripts') : null
  const script = name => (scripts ? join(scripts, name) : name)
  const base = ['--dir', dir, '--run', run]
  const node = (name, ...args) => ['node', script(name), ...args]
  const done = []
  // `instructions`는 그 단계의 지시 파일이다 — 단계가 바뀌어 경로가 달라졌을 때 오케스트레이터가 한 번 읽는다
  const result = (step, body) => ({ step, ...(stepFile(step) ? { instructions: stepFile(step) } : {}), done, ...body })

  // run.end가 지금 구간의 마지막 줄이면 끝난 실행이다
  if (segment.length && segment[segment.length - 1].phase === 'run.end') {
    return result('finished', { do: [], then: '끝난 실행이다. 더 돌리려면 review-tasks.mjs resume으로 새 구간을 연다' })
  }

  if (!ctx.files?.intent) {
    return result('intent', {
      do: [shell(node('review-intent.mjs', ...base), '사용자 요청 원문이 있으면 파일에 그대로 담아 --request-file로 준다 — 요약하지 않는다')],
      then: 'review-flow.mjs next',
    })
  }
  done.push('intent')

  const toolSeen = name => events.some(event => (event?.phase === 'tool.start' || event?.phase === 'tool.queued' || event?.phase === 'tool.skipped') && event.name === name)
  const missingTools = TOOL_NAMES.filter(name => !toolSeen(name))
  if (missingTools.length) {
    // scope.json의 packageRoots는 `{ root, files }`다 — 안내문에는 폴더 이름만 쓴다(2.31.0까지 `[object Object]`로 나갔다).
    const roots = ctx.scope?.packageRoots ?? []
    // 도구를 돌릴 폴더. 문서만 바뀐 패키지 루트와, 아래 패키지의 스크립트를 넘겨 부르기만 하는 루트는 뺀다.
    const toolRoots = toolPackageRoots(roots, ctx.scope?.files)
    // 돌릴 폴더가 없으면 저장소 루트로 채우지 않는다 — 건너뛴 이유를 남기는 줄만 준다. package.json이 없는 저장소이거나
    // 문서만 바뀐 리뷰다.
    if (!toolRoots.length) {
      return result('tools', {
        missing: missingTools,
        packageRoots: roots,
        toolRoots,
        do: missingTools.map(name => shell(
          node('review-timeline.mjs', ...base, '--phase', 'tool.skipped', '--set', `name=${name}`, '--set', 'reasonCode=no-package-root', '--set', 'reason=리뷰 대상에 도구를 돌릴 패키지 루트가 없다 — package.json 아래의 코드 파일이 없다'),
          '이 줄 그대로 부른다 — 저장소 루트에서 도구를 돌리지 않는다')),
        then: 'review-flow.mjs next',
      })
    }
    return result('tools', {
      missing: missingTools,
      packageRoots: roots,
      toolRoots,
      do: [
        // 명령은 주지 않는다. 실행 폴더와 명령(`<패키지 매니저> run <이름>`)은 review-tool.mjs가 그 package.json에서 정하고, 스크립트가
        // 없으면 건너뛴 이유(no-script)도 직접 남긴다. 2026-12-09 실행은 오케스트레이터가 짠 명령이 저장소 루트에서 돌아 실패했다.
        ...toolRoots.flatMap(root => missingTools.map(name => shell(
          node('review-tool.mjs', ...base, '--name', name, '--package-root', root, '--detach', '--queue'),
          `이 줄 그대로 부른다 — 명령을 직접 짜지 않는다. ${root === '.' ? '' : `${root}/`}package.json의 ${name} 스크립트를 그 폴더에서 돌리고, 스크립트가 없으면 건너뛴 기록을 남긴다. 대상 저장소 지시(AGENTS.md 등)가 ${name} 명령을 정해 두었으면(전체 대신 바뀐 파일만 돌리라는 지시 등) 이 줄 끝에 --shell -- "<지시가 정한 명령>"을 붙인다 — --package-root는 그대로 둔다`))),
        ...missingTools.map(name => shell(
          node('review-timeline.mjs', ...base, '--phase', 'tool.skipped', '--set', `name=${name}`, '--set', 'reasonCode=<user-request|deps-missing>', '--set', 'reason=<확인한 내용>'),
          `${name}을 돌리지 않을 때만 — 이유는 닫힌 목록에서 고른다. 시간이 걸린다는 것은 이유가 아니다. 스크립트가 없는 경우(no-script)는 위 호출이 남긴다`)),
      ],
      then: '--detach --queue로 연달아 띄우고 바로 review-flow.mjs next — 끝나기를 기다리지 않는다. 한 번에 하나씩 도는 차례는 스크립트가 지킨다',
    })
  }
  done.push('tools')

  if (!has('modules.planned')) {
    return result('plan-modules', {
      do: [
        judge('프로젝트 프로파일을 한 번 판정하고(C-3), catalog의 requires와 대조해 적용 대상과 SKIPPED·UNKNOWN(사유)을 정한다. 판단이 애매하면 띄운다',
          null, [join(rules ?? '', 'catalog.json'), join(dir, '.timing', `${run}.scope.json`)]),
        shell(node('review-timeline.mjs', ...base, '--phase', 'modules.planned', '--data-file', '<계획 JSON 파일>'),
          'candidates는 preflight 값 그대로, applied는 번호 모듈만, profile은 한 줄 문자열. JSON은 파일 쓰기 도구로 파일에 쓴다'),
      ],
      then: 'review-flow.mjs next',
    })
  }
  done.push('plan-modules')

  const reusePlanned = start.reuseSearch === 'planned'
  const lastRegistered = lastIndex(events, event => event?.phase === 'reuse.planned')
  if (reusePlanned && lastRegistered < 0) {
    return result('reuse-register', {
      do: [shell(node('review-reuse.mjs', 'register', ...base))],
      then: 'review-flow.mjs next',
    })
  }
  const registered = lastRegistered >= 0 ? events[lastRegistered] : null
  // 띄웠는지는 launch와 같은 함수로 본다. 띄운 검색이 `reuse.start`를 남기기 전이어도 띄운 것이고, 띄우지 못한 호출
  // (`launched: false`)은 띄운 것이 아니다(PR #125 리뷰 — 둘이 다르게 읽어 검색이 끝내 돌지 않았다)
  const searchStarted = registered && reuseLaunched(events) !== null
  // 작업별 완료 알림이 없는 호스트(OpenCode)는 첫 디스패치 전에 계획·검사·띄우기를 마친다. 있는 호스트는 첫 묶음을
  // 띄운 뒤 그동안 한다(C-6C).
  const planBeforeDispatch = ctx.ledger?.perTaskNotification !== true
  // 검사와 띄우기는 한 명령(launch)이다. 둘을 따로 내면 순서는 오케스트레이터가 지킨다 — 2026-12-17 OpenCode 실행은
  // check와 띄우기를 `;`로 이어 불러, check가 계획의 틀린 곳을 짚었는데도 검색이 떠서 plan-invalid로 끝났다.
  // launch가 띄우지 않았으면 다음 `next`도 이 단계를 다시 낸다.
  const reusePlanStep = () => result('reuse-plan', {
    searchId: registered.searchId,
    do: [
      judge('register가 낸 plan 자리에 계획을 쓴다 — planHeader를 머리로, files의 모든 파일에 fileDecisions 하나, 새 구현마다 targets', null,
        [join(dir, '.timing', `${run}.reuse-plan.json`)]),
      shell(node('review-reuse.mjs', 'launch', ...base, '--search-id', registered.searchId, '--out', join(dir, '.timing', `${run}.reuse-context.json`), '--repo', '.'),
        '계획을 검사하고 통과했을 때만 검색을 띄운 뒤 바로 돌아온다(기다리지 않는다). ok:false면 띄우지 않은 것이다 — problems대로 계획을 고쳐 이 줄을 다시 부른다(reason이 launch-failed면 계획은 맞다 — 계획을 고치지 않고 problems의 원인을 확인해 이 줄을 다시 부른다). 이 줄의 결과를 본 뒤에 next를 부른다'),
    ],
    then: 'review-flow.mjs next',
  })
  if (registered && !searchStarted && (planBeforeDispatch || has('dispatch.start', segment))) return reusePlanStep()
  if (reusePlanned) done.push('reuse-register')

  // 묶음 하나를 받는 명령. bind · done · next를 따로 부르면 묶음마다 모델 호출이 셋 더 나가고, 호출마다 그때까지의
  // 문맥 전체가 다시 간다(2026-12-02 실행: 묶음 12개, 호출 137회). `collect`가 셋을 한 번에 하고 다음 시도까지 낸다.
  const collectCommand = stage => shell(
    node('review-tasks.mjs', 'collect', '--stage', stage, ...base, '--rules', rules ?? '<RULES_DIR>', '--items', '<task>#<attempt>=<작업 ID>,…'),
    '돌아온 응답을 한 글자도 고치지 않고 저마다의 resultPath에 쓴 뒤, 묶음 전체를 한 번에 넘긴다. 답의 next.dispatch가 다음에 띄울 시도다 — next를 따로 부르지 않는다. 응답이 없는 실패는 --failed "<task>#<attempt>=<클래스>"로 준다')

  const halted = ctx.ledger?.halted ?? null
  const moduleComplete = ctx.ledger?.module?.complete === true
  if (!halted && !(moduleComplete && has('dispatch.end', segment))) {
    return result('dispatch', {
      ...(moduleComplete ? { closing: true } : {}),
      do: [
        shell(node('review-tasks.mjs', 'next', '--stage', 'module', ...base, '--rules', rules ?? '<RULES_DIR>'),
          moduleComplete ? '모듈은 다 받았다 — 한 번 더 불러 dispatch.end를 남긴다' : 'dispatch 항목마다 prompt 파일 경로를 그대로 rule-module-reviewer에게 넘긴다(load_skills=[])'),
        ...(moduleComplete ? [] : [collectCommand('module')]),
      ],
      then: 'review-flow.mjs next',
    })
  }
  done.push('dispatch')

  const dispatchEndAt = lastIndex(events, event => event?.phase === 'dispatch.end')
  // `script.done`에는 스크립트 이름이 없다 — 이름은 짝인 `script.start`에 있다
  // 다시 돌린 준비가 아직 안 끝났어도, 앞서 끝난 준비가 있으면 준비는 된 것이다
  const prepared = events.some((event, at) => at > dispatchEndAt && event?.phase === 'script.start' && event.script === 'prepare-verification'
    && events.slice(at + 1).some(later => later?.phase === 'script.done'))
  // 검증 준비는 `script.done` 뒤에 `crossverify.start`를 남긴다. 그 줄이 없으면 검증 대상이 없었는지(routed 출력의
  // `counts.verify`가 0) 확인될 때만 검증을 건너뛴다 — 모르면 준비 단계에 머문다.
  // 사용자가 검증을 끈 실행(`run.start.verify: off`)은 준비가 끝나면 검증 없이 넘어간다 — 대상 수가 0이 아니어도 그렇다
  const verifyOff = start.verify === 'off'
  const verifyMissing = prepared && !has('crossverify.start', segment) && ctx.verifyTargets !== 0 && !verifyOff
  if (!prepared || verifyMissing) {
    return result('verify-prepare', {
      ...(verifyMissing ? { note: '검증 준비는 돌았는데 crossverify.start가 없고, routed 출력의 counts.verify가 0인지도 확인되지 않았다 — 준비 출력을 보고 다시 돌린다' } : {}),
      // `resume`으로 연 구간은 앞 구간의 판정을 버리고 다시 모은다 — 그대로 두면 준비 스크립트가 이미 받은 판정을 보고 거부한다
      do: [shell(node('prepare-verification.mjs', '--merge-base', start.mergeBase ?? '<MERGE_BASE>', ...base, '--rules', rules ?? '<RULES_DIR>', '--collect',
        ...((ctx.segmentIndex ?? 0) > 0 ? ['--discard-verdicts'] : []), '--out', join(dir, '.timing', `${run}.routed.json`)))],
      then: 'review-flow.mjs next',
    })
  }
  done.push('verify-prepare')

  const verifyStarted = has('crossverify.start', segment)
  if (verifyStarted && ctx.ledger?.verify?.complete !== true && !halted) {
    return result('verify', {
      do: [
        shell(node('review-tasks.mjs', 'next', '--stage', 'verify', ...base, '--rules', rules ?? '<RULES_DIR>'), 'dispatch 항목마다 prompt 파일 내용을 그대로 rule-module-reviewer에게(load_skills=[])'),
        collectCommand('verify'),
      ],
      then: 'review-flow.mjs next',
    })
  }
  if (verifyStarted) {
    done.push('verify')
    if (!has('crossverify.end', segment)) {
      return result('tally', {
        do: [shell(node('tally-verdicts.mjs', ...base, '--rules', rules ?? '<RULES_DIR>', '--collect', '--targets', join(dir, '.timing', `${run}.routed.json`)))],
        then: 'review-flow.mjs next',
      })
    }
    done.push('tally')
  }

  if (!has('synthesis.end', segment)) {
    return result('synthesis', {
      do: [
        shell(node('review-timeline.mjs', ...base, '--phase', 'synthesis.start'), '띄우기 직전에'),
        judge('10-principles 종합을 rule-module-reviewer 하나로 띄운다 — 입력은 반박되지 않은 지적 전량과 10-principles.md·00-rule.md. 새 지적을 만들지 않는다. 묶음 하나는 서로 다른 모듈의 지적 둘 이상이다 — 프롬프트에 이 정의를 그대로 넣고, 어느 지적끼리 묶으라고 미리 정해 주지 않는다. 정의에 맞지 않는 묶음은 렌더러가 빼고 뺀 이유를 리포트에 적는다',
          join(dir, '.timing', `${run}.synthesis.json`), [join(dir, '.timing', `${run}.routed.json`), join(dir, '.timing', `${run}.verdicts.json`), join(rules ?? '', '10-principles.md')]),
        shell(node('review-timeline.mjs', ...base, '--phase', 'synthesis.end', '--set', 'clusters=<묶음 수>'), '실패해도 남긴다 — 종합 실패는 리포트 실패가 아니다'),
      ],
      then: 'review-flow.mjs next',
    })
  }
  done.push('synthesis')

  // 도구가 끝난 것과 그 결과를 받아 읽은 것은 다르다. 일찍 끝난 도구도 이 단계를 거쳐야 결과 읽기 지시(실패 분류 ·
  // baseline 비교 · 복구 안내)가 실린다(PR #117 리뷰). 받았는지는 `--wait --out`이 쓴 파일이 지금 기록의 도구 호출을
  // 모두 담는지로 본다 — 그 뒤에 도구를 다시 돌렸으면 다시 받는다.
  const running = toolsRunning(events, ctx.toolResults)
  const uncollected = toolCallsNotCollected(events, ctx.toolResults)
  const waitAndCollect = shell(node('review-tool.mjs', ...base, '--wait', '--out', join(dir, '.timing', `${run}.tools.json`)), '출력의 done · lost로 instructions대로 결과를 읽는다')
  if (running.length || uncollected.length) {
    return result('tools-wait', {
      running,
      ...(uncollected.length ? { uncollected } : {}),
      do: [waitAndCollect],
      then: 'review-flow.mjs next',
    })
  }
  // 끝을 남기지 못하고 사라졌거나 띄우지 못한 도구는 돌지 않은 것이다. 다시 돌린 호출이나 돌리지 않는 이유가 있어야
  // 다음으로 간다 — 없으면 그 도구의 결과 없이 리포트가 나간다.
  const lost = lostToolsNotRerun(events, ctx.toolResults)
  if (lost.length) {
    return result('tools-wait', {
      lost,
      do: [
        ...lost.map(one => shell(
          [...node('review-tool.mjs', ...base, '--name', one.name, ...(one.packageRoot ? ['--package-root', one.packageRoot] : []), '--shell', '--'), one.command ?? `<패키지 루트의 ${one.name} 명령>`],
          `${one.name}(${one.callId})은 돌지 않았다 — 같은 명령을 --detach 없이 다시 돌린다`)),
        waitAndCollect,
      ],
      then: 'review-flow.mjs next',
    })
  }
  // 결과를 받았어도, 실패한 도구를 비교하지 않았으면 여기 머문다. 2026-12-02 실행은 test가 4개 파일에서 실패했는데
  // 오케스트레이터가 이 단계의 지시 파일을 읽지 않고 넘어가, 리포트에 "baseline 비교는 실행하지 않았다"만 남았다 —
  // 실패가 이 변경의 것인지 리포트로는 알 수 없었다. 지시를 읽었는지가 아니라 한 일을 본다: 다른 트리에서 같은 도구를
  // 돌린 기록이나, 비교하지 않은 이유(`tool.uncompared`)가 있어야 다음으로 간다.
  const uncompared = failedToolsNotCompared(events, ctx.toolResults)
  if (uncompared.length) {
    return result('tools-wait', {
      failed: uncompared,
      do: uncompared.flatMap(one => {
        const log = one.log ?? join(dir, '.timing', `${run}.tool.${one.name}.${one.callId}.log`)
        const what = `${one.name}(${one.callId}${one.command ? ` · ${one.command}` : ''})`
        const needBaseTip = one.need === 'base-tip'
        return [
          judge(needBaseTip
            ? `${what}은 지금 base에 합친 트리에서도 실패했다. 따라잡아도 남는 실패다 — 이 변경이 만든 것인지는 합치기 전의 base 끝에서 같은 범위를 돌려 가린다(C-6). base 끝에서 통과하면 이 변경이 만든 실패다`
            : `${what}이 실패했다(종료 코드 ${one.exit ?? '없음'}). 이 변경이 만든 실패인지 가린다 — 결과의 failures가 가른 무리(inChange · outsideChange · untracked)와 로그를 보고, 비교할 트리에서 같은 범위를 다시 돌린다. 비교할 트리는 merge-base를 꺼낸 worktree이고, preflight가 「base 앞섬」이 같은 파일을 바꿨다고 했으면 지금 base에 리뷰한 HEAD를 합친 worktree다`,
            null, [log, join(dir, '.timing', `${run}.tools.json`)]),
          shell([...node('review-tool.mjs', ...base, '--repo', '<비교할 트리>', ...(one.packageRoot ? ['--package-root', one.packageRoot] : []), '--name', one.name, '--compares', one.callId, '--tree', needBaseTip ? 'base-tip' : `<${TOOL_COMPARISON_TREES.join('|')}>`, '--shell', '--'), `<${one.command ?? `처음과 같은 ${one.name} 명령`}>`],
            '--repo에는 비교할 트리의 맨 위 폴더를 준다 — 그 안의 같은 패키지 루트에서 돈다. --compares가 이 비교를 실패한 호출에 잇는다 — 없으면 비교로 세지 않는다. 끝나면 review-flow.mjs next가 결과를 다시 받게 한다. 두 결과를 리포트의 도구 실행 결과에 함께 적는다'),
          shell(node('review-timeline.mjs', ...base, '--phase', 'tool.uncompared', '--set', `name=${one.name}`, '--set', `callId=${one.callId}`, '--set', `reasonCode=<${TOOL_UNCOMPARED_REASONS.join('|')}>`, '--set', 'reason=<시도한 작업과 본 오류>', '--set', 'source=<instructions일 때만 — 비교를 막은 지침 파일의 절대 경로>'),
            '비교하지 않을 때만 — 이유는 닫힌 목록에서 고르고, reason에 무엇을 시도했고 어떤 오류를 봤는지 적는다(없으면 이유로 치지 않는다). 지침 파일이 비교할 트리를 만드는 일을 막았으면 instructions를 고르고 source에 그 파일 경로를 준다 — 다른 이유면 source를 빼고 부른다. 리포트의 「baseline 미측정」은 조립이 이 기록에서 쓴다. 시간이 걸린다는 것은 이유가 아니다'),
          ...(one.unlinked?.length ? [judge(`${one.name} 호출 ${one.unlinked.join(', ')}은 다른 트리에서 돌았지만 --compares가 없어 비교로 세지 않았다. 이 실패의 비교였다면 같은 명령을 --compares ${one.callId} --tree <종류>와 함께 다시 돌린다`)] : []),
          ...(one.unreadable?.length ? [judge(`비교 호출 ${one.unreadable.join(', ')}은 끝났지만 어느 트리에서 어떤 코드로 끝났는지 기록에 없다. 로그 머리의 「# cwd … · HEAD …」 「# exit …」를 확인한다 — 확인할 수 없으면 같은 비교를 다시 돌린다`, null, one.unreadable.map(id => join(dir, '.timing', `${run}.tool.${one.name}.${id}.log`)))] : []),
        ]
      }),
      then: 'review-flow.mjs next',
    })
  }
  done.push('tools-wait')

  // 렌더는 조각 넷(full)이 모두 이 구간의 것으로 맞아야 끝난다. `render.start`만 보고 넘기면 스냅숏 생성이 실패했거나
  // 문맥 압축으로 중간에 끊긴 실행이 조각 없이 조립으로 간다(PR #116 리뷰에서 재현).
  // 리포트를 조립한 뒤(`render.wrote`)에는 조각을 다시 보지 않는다. 타임라인 조각은 만든 뒤에 기록이 한 줄이라도 늘면
  // 낡은 것으로 판정되는데, `render.wrote` 자신이 그 한 줄이다 — 2026-12-02 실행은 그래서 조립 뒤에 render 단계가
  // 한 번 더 나와, 리포트에 들어가지 않는 타임라인을 다시 만들었다.
  const assembled = has('render.wrote', segment)
  const renderStarted = has('render.start', segment)
  const renderState = verifyStarted ? 'ran' : 'disabled'
  const timing = name => join(dir, '.timing', `${run}.${name}`)
  const PART_COMMANDS = {
    plan: () => shell(node('review-snapshot.mjs', ...base, '--rules', rules ?? '<RULES_DIR>', '--verification-state', renderState, '--out', timing('plan.md'))),
    // 상세 지적과 공통 원인 묶음은 렌더러 한 번이 함께 쓴다(full, --dir·--run·--out을 줄 때)
    findings: () => shell(node('render-findings.mjs', '--input', timing('routed.json'), ...(verifyStarted ? ['--verdicts', timing('verdicts.json')] : []),
      '--phase-high', 'rollout-shadow', '--phase-low', 'rollout-shadow', '--verification-state', renderState,
      '--rules', rules ?? '<RULES_DIR>', '--workflow', 'full', ...base,
      ...(ctx.files?.evidence ? ['--evidence', timing('evidence.json')] : []), ...(ctx.files?.rechecks ? ['--rechecks', timing('rechecks.json')] : []),
      '--out', timing('findings.md'))),
    timeline: () => shell(node('review-timeline.mjs', ...base, '--summary', '--out', timing('timeline.md')), '조각 가운데 마지막에 — 그 뒤로 기록을 남기면 표가 낡는다'),
  }
  const partNames = ['plan', 'findings', 'synthesis', 'timeline']
  const badParts = assembled ? [] : renderStarted ? partNames.filter(name => ctx.parts?.[name]?.ok !== true) : partNames
  if (badParts.length) {
    const commands = []
    if (badParts.includes('plan')) commands.push(PART_COMMANDS.plan())
    if (badParts.includes('findings') || badParts.includes('synthesis')) commands.push(PART_COMMANDS.findings())
    if (badParts.includes('timeline')) commands.push(PART_COMMANDS.timeline())
    const problems = renderStarted ? badParts.map(name => ({ part: name, problem: ctx.parts?.[name]?.problem ?? `${timing(`${name}.md`)}이 없다` })) : []
    return result('render', {
      ...(renderStarted ? { missing: badParts, problems } : {}),
      do: [...(renderStarted ? [] : [shell(node('review-timeline.mjs', ...base, '--phase', 'render.start'))]), ...commands],
      then: 'review-flow.mjs next',
    })
  }
  done.push('render')

  if (!has('render.wrote', segment)) {
    return result('report', {
      do: [
        shell(node('review-timeline.mjs', ...base, '--check', '--before-end'), '종료 코드 1이면 짚은 빈 곳을 실행 타임라인 칸에 적는다'),
        judge('report-template.md의 틀을 파일 쓰기 도구로 template.md에 쓴다 — 오케스트레이터가 쓰는 것은 제목 · 리뷰 기준 · 타임라인 검사 결과의 {…} 칸뿐이다. {{verdict}}·{{plan}}·{{findings}}·{{summary}}·{{synthesis}}·{{tools}}·{{timeline}}·{{followups}} 줄은 그대로 둔다 — 판정 · 요약 · 도구 실행 결과 · 미해결은 assemble-report.mjs가 기록에서 쓰고, 그 섹션에 다른 글을 두면 거부한다',
          join(dir, '.timing', `${run}.template.md`), [join(rules ?? '', 'report-template.md')]),
        shell(node('assemble-report.mjs', ...base, '--template', join(dir, '.timing', `${run}.template.md`)), '거부하면 메시지대로 틀이나 조각을 고쳐 다시'),
        shell(node('review-timeline.mjs', ...base, '--phase', 'render.wrote', '--set', 'path=<assemble이 낸 path>', '--set', 'lines=<lines>', '--set', 'verdict=<assemble이 낸 verdict>')),
      ],
      then: 'review-flow.mjs next',
    })
  }
  done.push('report')

  // 판정은 조립이 고른 값을 그대로 쓴다 — `render.wrote`에 남았으면 명령에 그 값을 넣어 준다
  const wroteVerdict = segment.filter(event => event?.phase === 'render.wrote').at(-1)?.verdict
  return result('end', {
    do: [shell(node('review-timeline.mjs', ...base, '--phase', 'run.end', '--set', `verdict=${typeof wroteVerdict === 'string' ? wroteVerdict : '<assemble이 낸 verdict — partial|blocking|no-high-impact>'}`), '마지막 줄이다 — 뒤에 아무것도 덧붙이지 않는다')],
    then: '사용자에게 리포트 경로와 판정을 알린다',
  })
}

/**
 * 실패했는데 비교하지 않은 도구 호출.
 *
 * 호출 하나하나를 본다 — 도구 이름으로 뭉치지 않는다. 패키지 루트가 여럿이면 `test`가 여러 번 돌고(tools 단계),
 * 한 패키지의 통과가 다른 패키지의 실패를 가리면 안 된다(PR #118 리뷰에서 재현).
 *   - 리뷰한 트리(이 실행에서 처음 끝난 도구 호출의 `treeSha`)에서 돈, 비교 호출(`compares`가 있다)이 아닌 호출을
 *     `name` + `command`로 묶는다. 같은 명령을 다시 돌렸으면 마지막 것이 그 범위의 결과다. 0이 아닌 코드나 코드
 *     없이(시간 초과 · 신호) 끝났으면 실패다
 *   - 다른 트리에서 `--compares` 없이 돈 호출은 실패로도 비교로도 세지 않는다 — 어느 실패의 비교인지 기록에 없다.
 *     통과했다고 실패를 지우면 baseline의 통과가 리뷰한 트리의 실패를 가린다. `unlinked`로 알린다
 *   - 실패는 그 호출을 가리키는(`compares` = 그 `callId`) 비교 호출로 풀린다. 비교 호출은 어느 트리에서 어떤
 *     코드로 끝났는지(`treeSha` · `exit` · `tree`)가 기록에 있어야 센다 — 결과를 읽지 못한 호출은 비교가 아니다
 *       · `merge-base`나 `base-tip`에서 돌렸다 → 풀린다(통과든 실패든 답이 나온다)
 *       · `merged`에서 통과했다 → 풀린다(base를 따라잡지 않아 난 실패다)
 *       · `merged`에서도 실패했다 → `base-tip` 결과가 더 있어야 풀린다(C-6: 이때의 baseline은 base 끝이다)
 *   - 또는 그 호출을 가리키는 `tool.uncompared`로 풀린다. `reasonCode`가 닫힌 목록의 값이고 `reason`이 있어야 한다
 * `test-rerun`처럼 이름이 다른 호출은 도구로 세지 않는다(C-6).
 */
export function failedToolsNotCompared(events, toolResults) {
  const results = new Map((toolResults?.done ?? []).filter(one => typeof one?.callId === 'string').map(one => [one.callId, one]))
  const ended = new Map(events.filter(event => event?.phase === 'tool.done' && typeof event.callId === 'string').map(event => [event.callId, event]))
  // 종료 기록(`tool.done`)과 결과 파일을 겹쳐 본다. 결과 파일이 유실돼도 종료 기록에 코드와 트리가 있다
  const calls = events
    .filter(event => event?.phase === 'tool.start' && TOOL_NAMES.includes(event.name) && typeof event.callId === 'string' && ended.has(event.callId))
    .map(start => {
      const end = ended.get(start.callId)
      const file = results.get(start.callId) ?? {}
      return { name: start.name, callId: start.callId, command: start.command, compares: start.compares, tree: start.tree,
        exit: end.exit !== undefined ? end.exit : file.exit, treeSha: end.treeSha ?? file.treeSha, log: file.log }
    })
  const excused = new Set(events
    .filter(event => event?.phase === 'tool.uncompared' && TOOL_UNCOMPARED_REASONS.includes(event.reasonCode) && typeof event.reason === 'string' && event.reason.trim() !== '')
    .map(event => event.callId))
  const plain = calls.filter(call => call.compares === undefined)
  const reviewed = plain.find(call => typeof call.treeSha === 'string')?.treeSha
  const onReviewed = call => call.treeSha === undefined || call.treeSha === reviewed
  const lastOfScope = new Map()
  for (const call of plain) if (onReviewed(call)) lastOfScope.set(`${call.name}\u0000${call.command ?? ''}`, call)
  const open = []
  for (const failed of lastOfScope.values()) {
    if (failed.exit === 0 || failed.exit === undefined || excused.has(failed.callId)) continue
    const aimed = calls.filter(call => call.compares === failed.callId && call.name === failed.name)
    const usable = aimed.filter(call => typeof call.treeSha === 'string' && typeof call.exit === 'number' && TOOL_COMPARISON_TREES.includes(call.tree))
    const on = tree => usable.filter(call => call.tree === tree)
    if (on('merge-base').length || on('base-tip').length || on('merged').some(call => call.exit === 0)) continue
    const unreadable = aimed.filter(call => !usable.includes(call)).map(call => call.callId)
    const unlinked = plain.filter(call => call.name === failed.name && !onReviewed(call)).map(call => call.callId)
    open.push({
      name: failed.name, callId: failed.callId, exit: failed.exit,
      ...(failed.command ? { command: failed.command } : {}),
      ...(failed.log ? { log: failed.log } : {}),
      need: on('merged').length ? 'base-tip' : 'compare',
      ...(usable.length ? { comparisons: usable.map(call => ({ callId: call.callId, tree: call.tree, exit: call.exit })) } : {}),
      ...(unreadable.length ? { unreadable } : {}),
      ...(unlinked.length ? { unlinked } : {}),
    })
  }
  return open
}

/** 시작한 도구 호출 가운데 `--wait --out` 결과에 들지 않은 것(기존 구현 검색은 도구가 아니므로 뺀다). */
export function toolCallsNotCollected(events, toolResults) {
  const collected = new Set([...(toolResults?.done ?? []), ...(toolResults?.lost ?? [])].map(call => call?.callId).filter(Boolean))
  return events
    .filter(event => (event?.phase === 'tool.start' || event?.phase === 'tool.queued') && event.name !== 'reuse-search')
    .map(event => event.callId ?? event.name)
    .filter((id, at, all) => all.indexOf(id) === at && !collected.has(id))
}

/**
 * 돌지 않은 호출(`callId`)을 대신한 것 — 그 뒤에 같은 이름(양쪽에 명령이 있으면 같은 명령)으로 띄운 다른 호출의 `callId`,
 * 또는 그 뒤에 그 도구를 돌리지 않기로 한 기록(`tool.skipped`)이면 `'skipped'`. 없으면 null.
 */
export function replacementOf(events, callId) {
  const at = events.findIndex(event => (event?.phase === 'tool.start' || event?.phase === 'tool.queued') && event.callId === callId)
  if (at === -1) return null
  const original = events[at]
  for (const event of events.slice(at + 1)) {
    if (event?.name !== original.name) continue
    if (event.phase === 'tool.skipped') return 'skipped'
    if ((event.phase !== 'tool.start' && event.phase !== 'tool.queued') || typeof event.callId !== 'string' || event.callId === callId) continue
    if (event.compares !== original.compares) continue
    if (original.command !== undefined && event.command !== undefined && event.command !== original.command) continue
    return event.callId
  }
  return null
}

/** `--wait`가 `lost`로 낸 호출 가운데 다시 돌리지도, 돌리지 않는 이유를 남기지도 않은 것. */
export function lostToolsNotRerun(events, toolResults) {
  return (toolResults?.lost ?? [])
    .filter(call => typeof call?.callId === 'string' && call.name !== 'reuse-search' && replacementOf(events, call.callId) === null)
    .map(call => {
      const launched = events.find(event => event?.callId === call.callId && typeof event.command === 'string')
      const command = launched?.command
      return { name: call.name, callId: call.callId, ...(command ? { command } : {}), ...(launched?.packageRoot ? { packageRoot: launched.packageRoot } : {}), ...(call.reason ? { reason: call.reason } : {}) }
    })
}

/**
 * 시작했는데 끝이 없는 도구(기존 구현 검색은 도구가 아니므로 뺀다).
 *
 * `--wait`가 사라졌다고 판정한 호출(`toolResults.lost`)은 도는 것으로 세지 않는다. 그 호출의 끝은 오지 않고, 다시 돌린
 * 호출에는 새 `callId`가 붙는다 — 같은 `callId`의 끝만 기다리면 다시 돌려 성공해도 이 단계가 끝나지 않는다(PR #119 리뷰).
 */
export function toolsRunning(events, toolResults = null) {
  const gone = new Set((toolResults?.lost ?? []).map(call => call?.callId).filter(Boolean))
  const open = new Map()
  for (const event of events) {
    if (event?.name === 'reuse-search') continue
    if (event?.phase === 'tool.start' || event?.phase === 'tool.queued') open.set(event.callId ?? event.name, event.name)
    if (event?.phase === 'tool.done') open.delete(event.callId ?? event.name)
  }
  for (const id of gone) open.delete(id)
  return [...new Set(open.values())]
}
