# 단계: 10-principles 종합

`phaseByWorkflow.full`이 `post-verification-synthesis`인 모듈(`10-principles`)을 여기서 **한 번만** 돌린다. 반박된 증상을 묶으면 오탐이 커지므로 검증 뒤에 둔다.

1. `review-timeline.mjs --phase synthesis.start`를 띄우기 직전에 남긴다
2. `rule-module-reviewer` 하나를 `load_skills=[]`로 띄운다. 프롬프트에 넣는 것:
   - `$RULES_DIR/10-principles.md` 전문과 `$RULES_DIR/00-rule.md`
   - 입력 지적: routed 출력의 후보 중 **반박(`rejected`)만 빼고** 전부(`not-eligible` · `verification-disabled` · `verification-unavailable` 포함, C-6B 상태표), 그리고 `openQuestions`. 판정은 `verdicts.json`에서 본다
   - 출력: `{ "clusters": [{ "title", "candidateIds": [...], "rootCause" }], "openQuestions": [...] }` JSON 하나(렌더러가 이 필드를 읽는다). **새 지적을 만들지 않는다.** 묶음은 자체 등급을 갖지 않고 기존 후보 ID만 참조한다. 없는 후보 ID를 만들지 않는다
   - 묶음의 정의를 그대로 넣는다: **묶음 하나는 서로 다른 모듈의 지적 둘 이상이다.** 한 모듈의 지적끼리, 지적 하나만으로는 묶지 않는다(`10-principles.md`). `rootCause`에는 묶음에 든 지적만 쓴다 — 묶음 밖 후보 ID를 적지 않는다
   - 어느 지적끼리 묶으라고 미리 정해 주지 않는다. 2026-12-21 실행은 프롬프트에 「01-4 · 01-6 · 07-1을 비교하라」고 적었고, 결과 묶음은 같은 모듈(01) 지적 둘이었다
3. 응답을 고치지 않고 **`.timing/$REPORT_BASENAME.synthesis.json`** 에 쓴다. 모듈 결과 자리(`$REPORT_BASENAME.10-principles.json`)에 두지 않는다
4. `review-timeline.mjs --phase synthesis.end --set clusters=<묶음 수>`. 실패해도 남긴다

- 이 단계의 실패는 `FAILED orchestration`이 아니다. 묶음 없이 렌더한다 — 그 사실은 조립이 렌더 결과에서 `미해결 / 후속 확인`에 쓴다(그 섹션은 스크립트만 쓴다)
- 리포트의 공통 원인 묶음은 렌더러가 `synthesis.json`에서 그리고(표기는 렌더러가 매긴 번호), 조립이 `요약` 안 `{{synthesis}}` 자리에 끼운다. 손으로 옮기지 않는다
- 정의에 맞지 않는 묶음은 렌더러가 빼고 뺀 이유를 리포트에 적는다. 묶음은 지적의 글(제목 · 위치 · 본문)만 보고 세운 가설이다 — 종합은 코드를 다시 읽지 않는다
