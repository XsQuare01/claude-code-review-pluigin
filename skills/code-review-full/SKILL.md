---
name: code-review-full
description: Use when the user invokes /code-review-full or asks for a full code review orchestrator that combines general, props, math, and exception review coverage while preserving existing review modes.
---

# 전체 코드 리뷰 오케스트레이터

일반(번호 모듈) · Props · 수학 · 예외 · (선택) 정확성 패스를 모두 돌리는 전체 리뷰다. `code-review`, `code-review-props`, `code-review-math`, `code-review-exception`은 그대로 따로 쓸 수 있다.

## 공통 계약

모듈 탐색, 적용 조건, 범위, 제외 경로, 실행 안전, 리포트 저장, 실행 타임라인(C-9), 실패 보고의 정본은 `$RULES_DIR/workflow-contract.md`다. **오케스트레이터는 이 문서를 읽지 않는다** — 필요한 부분은 스크립트가 지키고, 단계 지시 파일과 리뷰어 프롬프트에 이미 들어 있다. 읽으면 그 분량이 이후 모든 호출에 다시 실린다.

`RULES_DIR`은 C-1의 순서로, 있는 첫 디렉터리다. ① 플러그인의 `review-rules/` — `${CLAUDE_PLUGIN_ROOT}/review-rules/`이고, 변수가 없는 호스트에서는 이 스킬의 Base directory에서 두 단계 위가 같은 자리다 ② `./review-rules/` ③ 홈 폴더 `.claude` 아래의 `review-rules/`. 고른 경로를 리포트에 적는다. 이 스킬은 아래 차이만 선언한다.

| 항목 | 이 워크플로우 |
|------|---------------|
| `workflow-name` | `full` |
| 모듈 집합 | 적용 대상 numbered non-00 + props + math + exception (+ correctness — `--correctness on`일 때만) |
| 분할 방식 | 모듈별 sub-agent, in-flight 최대 4개 — 무엇을 띄울지는 작업 대장(`review-tasks.mjs`, C-12)이 정한다 |
| 완료 판정 | 적용 대상 모듈 전부 수집 성공. 하나라도 실패하면 `FAILED orchestration` |
| 교차검증 | 1차 수집 뒤 선별 반박 패스(`--verify selective`), 삭제는 `rollout-shadow` — `active-deletion`은 사람이 잰 승인 파일이 있어야 켜진다 |
| 선택 패스 | `--correctness on`이면 정확성 패스(`correctness.md`, `CR-{n}`)를 더 띄운다. 기본은 꺼짐 |
| 이전 리뷰와 비교 | `--previous <스냅숏>`이면 이번 지적을 이전 지적과 잇고 재확인한다(C-13) |

## 오케스트레이터가 하는 일

**리뷰하지 않는다.** 오케스트레이터는 스크립트를 부르고, 리뷰어를 띄우고, 돌아온 응답을 그대로 넘기고, 리포트의 몇 칸(리뷰 기준 · 판정 · 요약 · 도구 실행 결과 · 미해결)을 쓴다. 지적 · 검증 판정 · 종합 결과를 직접 쓰지 않고, 수치를 손으로 세지 않는다 — 수치는 스크립트 출력에서 옮긴다.

### 다음 할 일은 `review-flow.mjs next`가 정한다

절차를 이 문서에서 기억으로 따라가지 않는다. 실행 기록(`.timing/<리포트 이름>.jsonl`)이 어디까지 했는지 알고 있고, 이 스크립트가 그 기록에서 지금 단계와 그 단계의 명령을 낸다.

```bash
node "$RULES_DIR/../scripts/review-flow.mjs" next --dir "$REPORT_DIR" --run "$REPORT_BASENAME"
```

출력은 JSON 하나다.

- `step` — 지금 단계. `done` — 끝난 단계
- `instructions` — 이 단계의 지시 파일. **`step`이 바뀌어 이 경로가 달라졌을 때 Read로 한 번 읽는다.** 같은 단계에서 다시 부를 때는 다시 읽지 않는다. 문맥이 압축된 뒤에는 다시 읽는다
- `do` — 할 일. `kind: shell`은 그대로 돌릴 명령(`argv`가 인자 배열, `command`가 셸 문자열, `<…>` 자리는 채운다). `kind: judge`는 판단해서 쓸 것(`what`), 쓸 자리(`writeTo`), 재료(`materials`)
- `then` — 그다음. 대개 `do`를 끝내고 `next`를 다시 부르라는 것이다

**반복은 이것뿐이다: `next`를 부르고, `instructions`를 (바뀌었으면) 읽고, `do`를 하고, 다시 `next`를 부른다.** `step`이 `finished`면 사용자에게 리포트 경로와 판정을 알리고 끝낸다.

