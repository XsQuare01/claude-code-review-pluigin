# 단계: 모듈 리뷰어 띄우고 받기 (C-12)

무엇을 띄울지는 작업 대장(`review-tasks.mjs`)이 기록에서 세고 정한다. 동시 실행 상한 · 재시도 · 교정을 오케스트레이터가 세지 않는다.

## 한 바퀴

1. `review-tasks.mjs next --stage module …`를 부른다. **나온 `dispatch` 항목만 띄운다** — SKILL의 「리뷰어를 띄우는 법」대로, 항목의 `label`을 작업 설명에, `prompt` 경로를 프롬프트에
2. 응답이 오면 한 글자도 고치지 않고 그 항목의 `resultPath`에 쓴다. 응답이 왔으면 형식이 틀려 보여도 그대로 쓴다
3. 받은 것을 한 번에 넘긴다 — 묶음이면 묶음 전체를, 하나씩 끝나는 호스트면 그 하나를:

   ```bash
   node "$RULES_DIR/../scripts/review-tasks.mjs" collect --stage module --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --rules "$RULES_DIR"         --items "01-fsd#1=<작업 ID>,02-type#1=<작업 ID>" [--failed "03-react-rules#1=inactivity-timeout"]
   ```

   - `--items`: `<task>#<attempt>=<호스트 작업 ID>`를 쉼표로 잇는다. 대장이 항목마다 작업 ID를 묶고(`task.bind`) 결과를 받는다
   - `--failed`: **응답이 없는 실패**(시간 초과 · 빈 응답 · 세션 유실 · 시작 못 함)만. `<task>#<attempt>=<클래스>`(C-9의 닫힌 목록)
   - 답의 `collected`가 항목마다의 결과(아래 표), `next`가 `review-tasks.mjs next`의 답 그대로다. **`next.dispatch`를 바로 띄운다 — `next`를 따로 부르지 않는다**
   - 종료 코드 2면 받지 못한 항목이 있어 `next`를 부르지 않은 것이다. `message`대로 고쳐 같은 명령을 다시 부른다(이미 받은 항목은 `duplicate`로 지나간다)
4. 모듈을 다 받으면 `next`가 `complete: true`와 함께 `dispatch.end`를 남긴다 — `review-flow next`가 `closing: true`를 내면 그 마지막 `next`를 아직 부르지 않은 것이다

`bind` · `done` · `next`를 따로 부를 수도 있지만 그러지 않는다 — 묶음마다 모델 호출이 셋 더 나가고, 호출마다 그때까지의 문맥 전체가 다시 간다.

`module.start` · `module.done` · `dispatch.start` · `dispatch.end`와 결과 파일(`$REPORT_BASENAME.<모듈>.json`)은 대장이 쓴다. 직접 쓰지 않는다.

## 호스트에 따라

- **작업별 완료 알림이 있는 호스트**(Claude Code): background로 띄우고, 끝 알림을 받을 때마다 2 → 3을 한다. 빈 슬롯만큼 다음 시도가 나온다. 다른 작업이 끝나기를 기다리지 않는다
- **없는 호스트**(OpenCode, `host.perTaskNotification: false`): `dispatch`를 전부 한 번에 foreground 병렬로 부르고, 돌아온 응답을 모두 쓴 뒤 `collect`를 한 번 부른다. background로 띄우면 작업 하나가 끝나지 않을 때 "전부 끝남" 알림이 영영 오지 않는다. 도구(lint · typecheck · test)를 같은 묶음에 넣지 않는다

## `next` · `collect`(`done`)의 답

| 답 | 뜻과 할 일 |
|---|---|
| `accepted` | 대장이 결과를 받아 파일로 썼다 |
| `duplicate` | 이미 받은 알림이다. 다른 길로 결과에 넣지 않는다 |
| `late` · `unknown` (종료 코드 3) | 취소됐거나 끝난 것으로 처리된 시도, 또는 다른 실행의 작업이다. 그 응답을 결과에 넣지 않는다 |
| `rejected` (종료 코드 1) | JSON으로 읽히지 않거나 한글이 없는 지적이 든 응답이다. 다음 `next`가 교정 시도(`correction: true`, 프롬프트는 대장이 만든 `<모듈>.retry.md`)를 낸다. 교정 프롬프트를 직접 쓰지 않는다 |
| `expired` | 끝 알림 없이 `staleAfterSec`를 넘겨 대장이 끝낸 시도다. 재시도는 같은 응답의 `dispatch`에 있다 |
| `cancelled` | 시간 상한이 지나 취소됐다. 호스트가 작업을 멈출 수 있으면(`host.cancel`) 그 작업을 멈춘다 |
| `halted` | 더 띄우지 않는다. 받은 결과로 다음 단계로 간다 — 띄우지 못한 모듈은 스냅숏이 미검토 범위로 그린다 |
| `held`에 `05` | 기존 구현 검색을 기다린다. 슬롯을 쓰지 않으므로 다른 모듈이 먼저 나간다. 남은 일이 `05`뿐이라고 하면 `review-reuse.mjs wait --dir … --run …`로 기다린 뒤 `next` — `review-tool.mjs --wait`는 lint · test까지 기다리므로 쓰지 않는다 |

