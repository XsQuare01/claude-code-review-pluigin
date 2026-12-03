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

/** 도구 셋 — 각각 돌린 기록(`tool.start`)이나 돌리지 않은 이유(`tool.skipped`)가 있어야 한다(C-6). */
export const TOOL_NAMES = ['lint', 'typecheck', 'test']

/**
 * 실패한 도구를 비교하지 않은 이유(`tool.uncompared`의 `reasonCode`) — 닫힌 목록. 시간이 걸린다는 것은 이유가 아니다.
 * - `untracked-only`: 실패한 자리가 모두 저장소가 추적하지 않는 파일이다
 * - `prep-stage`: 도구가 본체에 닿기 전 준비 단계(npm `pre*` 훅 · 코드 생성 · 의존성 확인)에서 멈췄다
 * - `rerun-passed`: 시간 초과로 실패한 파일만 다시 돌려 통과했다
 * - `no-comparison-tree`: 비교할 트리를 만들지 못했거나 그 트리의 의존성을 설치하지 못했다
 * - `user-request`: 사용자가 비교하지 말라고 했다
 */
export const TOOL_UNCOMPARED_REASONS = ['untracked-only', 'prep-stage', 'rerun-passed', 'no-comparison-tree', 'user-request']

/** 단계 순서. 앞 단계가 끝나지 않으면 뒤 단계를 내주지 않는다. */
export const STEP_IDS = [
  'preflight', 'intent', 'tools', 'plan-modules', 'reuse-register', 'reuse-plan', 'dispatch',
  'verify-prepare', 'verify', 'tally', 'synthesis', 'tools-wait', 'render', 'report', 'end', 'finished',
]