- **스크립트가 거부하면 그 메시지대로 고친다.** 스크립트 소스 · README · 계약 문서를 읽어 우회하지 않는다. 메시지로 다음 행동을 정할 수 없으면 그 메시지를 사용자에게 그대로 보이고 멈춘다
- **기록을 손으로 채우지 않는다.** `module.*` · `dispatch.*` · `crossverify.*` · `tool.*` · `reuse.*`는 스크립트가 남긴다. `next`가 시키지 않은 줄을 `review-timeline.mjs`로 남기지 않는다
- **깨어날 때마다** — 작업 완료 알림, 사용자 메시지, 문맥 압축 뒤, 같은 실행에서 이 스킬을 다시 불렀을 때 — `next`부터 부른다. 다른 세션에서 같은 실행을 이어 가면 `review-tasks.mjs resume --repo <대상 저장소> --dir … --run …`부터 부른다
- 리뷰를 시작하기 전 `$REPORT_DIR`와 `$REPORT_BASENAME`은 첫 `next`(`step: preflight`)의 지시대로 정한다. 그 뒤로는 같은 값을 쓴다
- 명령은 **리뷰 대상 저장소 폴더에서** 돌린다. 스냅숏 · 검색 · 도구가 지금 폴더를 대상 저장소로 읽는다

## 리뷰어를 띄우는 법

**모든 리뷰어는 `subagent_type=react-code-review-plugin:rule-module-reviewer`로 띄운다** — 번호 모듈 · 특수 패스 · 정확성 패스 · 검증자 · 종합 모두. 이 에이전트는 `Read` · `Grep` · `Glob`만 가진다(C-6). `general`이나 셸을 가진 에이전트(`correctness-reviewer` 등)로 띄우지 않는다.

**스킬은 싣지 않는다(`load_skills=[]`).** 이 스킬이 띄우는 sub-agent 전부가 그렇다. 이 스킬은 오케스트레이터의 지시다 — 실으면 `Skills not found`로 바로 실패한다.

```
task(
  subagent_type="react-code-review-plugin:rule-module-reviewer",
  load_skills=[],
  run_in_background=<작업별 완료 알림이 있는 호스트면 true, 없으면 false로 한 묶음을 함께 부른다>,
  description="<dispatch 항목의 label> review",
  prompt="<dispatch 항목의 prompt 경로>를 Read로 처음부터 끝까지 읽고 그 지시를 그대로 따르세요. 첫 줄에 적힌 줄 수까지 읽어야 끝입니다 — 한 번에 다 보이지 않으면 offset으로 이어 읽습니다. 이 파일이 이 작업의 지시 전부입니다."
)
```

- **프롬프트는 스크립트가 파일로 만든다.** 경로를 그대로 넘긴다. 내용을 요약하거나 다시 쓰지 않고, 배경이나 판단("테스트가 덮는다" 같은 것)을 덧붙이지 않는다
- **응답은 한 글자도 고치지 않고** 대장이 준 `resultPath`에 파일 쓰기 도구로 쓴다. 한 묶음을 다 썼으면 `review-tasks.mjs collect`를 한 번 부른다 — 묶음 전체를 받고 다음에 띄울 시도까지 낸다. 형식이 틀려 보여도 그대로 넘긴다 — 검사와 교정 프롬프트는 대장이 만든다

### 리뷰 에이전트가 없으면 멈춘다

작업 도구의 에이전트 목록에 `react-code-review-plugin:rule-module-reviewer`가 없거나, 띄운 작업이 알 수 없는 에이전트로 실패하거나, 런타임이 그 도구를 제한하지 못하면(어느 단계에서 알게 돼도 같다):

1. `node "$RULES_DIR/../scripts/review-tasks.mjs" cancel --all --reason agent-unavailable --dir "$REPORT_DIR" --run "$REPORT_BASENAME"`
2. **결과 파일 · 검증 판정 · 종합을 직접 쓰지 않는다.** 직접 리뷰하거나 `explore` · `general` · `build` 같은 다른 에이전트로 대신하지 않는다. `collect` · `done`에 직접 만든 결과를 넘기지 않는다
3. 받은 결과가 없으면 리포트를 쓰지 않고 `review-timeline.mjs --phase run.end --set verdict=not-reviewed`로 닫는다. 받은 결과가 있으면 `next`를 따라 부분 보고를 쓴다
4. 사용자에게 무엇을 띄울 수 없었는지와 확인할 곳(호스트의 플러그인 · 에이전트 설정)을 알린다

## 사용자가 멈추라고 하면

`review-tasks.mjs cancel --all --reason user --dir … --run …`을 부르고 `next`를 따른다 — 받은 결과까지로 부분 보고를 쓰고 `run.end`를 남긴다. 리뷰 도중 같은 폴더에서 커밋 · 브랜치 전환이 일어나도 범위를 바꾸지 않는다(C-10). 사용자의 답 없이 고른 것을 사용자의 결정처럼 적지 않는다.

## 언어

사용자가 다른 언어를 정하지 않으면 리포트와 지적은 한국어다. 다른 언어면 preflight에 `--language <코드>`를 준다.
