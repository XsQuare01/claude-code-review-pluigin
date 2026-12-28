# 단계: 적용할 모듈 정하기

선별은 여기서 한 번 한다. 각 리뷰어 안에서 하면 같은 일이 모듈 수만큼 반복되고, 적용되지 않을 모듈까지 띄우게 된다.

## 1. 프로젝트 프로파일 — 한 번

C-3에 따라 TypeScript, FSD, Electron, Tailwind, RSC, SSR, Three.js, TanStack Query, server-code, contract-provider와 React · TypeScript 버전을 판정한다. 판정은 `scope.json`의 `packageRoots` 폴더에서 한다. 결과는 한 줄 문자열이다 — 예: `FSD · Electron renderer · Tailwind · TanStack Query · React 18.3 · TypeScript 5.6`. 작업 대장이 이 줄을 모든 모듈 프롬프트에 붙이고, 리포트의 `리뷰 기준`에도 그대로 들어간다. 판정하지 못한 조건은 조건 이름(`contract-provider` · `server-code`)이 아니라 무엇을 판정하지 못했는지로 적는다 — 예: `외부에 계약(API · IPC · 공개 패키지)을 제공하는지 판정하지 않음(사용자 확인 전)`. 리포트 조립은 조건 이름이 남은 리뷰 기준을 거부한다.

## 2. 후보 → 적용 대상

- **후보는 preflight가 낸 목록 그대로다.** 다시 세지 않는다. `00-rule.md`(모든 모듈에 공통 규칙으로 붙는다)와 `phaseByWorkflow.full`이 `post-verification-synthesis`인 모듈(`10-principles`, 뒤의 종합 단계에서 한 번 돈다)은 후보가 아니다 — 독립 패스로 돌지 않는 것은 누락이 아니다
- `$RULES_DIR/catalog.json`의 `requires`와 1의 판정을 대조해, 전제가 성립하지 않는 모듈은 `SKIPPED` + 사유로 둔다. 판정할 수 없으면 `UNKNOWN`으로 두고 역시 띄우지 않는다
- Trigger 절이 있는 모듈(`12`, `14`, `16`, `17`, `18`, `21`)은 diff에 그 트리거가 전혀 없을 때만 `SKIPPED`로 둔다. 사유에 확인한 내용("diff에 X가 없음")을 적는다. **애매하면 띄운다** — 여기서 틀리면 검사 자체가 사라진다
- 특수 패스(Props · 수학 · 예외)는 관련 변경이 없으면 `SKIPPED`다. 범위를 만들려고 저장소 전체를 훑지 않는다. 건너뛴 패스는 `skipped`에 그 패스 이름(`props` · `math` · `exception`)으로 적는다
- 정확성 패스는 여기 적지 않는다 — 켰으면 대장이 띄우고, 껐으면 스크립트가 `run.start`에서 읽어 `SKIPPED`로 그린다
- 변경 파일 목록은 `scope.json`의 `files`다. `excluded`(테스트 · mock)와 `outside`(검토 안 함)는 다시 세지 않는다. 이름으로 드러나지 않는 fixture를 더 뺐으면 그 목록을 `리뷰 기준`에 적는다

## 3. 계획을 기록한다

파일 쓰기 도구로 JSON 파일을 쓰고 `--data-file`로 넘긴다(셸 인자에 담지 않는다).

```json
{
  "candidates": 20,
  "applied": 17,
  "skipped": [
    { "module": "01-fsd", "status": "skipped", "reasonCode": "profile-mismatch", "evidence": "프로파일 판정에서 FSD 구조 없음" },
    { "module": "math", "status": "skipped", "reasonCode": "trigger-absent", "evidence": "diff에 행렬 · 선형대수 연산 없음" }
  ],
  "unknown": [],
  "profile": "Electron renderer · Tailwind · TanStack Query · React 18.3 · TypeScript 5.6"
}
```

`reasonCode`는 `profile-mismatch` · `trigger-absent` · `requires-unmet` · `user-filter` · `unknown` 중 하나다.

- `candidates`는 preflight 값 그대로, **`applied`는 번호 모듈만** 센다 — 특수 패스 · 정확성은 넣지 않는다. 후보 수를 넘으면 기록 스크립트가 거부한다
- `scope.done`은 preflight가 이미 남겼다. 다시 남기지 않는다
- 리포트에서 적용 수가 후보 수보다 작다는 사실이 보여야 한다 — 스냅숏 블록이 그린다
