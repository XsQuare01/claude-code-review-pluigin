---
name: code-review
description: Use when the user asks to review code, invokes /code-review, before merging branches, or after completing a feature. Runs a bounded default modular code review pass; use /code-review-full for exhaustive multi-pass coverage.
---

# Multi-Pass Code Review

React 전용 모듈러 코드 리뷰 시스템. 리뷰 규칙 폴더에서 **숫자 prefix가 붙은 `.md` 파일 전체**를 리뷰 모듈로 사용한다. 기본 `/code-review`는 안전한 bounded 전략으로 단일 통합 리뷰 pass를 수행한다. 상세하고 exhaustive한 모듈별 multi-pass coverage가 필요하면 `/code-review-full`을 사용한다.

`00-rule.md`는 모든 리뷰 모듈보다 먼저 읽고 우선 적용하는 최상위 공통 규칙이다. 개별 모듈과 충돌하면 `00-rule.md` 기준을 따른다.

## 공통 계약

`RULES_DIR` 해석, 모듈 탐색, 적용 조건 판정, 범위 결정, 제외 경로, 실행 안전, 리포트 저장, 실행 타임라인(C-9), 실패 보고는 **`$RULES_DIR/workflow-contract.md`** 를 따른다. 이 문서는 그 계약을 복제하지 않고, 아래 "이 워크플로우의 차이"만 선언한다.

리뷰를 시작하기 전에 `workflow-contract.md`에서 이 워크플로우에 필요한 orchestration/public report skeleton만 확인한다. legacy workflow이므로 effective reviewer prompt에는 structured manifest나 structured producer instruction을 주입하지 않는다.

### 이 워크플로우의 차이

| 항목 | 이 워크플로우 |
|------|---------------|
| `workflow-name` | `default` |
| 모듈 집합 | numbered non-00 전체 (`--module` 필터 적용 가능) |
| 분할 방식 | 단일 통합 bounded pass (모듈별 fan-out 없음) |
| 출력 밀도 | 발견된 위반 전부 |

이 워크플로우는 **legacy producer workflow**다. `workflow-contract.md`의 ownership matrix에서 legacy로 유지되며, C-6A의 structured lifecycle은 여기 적용하지 않는다. 기존 producer 계약을 유지한다.

## 실행 절차

### Step 1: Diff 범위 결정

`workflow-contract.md` C-4를 따른다. 기준은 스크립트로 정한다 — `node "$RULES_DIR/../scripts/review-base.mjs" --repo .`(사용자가 범위를 정했으면 `--base <그 base>`)가 낸 `mergeBase`를 `$MERGE_BASE`로, `line`을 리포트의 기준 줄로 쓴다. 지금 브랜치에 열린 PR이 있으면 그 PR의 base가 기준이다 — 다른 PR 위에 쌓은 PR이면 아래 PR의 브랜치이고, 그 위에 더한 변경만 리뷰한다. 종료 코드 2면(PR의 base를 이 저장소에서 찾을 수 없다) main으로 물러서지 않고 `git fetch origin <base>` 뒤 다시 돌리거나 사용자에게 범위를 묻는다. 결정된 범위로 아래를 확인한다.

```bash
git diff --stat $MERGE_BASE..HEAD
git diff $MERGE_BASE..HEAD
```

**diff는 여기서 오케스트레이터가 한 번만 수집한다.** 두 번째 명령의 출력 전체가 Step 4 producer 프롬프트의 `{DIFF}`가 된다. producer는 git을 돌리지 않는다 — 셸이 없는 에이전트로 띄우기 때문이다(Step 4, C-6). 삭제된 파일의 옛 내용도 이 diff의 `-` 줄에 들어 있어 따로 꺼낼 것이 없다. `/code-review-full`의 3a(3)과 같은 방식이다.

제외 경로는 C-5를 따른다. **범위는 스크립트로 가른다** — `node "$RULES_DIR/../scripts/review-scope.mjs" --repo . --merge-base $MERGE_BASE`의 `files`가 `{CHANGED_FILES}`, `excluded`가 테스트·mock, `outside`가 React 규칙이 다루지 않는 언어(검토 안 함)다. 다시 세지 않는다. `line`은 `리뷰 기준`에 그대로 옮기고(검토 안 함이 지적 없음으로 읽히지 않게), `packageRoots`는 프로필을 판정할 폴더다(C-3). 변경이 있는데 `files`가 비면(전부 테스트·mock이거나 검토 안 함) 리뷰어를 띄우지 않고 리포트도 쓰지 않는다 — `line`을 사용자에게 알리고 끝낸다(C-5). 제외·검토 안 함은 `{CHANGED_FILES}`와 지적 범위에서만 빼고, `{DIFF}`에는 그 변경까지 그대로 담는다 — 지적 대상에서 빠질 뿐 영향 범위를 읽는 증거에서 빠지지 않는다(C-5, `00-rule.md` 00-3).

