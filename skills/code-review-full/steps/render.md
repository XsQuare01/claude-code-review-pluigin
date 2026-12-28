# 단계: 리포트 조각 만들기

리포트의 `실행 계획` 블록 · `상세 지적`과 `특수 패스` · 공통 원인 묶음 · `실행 타임라인` 표는 스크립트가 만든 조각이다. 표기를 직접 만들지 않는다. `review-flow`가 조각 넷이 모두 이 실행 · 이 구간의 것으로 맞을 때까지 이 단계를 다시 내고, 그때는 빠진 조각의 명령만 낸다.

1. `review-timeline.mjs --phase render.start` — 교차검증과 종합을 끝낸 뒤에. 그 뒤로 판정을 다시 받지 않는다
2. 스냅숏 → `.timing/$REPORT_BASENAME.plan.md`(스냅숏 JSON `.snapshot.json`도 함께 쓴다)
3. 렌더러 → `.findings.md`와 `.synthesis.md`, 그리고 렌더 결과 `.render.json`(판정 · 요약 · 미해결의 재료 — 상세 지적의 해시를 담아 조립이 같은 렌더인지 본다)
4. `review-timeline.mjs --summary --out …timeline.md` — **조각 가운데 마지막에.** 그 뒤로 기록을 남기면 표가 낡아 조립이 거부한다

## 렌더러

```bash
node "$RULES_DIR/../scripts/render-findings.mjs" \
     --input "$REPORT_DIR/.timing/$REPORT_BASENAME.routed.json" \
     [--verdicts "$REPORT_DIR/.timing/$REPORT_BASENAME.verdicts.json"] \
     --phase-high rollout-shadow \
     --phase-low rollout-shadow \
     --verification-state <ran|disabled> \
     --rules "$RULES_DIR" \
     --workflow full \
     --dir "$REPORT_DIR" --run "$REPORT_BASENAME" \
     [--evidence "$REPORT_DIR/.timing/$REPORT_BASENAME.evidence.json"] \
     [--rechecks "$REPORT_DIR/.timing/$REPORT_BASENAME.rechecks.json"] \
     --out "$REPORT_DIR/.timing/$REPORT_BASENAME.findings.md"
```

`review-flow`가 낸 명령을 쓴다 — `--evidence` · `--rechecks`는 그 파일이 있을 때 붙여 낸다.

- `--workflow`는 `full`이다(스킬 이름이 아니다)
- `--verification-state`: 교차검증이 돌았으면 `ran`(그때만 `--verdicts`), 껐거나 대상이 없었으면 `disabled`. `--verdicts` 유무로 추측하지 않는다. 스냅숏에도 같은 값을 준다
- `--phase-high` · `--phase-low`는 둘 다 `rollout-shadow`다. `active-deletion`은 사용자가 승인 파일을 주며 요청할 때만 그 impact에 켜고 `--deletion-approval <승인 파일>`을 붙인다 — 스스로 고르지 않는다
<!-- OWNER_RESTATEMENTS:BEGIN -->
- rollout-shadow에서 반박된 finding도 원 severity를 유지하며 판정에서 차단 후보로 계산한다
<!-- OWNER_RESTATEMENTS:END -->
- 예외: `location-wrong`(위치 이견 — 결함 유지)과 `other`(분류 밖) 반박은 어느 단계에서도 지적을 지우지 않는다

## 렌더러가 상세 지적에서 뺀 것

아래는 상세 지적에서 빠진다. 렌더러가 stderr로 알리고 같은 내용을 렌더 결과(`.render.json`)에 남긴다 — 조립이 그것을 `미해결 / 후속 확인`에 옮긴다. 옮겨 적지 않는다.

- `needs-context`(교차검증 `범위 미확정`)로 판정된 지적
- `active-deletion`이 지운 `rejected` 지적(high는 건별, low는 건수)
- 공통 원인 묶음을 만들지 못한 사정(종합 결과가 없거나 읽지 못함), 정의(서로 다른 모듈의 지적 둘 이상)에 맞지 않아 뺀 묶음

상세 지적을 손으로 고치면 렌더 결과의 해시와 맞지 않아 조립이 거부한다 — 렌더러를 다시 돌린다.

## 스냅숏이 멈추면

종료 코드 2면 이유를 고쳐 다시 돌린다. 검증 대상이 있는데 판정이 하나도 없으면 `--no-verdicts`를 준다. 고칠 수 없으면 `실행 계획`에 스냅숏을 남기지 못했다고 적는다 — 블록을 손으로 만들지 않는다.
