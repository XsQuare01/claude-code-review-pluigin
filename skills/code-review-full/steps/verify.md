# 단계: 검증자 띄우고 받기

모듈 단계와 같은 고리다 — `review-tasks.mjs next --stage verify`가 낸 작업만 띄우고, 응답을 `resultPath`에 그대로 쓰고, 묶음 전체를 `review-tasks.mjs collect --stage verify … --items "<task>#<attempt>=<작업 ID>,…"` 한 번으로 넘긴다. 답의 `next.dispatch`가 다음 묶음이다. 호스트별 띄우는 법(foreground 묶음 / background)도 모듈 단계와 같다. 대장이 판정의 계약을 검사해 맞는 판정만 `<taskId>.verdict.json`에 쓴다 — 그 자리에 직접 쓰지 않는다.

- **프롬프트는 `prepare-verification.mjs`가 만들었다.** 지시문의 정본은 `review-rules/verifier-prompt.md`이고 1차의 `impact` · `confidence` · 모듈 라벨은 빠져 있다. 파일 경로를 그대로 넘기고 자기 말로 다시 쓰지 않는다. 판정 근거를 요약해 불러 주지 않는다
- 검증자도 `rule-module-reviewer`, `load_skills=[]`다. 이름이 검증처럼 들리는 다른 에이전트로 띄우지 않는다
- 검증자는 지적을 더하지 않고 참 · 거짓만 판정한다. `impact` · `confidence` · 등급을 바꾸지 않는다

## 작업 종류

| `kind` | 무엇 |
|---|---|
| bundle · isolated | 일반 검증. 같은 줄을 여러 규칙이 짚은 후보는 자리마다 작업 하나(`isolated-same-<n>`) |
| `promotion` | bundle이 `needs-context`로 돌린 후보를 isolated로 다시 본다 |
| `identity` | (`--previous`) 같은 자리의 이전 지적과 이번 지적이 같은 결함인지 |
| `recheck` | (`--previous`) 이번에 다시 나오지 않은 이전 지적이 지금 코드에서 성립하는지. 판정할 `candidateId`는 이전 지적의 `ref`다 |

모두 같은 방식으로 띄운다. 교정 시도(`correction: true`)의 프롬프트는 대장이 만든 `<taskId>.retry.md`다.

- 검증자 실패는 `FAILED orchestration`이 아니다. 그 후보는 `verification-unavailable`로 남는다
- isolated에서도 `needs-context`인 후보는 다시 묻지 않는다 — 리포트의 `미해결 / 후속 확인`으로 간다. 결론을 담은 프롬프트로 다시 물으면 검증이 아니다
- `exhaustive` 실행에서 차단 후보(`impact = high`)의 검증이 실패하면 최종 판정은 `INCONCLUSIVE`다
