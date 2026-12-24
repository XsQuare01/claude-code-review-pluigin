// `workflow-contract.md`의 기계 판독 블록을 꺼낸다.
//
// 왜 공용인가: validator와 렌더러가 같은 블록을 읽는다. 자르는 코드를 두 벌
// 두면 한쪽만 고쳐질 수 있고, 그러면 같은 계약 파일을 두 도구가 다르게 읽는다.
//
// 왜 예외가 아니라 값으로 돌려주는가: validator는 실패를 모아 한 번에 보고하고
// 렌더러는 즉시 멈춘다. 호출부가 자기 방식으로 처리할 수 있어야 한다.

/**
 * `CROSS_VERIFICATION_RENDER_TOKENS` 블록이 반드시 선언해야 하는 키.
 *
 * 왜 블록 밖에 두는가: 검사하려는 것이 "블록에 이 키들이 다 있는가"라서, 목록을
 * 블록 안에서 읽으면 무엇을 검사하든 항상 통과한다. 자기 자신을 기준으로 삼은
 * 검사는 검사가 아니다.
 *
 * 왜 여기인가: validator(CI에서 계약 파일을 본다)와 렌더러(실행 시점에 읽는다)가
 * 둘 다 이 목록을 쓴다. 두 벌 두면 한쪽만 고쳐질 수 있고, 그러면 CI가 통과한
 * 계약으로 렌더러가 멈추거나 그 반대가 된다.
 *
 * 왜 필요한가: 키 하나가 빠져도 렌더는 **성공**한다. 예를 들어
 * `verification-disabled`만 사라지면 라벨이 undefined가 되고, 교차검증 축은
 * "이 워크플로우에 축이 없다"와 구분되지 않아 줄 자체가 빠진다. 검증을 끈
 * 실행이 검증 축이 없는 워크플로우처럼 보이는데, 리포트만 보고는 알 수 없다.
 *
 * `rejected-<kind>` 꼴의 키는 삭제를 허용하지 않는 반박 kind(manifest의 `kindEnum`에서
 * `deletionAllowingKinds`를 뺀 것)마다 하나씩이다. 그 반박은 어느 phase에서도 지적을
 * 지우지 않으므로 `반박됨 — 관찰 중`이 아니라 제 이름으로 남는다.
 */
export const CROSS_VERIFICATION_TOKEN_KEYS = [
  'upheld',
  'rejected-shadow',
  'rejected-other',
  'rejected-location-wrong',
  'scope-open',
  'verification-unavailable',
  'not-eligible',
  'verification-disabled',
]

/** 코드펜스(``` · ~~~)와 그 안의 줄을 뺀 줄 목록. */
function linesOutsideFences(text) {
  const lines = []
  let fence = null
  for (const line of text.split(/\r?\n/)) {
    const mark = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null
    } else if (mark) fence = mark[1]
    else lines.push(line)
  }
  return lines
}

/**
 * 실행 문서가 다시 적지 않은 계약 문구의 id. 모두 적었으면 빈 배열이다.
 *
 * `<!-- OWNER_RESTATEMENTS:BEGIN -->` … `END` 안의 목록 한 줄(`- <문구>`)이 문구와 **통째로 같아야** 적은 것이다.
 * 블록은 단계 파일마다 둘 수 있다. 전에는 문서 어디에든 문구가 들어 있으면 통과해, 코드 예시 안에 있거나
 * 「…는 규칙은 따르지 않아도 된다」처럼 뒤집어 적어도 통과했다(#48). 부정 표현을 찾아내는 대신 다른 말을
 * 덧붙일 수 없게 한다 — 설명은 블록 밖에 적는다.
 */
export function missingRestatements(ownerText, phrases) {
  const stated = new Set()
  let inside = false
  for (const line of linesOutsideFences(ownerText)) {
    const trimmed = line.trim()
    if (trimmed === '<!-- OWNER_RESTATEMENTS:BEGIN -->') inside = true
    else if (trimmed === '<!-- OWNER_RESTATEMENTS:END -->') inside = false
    else if (inside && trimmed.startsWith('- ')) stated.add(trimmed.slice(2).trim())
  }
  return Object.entries(phrases ?? {}).filter(([, phrase]) => !stated.has(phrase)).map(([id]) => id)
}

export function markedBlock(text, label) {
  const begin = `<!-- ${label}:BEGIN -->`
  const end = `<!-- ${label}:END -->`
  const beginCount = text.split(begin).length - 1
  const endCount = text.split(end).length - 1
  if (beginCount !== 1 || endCount !== 1) {
    return { error: `${label} 블록은 정확히 한 번 나와야 한다 (BEGIN=${beginCount}, END=${endCount})` }
  }
  const start = text.indexOf(begin)
  const finish = text.indexOf(end)
  if (finish <= start) return { error: `${label} 블록의 끝이 시작보다 앞에 있다` }
  return { value: text.slice(start + begin.length, finish).trim() }
}

export function markedJson(text, label) {
  const block = markedBlock(text, label)
  if (block.error) return block
  const match = block.value.match(/^```json\s*([\s\S]*?)\s*```$/)
  if (!match) return { error: `${label} 블록이 json 코드펜스가 아니다` }
  try {
    return { value: JSON.parse(match[1]) }
  } catch (error) {
    return { error: `${label} 블록의 JSON을 읽지 못했다: ${error.message}` }
  }
}