### Step 2: Lint 확인 (read-only)

`00-rule.md` 00-9 실행 안전 계약을 따른다. **자동 수정은 실행하지 않는다.**

- `package.json`, lint config, CI/workflow 파일에서 실제 lint 명령을 찾는다
- lint를 **수정 옵션 없이** 실행한다 (`--fix`, `--write` 금지)
- 자동 수정으로 해결 가능한 항목은 실행하지 말고 개수와 성격만 기록해, 최종 리포트의 `## 도구 실행 결과` 섹션에 적는다
- lint가 이미 잡는 항목은 리뷰 지적으로 중복해서 나열하지 않고, 구조적 문제에 집중한다
- 사용자가 명시적으로 자동 수정을 요청한 경우에만 `lint:fix` 계열을 실행하고, 무엇을 고쳤는지 리포트에 남긴다

### Step 3: 리뷰 모듈 목록 확인

```bash
ls "$RULES_DIR"/[0-9]*.md
```

모듈 탐색과 `00-rule.md` 취급은 `workflow-contract.md` C-2를, 모듈별 적용 조건(FSD·Tailwind·RSC·SSR·React 버전 등) 판정은 C-3을 따른다. 전제가 성립하지 않는 모듈은 `SKIPPED`와 사유를 남기고, 조용히 빼지 않는다.

기본 `/code-review`는 numbered non-00 모듈을 **하나의 통합 bounded pass**로 평가한다 (모듈별 fan-out은 `/code-review-full`).

#### `--module` 필터

`--module` 인자가 주어지면 위에서 나열한 모듈 중 **선택된 것만** 리뷰 대상으로 삼는다. 인자가 없으면 non-00 모듈 전체를 사용한다.

**토큰 매핑**: 각 모듈 파일 `NN-slug.md`는 세 가지 토큰으로 지정할 수 있다. 매핑은 파일명에서 그때그때 유도하며, 목록을 하드코딩하지 않는다.

| 토큰 형태 | 예시 | 대상 |
|-----------|------|------|
| 번호 | `03` | `03-react-rules.md` |
| slug | `react-rules` | `03-react-rules.md` |
| slug 접두 일치 (유일할 때) | `react` | `03-react-rules.md` |
| 전체 이름 | `03-react-rules` | `03-react-rules.md` |

- 구분자는 쉼표이며 공백은 무시한다: `--module fsd, type` == `--module fsd,type`
- 대소문자를 구분하지 않는다
- `.md` 확장자를 붙여도 받아들인다

**해석 실패 처리** — 리뷰를 임의로 진행하지 않고 중단한 뒤 사용자에게 알린다.

- 어느 모듈과도 매칭되지 않는 토큰: 그 토큰을 명시하고, 사용 가능한 모듈 목록(번호 + slug)을 함께 출력한다
- 접두 일치가 여러 모듈에 걸리는 토큰(예: 모듈이 늘어 `perf`가 둘 이상에 맞는 경우): 후보를 나열하고 더 구체적인 토큰을 요청한다
- `00`을 지정한 경우: `00-rule.md`는 공통 규칙이라 항상 적용된다고 알리고, 나머지 선택으로 진행한다. 선택이 `00` 뿐이면 공통 규칙만 검토하는 pass인지 되묻는다
- 결과 선택이 비면 전체 리뷰로 조용히 넘어가지 않는다

**선택 결과 반영**

- Step 4의 `{MODULE_RULES_CONTENT}`에는 **선택된 모듈만** 넣는다
- `00-rule.md` 공통 규칙은 선택과 무관하게 항상 포함한다
- 최종 리포트 헤더의 `리뷰 모듈` 개수와 요약 표에는 선택된 모듈만 나열하고, 필터가 적용됐다는 사실과 선택 목록을 리포트 상단에 명시한다. 검토하지 않은 모듈을 "✅ 통과"로 표시하지 않는다