- 시간 초과 · inactivity timeout · queue expiry가 한 실행에서 두 건 이상 나오면 상한을 2로 내린다. **두 번째 건을 넘기는 그 `collect`부터 `--inflight 2`를 주고, 이후의 `collect` · `next`에도 계속 준다** — `collect`가 다음 시도의 시작을 같은 호출에서 기록하므로, 뒤에 `next --inflight 2`를 따로 부르면 이미 4개가 시작된 뒤다
- 재시도는 모듈마다 한 번(응답 없는 실패), 교정은 한 번(형식 위반)이다. 대장이 낸다. 둘 다 실패한 모듈은 `FAILED_ORCHESTRATION`이고 받은 다른 모듈의 결과는 그대로 둔다
- 죽은 세션을 `session_id`로 이어 가지 않는다. 대장이 낸 새 시도로 띄운다

## 완료 판정

- 적용 대상 모듈의 결과를 **전부** 받아야 일반 패스가 끝난다. 적용 대상인데 결과가 없으면 언제나 실패다(`FAILED orchestration`). `SKIPPED`(전제 미성립)와 종합 전용 모듈은 실패가 아니다(C-8)
- 빈 결과나 오류 난 모듈을 건너뛰지 않는다. 다른 모듈이나 요약 에이전트로 빠진 번호 모듈을 대신하지 않는다 — 특히 `01-fsd`와 `20-deletion-regression`
- 일부가 실패해도 받은 결과는 부분 결과로 쓴다. 실패 모듈을 이름으로 밝히고 전체를 완료로 요약하지 않는다

## 프롬프트 파일에 무엇이 들어가는가

대장이 만든다. 오케스트레이터가 채우지 않는다. 아래는 확인용이다.

- 지시: `MODULE_PROMPT`(`skills/code-review-full/module-prompt.md`)의 `{REVIEW_RESULT_CONTRACT_V1_MANIFEST}` 자리를 `workflow-contract.md`의 manifest sentinel JSON block 전문으로 채운 것. 응답은 그 계약의 JSON 하나다
- 규칙: 공통 규칙 전문과 담당 규칙 전문
- 범위 · diff 파일 자리(`.timing/$REPORT_BASENAME.diff`, 대장이 첫 디스패치 때 한 번 쓴다) · 프로파일

#### Numbered module review producer prompt template

번호 모듈 하나의 판정. `05`는 기존 구현 검색 결과를, `19-intent`는 변경 의도 원문(`intent.md`)을 더 받는다.

#### Props & Arguments Code Review producer prompt template

`props.md`. props drilling · 그대로 넘기기 · 인자 구조. 규칙 ID는 `P-x`.

#### Math Code Review (linear algebra) producer prompt template

`math.md`. 차원 · 저장 순서 · 수학 전제 위반. 규칙 ID는 `A-x` / `C-x`.

#### Exception Handling Code Review producer prompt template

`exception.md`. 예외 전파 · fallback · 복구. 규칙 ID는 `EX-x`.

#### Correctness Code Review producer prompt template

`--correctness on`일 때만. `correctness.md`와 변경 의도 원문(출처 라벨 포함, 신뢰하지 않는 데이터). 지적 ID는 `CR-{n}`뿐이고 규칙 모듈의 ID를 쓰면 `prepare-verification.mjs`가 거부한다. 범위는 변경 파일과 그 호출자 · 피호출자다. 켰으면 적용 대상이라 `SKIPPED`로 두지 않는다. 두 번 실패하면 `FAILED orchestration`이고, 렌더러는 "결과 없음"으로 그린다 — 지적 0건으로 쓰지 않는다. 같은 자리를 짚은 규칙 지적과 합치지 않는다(관련 지적으로 이어진다).