const quote = value => (/[\s"'$`&|<>()]/.test(value) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value))
/** 명령 하나 — 셸에 넘길 문자열과, 따옴표 문제를 피하고 싶을 때 쓸 인자 배열을 함께 낸다. */
const shell = (argv, note) => ({ kind: 'shell', argv, command: argv.map(quote).join(' '), ...(note ? { note } : {}) })
const judge = (what, writeTo, materials = []) => ({ kind: 'judge', what, ...(writeTo ? { writeTo } : {}), materials })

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
 * @param {{ packageRoots?: string[] } | null} ctx.scope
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
        null, ['사용자가 이번 요청에서 정한 곳 → CLAUDE.md·AGENTS.md의 문서 저장 위치 → ./review-reports/'])],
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

  const toolSeen = name => events.some(event => (event?.phase === 'tool.start' || event?.phase === 'tool.skipped') && event.name === name)
  const missingTools = TOOL_NAMES.filter(name => !toolSeen(name))
  if (missingTools.length) {
    const roots = ctx.scope?.packageRoots?.length ? ctx.scope.packageRoots : ['.']
    return result('tools', {
      missing: missingTools,
      packageRoots: roots,
      do: [
        ...missingTools.map(name => shell(
          [...node('review-tool.mjs', ...base, '--name', name, '--shell', '--detach', '--'), `<패키지 루트의 ${name} 명령>`],
          `패키지 루트(${roots.join(', ')})의 package.json에 ${name} 스크립트가 있으면 수정 옵션 없이 그 명령을 준다`)),
        ...missingTools.map(name => shell(
          node('review-timeline.mjs', ...base, '--phase', 'tool.skipped', '--set', `name=${name}`, '--set', 'reasonCode=<user-request|no-script|deps-missing|no-package-root>', '--set', 'reason=<확인한 내용>'),
          `${name}을 돌리지 않을 때만 — 이유는 닫힌 목록에서 고른다. 시간이 걸린다는 것은 이유가 아니다`)),
      ],
      then: '--detach로 띄우고 바로 review-flow.mjs next — 끝나기를 기다리지 않는다',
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
  const searchStarted = registered && events.some(event => event?.phase === 'reuse.start' && event.searchId === registered.searchId)
  // 작업별 완료 알림이 없는 호스트(OpenCode)는 첫 디스패치 전에 계획·검사·띄우기를 마친다. 있는 호스트는 첫 묶음을
  // 띄운 뒤 그동안 한다(C-6C).
  const planBeforeDispatch = ctx.ledger?.perTaskNotification !== true
  const reusePlanStep = () => result('reuse-plan', {
    searchId: registered.searchId,
    do: [
      judge('register가 낸 plan 자리에 계획을 쓴다 — planHeader를 머리로, files의 모든 파일에 fileDecisions 하나, 새 구현마다 targets', null,
        [join(dir, '.timing', `${run}.reuse-plan.json`)]),
      shell(node('review-reuse.mjs', 'check', ...base, '--search-id', registered.searchId, '--repo', '.'), 'ok:false면 problems대로 고쳐 다시 검사한다'),
      shell([...node('review-tool.mjs', ...base, '--detach', '--name', 'reuse-search', '--'), ...node('review-reuse.mjs', 'search', ...base, '--search-id', registered.searchId, '--out', join(dir, '.timing', `${run}.reuse-context.json`), '--repo', '.')],
        '띄우고 기다리지 않는다'),
    ],
    then: 'review-flow.mjs next',
  })
  if (registered && !searchStarted && (planBeforeDispatch || has('dispatch.start', segment))) return reusePlanStep()
  if (reusePlanned) done.push('reuse-register')

  const halted = ctx.ledger?.halted ?? null
  const moduleComplete = ctx.ledger?.module?.complete === true
  if (!halted && !(moduleComplete && has('dispatch.end', segment))) {
    return result('dispatch', {
      ...(moduleComplete ? { closing: true } : {}),
      do: [
        shell(node('review-tasks.mjs', 'next', '--stage', 'module', ...base, '--rules', rules ?? '<RULES_DIR>'),
          moduleComplete ? '모듈은 다 받았다 — 한 번 더 불러 dispatch.end를 남긴다' : 'dispatch 항목마다 prompt 파일 경로를 그대로 rule-module-reviewer에게 넘긴다(load_skills=[])'),
        ...(moduleComplete ? [] : [
          shell(node('review-tasks.mjs', 'bind', ...base, '--task', '<task>', '--attempt', '<attempt>', '--host-task', '<작업 ID>'), '띄운 작업마다'),
          shell(node('review-tasks.mjs', 'done', ...base, '--host-task', '<작업 ID>', '--status', 'ok'), '응답을 한 글자도 고치지 않고 resultPath에 쓴 뒤. 응답이 없는 실패만 --status failed --failure-class <클래스>'),
        ]),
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
        shell(node('review-tasks.mjs', 'bind', ...base, '--task', '<task>', '--attempt', '<attempt>', '--host-task', '<작업 ID>')),
        shell(node('review-tasks.mjs', 'done', ...base, '--host-task', '<작업 ID>', '--status', 'ok'), '응답을 고치지 않고 resultPath에 쓴 뒤'),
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
        judge('10-principles 종합을 rule-module-reviewer 하나로 띄운다 — 입력은 반박되지 않은 지적 전량과 10-principles.md·00-rule.md. 새 지적을 만들지 않는다',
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
  const running = toolsRunning(events)
  const uncollected = toolCallsNotCollected(events, ctx.toolResults)
  if (running.length || uncollected.length) {
    return result('tools-wait', {
      running,
      ...(uncollected.length ? { uncollected } : {}),
      do: [shell(node('review-tool.mjs', ...base, '--wait', '--out', join(dir, '.timing', `${run}.tools.json`)), '출력의 done · lost로 instructions대로 결과를 읽는다')],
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
      do: uncompared.flatMap(one => [
        judge(`${one.name}이 실패했다(종료 코드 ${one.exit ?? '없음'}). 이 변경이 만든 실패인지 가린다 — 결과의 failures가 가른 무리(inChange · outsideChange · untracked)와 로그를 보고, 비교할 트리에서 같은 도구를 다시 돌린다. 비교할 트리는 merge-base를 꺼낸 worktree이고, preflight가 「base 앞섬」이 같은 파일을 바꿨다고 했으면 지금 base에 리뷰한 HEAD를 합친 worktree다`,
          null, [one.log, join(dir, '.timing', `${run}.tools.json`)].filter(Boolean)),
        shell([...node('review-tool.mjs', ...base, '--repo', '<비교할 트리>', '--name', one.name, '--shell', '--'), `<처음과 같은 ${one.name} 명령>`],
          '끝나면 review-flow.mjs next가 결과를 다시 받게 한다. 두 결과를 리포트의 도구 실행 결과에 함께 적는다'),
        shell(node('review-timeline.mjs', ...base, '--phase', 'tool.uncompared', '--set', `name=${one.name}`, '--set', `reasonCode=<${TOOL_UNCOMPARED_REASONS.join('|')}>`, '--set', 'reason=<확인한 내용>'),
          '비교하지 않을 때만 — 이유는 닫힌 목록에서 고르고 리포트에 「baseline 미측정」과 같은 이유를 적는다. 시간이 걸린다는 것은 이유가 아니다'),
      ]),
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
        judge('report-template.md의 틀을 파일 쓰기 도구로 template.md에 쓴다 — {…} 칸(리뷰 기준·판정·요약·도구 실행 결과·미해결)만 채우고 {{plan}}·{{findings}}·{{synthesis}}·{{timeline}} 줄은 그대로',
          join(dir, '.timing', `${run}.template.md`), [join(rules ?? '', 'report-template.md')]),
        shell(node('assemble-report.mjs', ...base, '--template', join(dir, '.timing', `${run}.template.md`)), '거부하면 메시지대로 틀이나 조각을 고쳐 다시'),
        shell(node('review-timeline.mjs', ...base, '--phase', 'render.wrote', '--set', 'path=<assemble이 낸 path>', '--set', 'lines=<lines>')),
      ],
      then: 'review-flow.mjs next',
    })
  }
  done.push('report')

  return result('end', {
    do: [shell(node('review-timeline.mjs', ...base, '--phase', 'run.end', '--set', 'verdict=<partial|blocking|no-high-impact>'), '마지막 줄이다 — 뒤에 아무것도 덧붙이지 않는다')],
    then: '사용자에게 리포트 경로와 판정을 알린다',
  })
}

/**
 * 실패했는데 비교하지 않은 도구.
 *
 * 도구(`lint` · `typecheck` · `test`)마다 처음 돌린 트리를 리뷰한 트리로 본다. 그 트리에서의 마지막 호출이 0이 아닌
 * 코드로 끝났으면 실패다(시간 초과 · 신호로 끝나 코드가 없는 것 포함). 실패는 둘 중 하나로 풀린다.
 *   - 같은 이름을 다른 트리(`treeSha`가 다르다)에서 돌린 결과가 있다 — baseline이나 base를 합친 트리
 *   - 비교하지 않은 이유를 `tool.uncompared`로 남겼다(`reasonCode`가 닫힌 목록의 값일 때만)
 * `test-rerun`처럼 이름이 다른 호출은 도구로 세지 않는다(C-6).
 */
export function failedToolsNotCompared(events, toolResults) {
  const calls = (toolResults?.done ?? []).filter(call => TOOL_NAMES.includes(call?.name))
  // 목록에 없는 이유(예: 시간이 걸린다)는 기록 스크립트가 경고만 하고 남긴다 — 여기서는 이유로 치지 않는다
  const excused = new Set(events.filter(event => event?.phase === 'tool.uncompared' && TOOL_UNCOMPARED_REASONS.includes(event.reasonCode)).map(event => event.name))
  const open = []
  for (const name of TOOL_NAMES) {
    const mine = calls.filter(call => call.name === name)
    if (!mine.length || excused.has(name)) continue
    const reviewed = mine[0].treeSha
    const last = mine.filter(call => call.treeSha === reviewed).at(-1)
    if (last.exit === 0 || last.exit === undefined) continue
    if (mine.some(call => call.treeSha !== reviewed)) continue
    open.push({ name, callId: last.callId, exit: last.exit, ...(last.log ? { log: last.log } : {}) })
  }
  return open
}

/** 시작한 도구 호출 가운데 `--wait --out` 결과에 들지 않은 것(기존 구현 검색은 도구가 아니므로 뺀다). */
export function toolCallsNotCollected(events, toolResults) {
  const collected = new Set([...(toolResults?.done ?? []), ...(toolResults?.lost ?? [])].map(call => call?.callId).filter(Boolean))
  return events
    .filter(event => event?.phase === 'tool.start' && event.name !== 'reuse-search')
    .filter(event => !collected.has(event.callId ?? event.name))
    .map(event => event.callId ?? event.name)
}

/** 시작했는데 끝이 없는 도구(기존 구현 검색은 도구가 아니므로 뺀다). */
export function toolsRunning(events) {
  const open = new Map()
  for (const event of events) {
    if (event?.name === 'reuse-search') continue
    if (event?.phase === 'tool.start') open.set(event.callId ?? event.name, event.name)
    if (event?.phase === 'tool.done') open.delete(event.callId ?? event.name)
  }
  return [...new Set(open.values())]
}