### Step 4: 안전한 bounded Sub-Agent Dispatch

기본 `/code-review`는 **단일 통합 리뷰**를 수행한다. Step 3에서 선택된 non-00 리뷰 모듈(필터가 없으면 전체)과 `00-rule.md` 공통 규칙을 하나의 sub-agent prompt에 포함하고, `run_in_background=false`로 즉시 실행한다. 이 bounded 기본 경로는 agent 폭증과 timeout 위험을 줄이기 위한 safe default이다.

상세하고 exhaustive한 모듈별 multi-pass coverage가 필요하면 기본 `/code-review`를 확장하지 말고 `/code-review-full`을 사용한다.

**producer는 `subagent_type="react-code-review-plugin:rule-module-reviewer"`로 띄운다(C-6).** 이 에이전트는 `Read`·`Grep`·`Glob`만 가진다 — 쓰기 도구도 셸도 없어서, 프롬프트에 읽기 전용이라고 적는 것과 달리 **실제로 고칠 수 없다.** `general` 같은 만능 에이전트나 셸을 가진 `correctness-reviewer`로 띄우지 않는다. **리뷰 에이전트가 없으면 멈춘다(C-6).** 호스트에 이 에이전트가 없거나(작업 도구의 에이전트 목록에 없다, 띄우면 알 수 없는 에이전트로 실패한다) 런타임이 그 도구를 제한하지 못하면 리뷰하지 않는다 — 오케스트레이터가 직접 리뷰하거나 다른 에이전트(`explore`·`general`·`build` 등)로 대신하지 않고, 결과를 직접 쓰지 않는다. 리포트를 쓰지 않고, 무엇을 띄울 수 없었는지와 확인할 곳(호스트의 플러그인·에이전트 설정)을 사용자에게 알린다. 리뷰하지 않은 실행의 리포트는 지적 없음으로 읽힌다.

```
task(
  subagent_type="react-code-review-plugin:rule-module-reviewer",
  load_skills=[],
  run_in_background=false,
  description="Code Review (bounded consolidated pass)",
  prompt="아래 지시에 따라 코드 리뷰를 수행하세요.

## 리뷰 대상
- 기준: {MERGE_BASE}
- 대상: HEAD
- 변경 파일: {CHANGED_FILES}
- 제외 파일(지적하지 않을 경로): `__test__/**`, `__tests__/**`, `*.test.*`, `*.spec.*`, `__mocks__/**`, `mock/**`, `mocks/**`, `*.mock.*`, 테스트/목 전용 fixture/mock data
- 검토 안 함(지적하지 않을 경로 — React 규칙이 다루지 않는 언어): {OUTSIDE_FILES — `review-scope.mjs`의 `outside`. 다른 언어 앱(`otherApps`) 아래 파일은 `<root>/**`로 줄여 적는다. 없으면 `없음`}

## Diff
{DIFF — Step 1에서 오케스트레이터가 수집한 git diff {MERGE_BASE}..HEAD 본문 전체. 테스트·검토 안 함 파일 변경 포함}

## 리뷰 수행 방법
1. 위 `## Diff`가 리뷰 대상의 전부입니다. git을 직접 실행하지 마세요 — diff는 오케스트레이터가 이미 수집했고, 삭제된 파일의 옛 내용도 그 diff의 `-` 줄에 있습니다
2. diff만으로 판단이 서지 않을 때만 그 diff가 가리키는 파일을 Read로 더 읽으세요. 변경 파일 전체를 습관적으로 다시 읽지 마세요
3. `00-rule.md` 공통 규칙을 모든 모듈보다 우선 적용하세요
4. 아래 numbered non-00 리뷰 모듈들을 모듈 순서대로 검토하세요
5. 아래 리뷰 규칙에 따라 위반 사항을 찾으세요
6. 위반이 없는 규칙은 출력하지 마세요
7. 동작 여부만 보지 말고, 문제 정의·의도·선택 근거·장기 변경 비용까지 함께 검토하세요
8. 파일 전체를 읽더라도 **지적은 diff에 포함된 변경 라인** 또는 그 변경 때문에 직접 깨진 **인접 라인/구조**로 제한하세요. diff가 삭제하거나 바꾼 export·함수·타입·상수·prop을 diff 밖 코드가 아직 참조하면, 그 참조는 이 변경 때문에 깨진 구조입니다(20-3, 아래 금지 사항의 예외)
9. 제외 파일과 검토 안 함 파일의 diff는 지적하지 말고, production 변경의 영향 범위를 읽는 증거로만 쓰세요 — 다른 언어 앱의 변경 때문에 React 코드가 깨지면 위치는 React 쪽 줄입니다

## 공통 리뷰 규칙
{COMMON_RULES_CONTENT — 00-rule.md 전체 내용}

## 모듈 리뷰 규칙
{MODULE_RULES_CONTENT — Step 3에서 선택된 non-00 모듈 .md 파일 전체 내용, 모듈 순서 유지}

00-rule.md와 모듈 규칙이 충돌하면 00-rule.md를 우선 적용하세요.
규칙 ID는 `00-rule.md` 00-2 표기 규칙을 그대로 따르세요. 숫자 모듈은 파일 prefix와 동일한 `{파일번호}-{규칙번호}` 형식(`01-3`, `03-1`, `19-2`, `20-4`), 개발 원칙은 `10-{원칙 약어}`(`10-SSOT`) 형식입니다. 이 pass에서는 `EX-`, `P-`, `A-`, `C-` 계열 ID를 사용하지 마세요 — 해당 모듈은 여기서 로드되지 않습니다.

## 출력 형식
위반 사항만 아래 형식으로 출력하세요. 위반이 없으면 '위반 없음'만 출력.
사용자가 다른 언어를 명시하지 않은 한 모든 리뷰 결과/코멘트/리포트는 한국어로 작성하세요.
가능하면 각 이슈는 **문제 → 현재 선택 → 왜 부족한지**가 드러나게 쓰세요.

### [모듈명]

| 심각도 | 규칙 | 위치 | 이슈 | 개선 제안 |
|----------|------|------|------|----------|
| 🔴/🟡/🔵 | 규칙번호 | 파일:라인 | 구체적 위반(문제/현재 선택/부족한 이유 포함) | 수정 방향 |

- 위치는 **해당 파일을 읽어 확인한 변경 후 줄 번호**를 적고, 그 줄의 코드를 한 줄 인용하세요. diff hunk 헤더(`@@`)에서 계산한 번호는 어긋납니다. 확인이 안 되면 번호를 추측하지 말고 `위치 미확인`으로 적으세요 (`00-rule.md` 00-10)
- 리포트의 섹션 이름·순서·헤딩 레벨은 `workflow-contract.md` C-7 **문서 골격**을 따르세요. 골격 표에 없는 섹션을 새로 만들지 마세요

표를 낸 **뒤에** 위치 목록을 아래 블록으로 함께 내세요. 표가 주 출력이고 이 블록은 부속입니다 — 표를 줄이거나 바꾸지 마세요.

```
<!-- REVIEW_LOCATIONS:BEGIN -->
[
  {"ruleId": "03-1", "path": "src/hooks/use-camera.ts", "line": 42, "quote": "if (pending) return"}
]
<!-- REVIEW_LOCATIONS:END -->
```

- 표에 적은 각 지적마다 한 행씩, 네 필드만 담습니다. 본문·개선 제안·등급은 넣지 마세요 — 이미 표에 있습니다
- `quote`는 그 줄의 코드를 **그대로** 적습니다. 표의 인용과 같은 값입니다
- 위치를 확인하지 못한 지적은 **행을 넣지 마세요.** 추측한 줄 번호를 넣는 것보다 빠뜨리는 편이 낫습니다
- 이 블록을 내지 못하겠으면 **생략하세요.** 생략은 실패가 아닙니다

## 금지 사항
- diff에 포함되지 않은 기존 코드를 지적하지 마세요
  - **예외 — 삭제·변경된 심볼의 남은 참조(00-3, 20-3)**: diff가 export·함수·타입·상수·prop을 삭제하거나 이름·시그니처를 바꿨는데 diff 밖 코드가 아직 그것을 참조하면, 그 참조 위치를 지적의 근거나 위치로 인용할 수 있습니다. 결함의 원인은 diff 안의 변경이고, diff 밖 코드의 다른 문제를 지적하는 것이 아닙니다
  - 이 확인은 targeted reference check로 한정합니다 — 삭제·변경된 심볼 이름을 Grep으로 찾고, 찾은 호출부만 읽습니다. 저장소 전체를 리뷰하지 않고, 무엇을 어디까지 찾았는지 지적에 적습니다(00-11)
- 파일 전체를 읽었다는 이유로 리뷰 범위를 파일 전체로 넓히지 마세요
- 제외 파일(`__test__`, `__tests__`, test/spec 파일, mock/mocks/fixture 전용 파일)은 리뷰 이슈로 지적하지 마세요
- 추측으로 지적하지 마세요 — 실제 코드를 읽고 확인하세요
- 위반이 아닌 것을 억지로 찾지 마세요"
)
```

**중요**: 기본 `/code-review`는 bounded 단일 통합 pass로 완료한다. bounded pass가 실패하거나 timeout되면 완료로 표시하지 말고, 어떤 범위가 성공/실패/미확인인지 최종 리포트에 정직하게 기록한다.

### Step 5: 결과 수집 및 위치 대조

bounded pass 완료 후:

1. sub-agent 결과를 확인한다
2. 아래 위치 대조를 **반드시** 수행한다. `REVIEW_LOCATIONS` 블록이 없으면 부르지 않고 `대조 미실행`으로 적는다
3. 결과를 derived severity 순서로 병합: 🔴 → 🟡 → 🔵
4. 같은 severity 내에서는 모듈 순서대로 정렬
5. 위반 없는 모듈은 최하단에 "✅ 통과" 로 요약

**위치 대조** — 블록 내용을 그대로 파이프한다. 변환하지 않는다.

```bash
echo '{"locations": <REVIEW_LOCATIONS 블록 내용>}'   | node "$RULES_DIR/../scripts/prepare-verification.mjs" --merge-base "$MERGE_BASE" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --locations-only
```

- light form은 `ruleId`·경로·줄·인용만 담아 셸에 실어도 대체로 견딘다. 그래도 깨지면 payload를 파일에 쓰고 `--input <경로>`로 넘긴다 — `full`이 그 이유로 파일 경유를 기본으로 쓴다
- `--locations-only`를 반드시 붙인다. 이 워크플로우에는 반박 패스가 없다
- `location-mismatch`와 `location-unresolvable`인 지적은 **표에서 지우지 않는다.** 위치만 `위치 미확인`으로 바꾸고 사유를 단다 (`00-rule.md` 00-10). 줄 번호가 틀렸다는 것이 지적이 틀렸다는 뜻은 아니다
- **출력의 `check.line`을 `실행 계획`에 그대로 옮긴다.** 직접 세거나 다시 쓰지 않는다. 형식이 맞지 않아 대조하지 못한 행이 있으면 스크립트가 그 줄을 `대조 불완전`으로 쓴다(`check.status: location-check-incomplete`)
- 같은 행이 둘이면 스크립트가 하나로 합치고 그 수를 줄에 적는다 — 행 수가 줄었다고 `대조 미실행`으로 적지 않는다
- 스크립트는 저장소 밖 경로, `..`, `.git/**`을 읽지 않는다. 그런 경로는 `location-unresolvable`로 돌아온다

**대조를 못 한 경우** — 블록이 없거나, 스크립트를 찾지 못했거나, **스크립트가 0이 아닌 코드로 끝났거나**(깨진 JSON · 빠지거나 틀린 `--merge-base` 등 — stderr가 이유다), 출력을 JSON으로 읽지 못하면 **`대조 미실행 (<사유>)`으로 적고 넘어간다.**

- `대조 미실행`과 `대조 불완전`은 정상 완료가 아니다. 그 줄을 `미해결 / 후속 확인`에도 적는다
- 교정 재시도를 하지 않는다. 이 블록은 부속이고, 재시도는 통합 패스를 타임아웃으로 밀어넣은 원인 중 하나였다
- 지적은 전부 보존한다
- **완전한 위치 검증을 수행한 것처럼 서술하지 않는다**

### Step 6: 최종 리포트 출력

```markdown
# `{대상}` 코드 리뷰 리포트

## 리뷰 기준

> **기준**: {MERGE_BASE} | **대상**: HEAD | **리뷰 시각**: {TIMESTAMP}
> **변경 파일**: {N}개 | **리뷰 모듈**: {M}개
> **범위**: {`review-scope.mjs`의 `line` 그대로 — 예: 리뷰 대상 110개 · 테스트·mock 제외 25개 · 검토 안 함 96개 — React 규칙이 다루지 않는 언어: apps/backend(pyproject.toml) 94개 · 그 밖의 소스 2개}
> **모듈 필터**: {선택된 모듈 목록 — `--module`이 없으면 이 줄을 생략}

## 판정

머지 가능 여부와 차단 사유를 한두 줄로 요약한다.

## 실행 계획

선택된 모듈, `SKIPPED`/`UNKNOWN` 사유, bounded pass 성공/실패 상태를 적는다. 위치 대조 결과도 한 줄로 적는다.

```
위치 대조: 12건 — 확인 11, 불일치 1, 경로 확인 불가 0, 대조 대상 아님 0 · counts 출처: `prepare-verification.mjs`
위치 대조: 대조 불완전 — 보낸 12행 중 1행은 형식이 맞지 않아 대조하지 못함(3번째 행: line이 정수가 아니다) · 대조한 11건 — 확인 10, 불일치 1, 경로 확인 불가 0, 대조 대상 아님 0 · counts 출처: `prepare-verification.mjs`
위치 대조: 대조 미실행 (REVIEW_LOCATIONS 블록 없음)
```

## 상세 지적

### {모듈명}

| 심각도 | 규칙 | 위치 | 이슈 | 개선 제안 |
|--------|------|------|------|----------|
| 🔴/🟡/🔵 | 규칙번호 | 파일:라인(또는 범위/삭제 전 범위) | 구체적 위반 | 수정 방향 |

## 요약

| 모듈 | 🔴 | 🟡 | 🔵 | 결과 |
|------|-----|-----|-----|------|
| FSD 아키텍처 | 0 | 1 | 0 | ⚠️ |
| 타입 안전성 | 0 | 0 | 0 | ✅ |

## 도구 실행 결과

| 명령 | 결과 | 비고 |
|------|------|------|
| ... | ... | 자동 수정 가능 항목은 실행하지 않고 개수만 기록 |

## 실행 타임라인

`review-timeline.mjs --summary` 출력을 그대로 붙인다. 남기지 못했으면 그 사실을 적는다 (C-9)

## 미해결 / 후속 확인

추가 확인이 필요한 absence claim, 범위 제한, unresolved follow-up을 적는다.
```

리포트 저장은 `workflow-contract.md` C-7을 따른다 (`workflow-name`은 `default`). 저장 자리는 사용자가 이번 요청에서 정한 곳 → 사용자·프로젝트 지시 파일(전역 포함 `CLAUDE.md`·`AGENTS.md`)에 적힌 문서 저장 위치 → `./review-reports/` 순서로 정하고, 대상 저장소의 루트에는 두지 않는다. 문서 내용은 **이번 브랜치 diff와 실제 변경 파일 기준**으로 작성하고, 저장소 전체 일반론이나 diff 밖의 장황한 설명은 피한다.

## 사용법

```
/code-review                    — 현재 브랜치 전체 리뷰
/code-review main..feature/x    — 특정 범위 리뷰
/code-review --module fsd,type  — 특정 모듈만 리뷰 (slug)
/code-review --module 01,02,17  — 특정 모듈만 리뷰 (번호)
/code-review-full               — 상세/exhaustive 모듈별 multi-pass 리뷰
```

`--module` 토큰 해석과 실패 처리는 Step 3의 `--module 필터`를 따른다. 범위 지정과 `--module`은 함께 쓸 수 있다.

## 주의사항

- 기본 `/code-review`는 safe default로 bounded 단일 통합 리뷰를 사용한다
- 상세/exhaustive 모듈별 multi-pass coverage가 필요하면 `/code-review-full`을 사용한다
- diff에 포함되지 않은 기존 코드는 리뷰 대상이 아니다. 단 diff가 삭제·변경한 심볼을 아직 참조하는 호출부는 그 변경의 결함 근거로 인용할 수 있다(20-3, targeted reference check)
- producer는 diff를 받아 읽기만 한다. diff 수집과 lint는 오케스트레이터가 하고, producer는 쓰기 도구와 셸이 없는 `rule-module-reviewer`로 띄운다(C-6)
- 모노레포의 다른 언어 앱(`apps/backend` 같은 Python 앱)은 검토하지 않는다 — `검토 안 함`으로 리포트에 남는다(C-5)
- 리뷰 규칙 파일 추가/삭제만으로 리뷰 범위를 조절할 수 있다
- 나머지 실행 규칙(제외 경로, 빈 diff, read-only, 리포트 저장)은 `workflow-contract.md`를 따른다
