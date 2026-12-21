# 단계: preflight — 리뷰의 첫 명령

## 리포트 자리와 이름을 먼저 정한다(C-7)

- `$REPORT_DIR`: 사용자가 이번 요청에서 정한 곳 → 사용자 · 프로젝트 지시 파일(전역 포함 `CLAUDE.md` · `AGENTS.md`)에 적힌 문서 저장 위치 → `./review-reports/` 순서로 정한다. **대상 저장소의 루트는 안 된다** — preflight가 거부한다
  - 지시 파일이 적은 폴더는 **그대로** 쓴다. 그 아래에 `review-reports` 같은 폴더를 덧붙이지 않는다 — `./review-reports/`는 앞의 둘이 모두 없을 때의 기본값이다. 2026-12-21 sidiz 실행은 지시 파일의 `Docs`에 `review-reports`를 스스로 붙여 리포트를 다른 폴더에 썼다
- `$REPORT_BASENAME`: `code-review-full-{브랜치}-{날짜}`. 확장자를 붙이지 않는다
- 리포트와 기록(`.timing/`)은 이 자리 한 곳에 생긴다. 나중에 리포트만 다른 곳 · 다른 이름으로 쓰지 않는다

## 부른다

```bash
node "$RULES_DIR/../scripts/review-preflight.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --rules "$RULES_DIR" --workflow full --host <claude-code|opencode> --model <지금 이 대화의 모델 ID> --correctness <on|off> \
     [--base <사용자가 정한 base>] [--max-duration <30m>] [--max-tasks <N>] [--stale-after <20m>] [--continues <앞 실행 ID>] [--language <코드>] [--previous <이전 리뷰의 스냅숏>] [--verify <selective|exhaustive|off>]
```

- `--base`는 사용자가 범위를 정했을 때만 준다. 주지 않으면 preflight가 지금 브랜치의 열린 PR의 base를 기준으로 잡는다(C-4). 기준을 셸로 따로 고르지 않는다. gh를 쓸 수 없으면 `gh pr view --json number,baseRefName,headRefName,state,url` 출력을 파일로 담아 `--pr-json`으로 준다
- `--host`는 harness 이름을 정확히 준다
- `--model`은 지금 이 대화를 돌리는 모델의 ID다(시스템 프롬프트나 호스트 설정에 적힌 그대로). 모르면 이 옵션을 빼고, 짐작으로 적지 않는다
- `--correctness on`은 사용자가 정확성 패스를 켜 달라고 했을 때만 준다. 나중에 켤 수 없다
- `--max-duration` · `--max-tasks`는 사용자가 시간이나 호출 수를 정했을 때만 준다. 정하지 않은 한도를 지어 넣지 않는다
- `--previous`: 사용자가 고친 뒤 다시 리뷰하라고 하거나 이전 리뷰와 비교하라고 하면 그 리뷰의 스냅숏(`<리포트 디렉터리>/.timing/<그 리포트 이름>.snapshot.json`)을 준다. 어느 리뷰인지 말하지 않았으면 같은 브랜치의 가장 최근 스냅숏을 쓰고 그 경로를 `리뷰 기준`에 적는다. 찾지 못하면 비교하지 않는다고 적는다
- `--language`: 사용자가 한국어가 아닌 언어를 정했을 때만
- `--verify`: 사용자가 교차검증 모드를 정했을 때만(`exhaustive` — 모든 후보 검증, `off` — 위치 대조까지만). 주지 않으면 `selective`다. 이 값이 기록에 남고, 검증 준비와 `review-flow`가 같은 값을 읽는다 — 뒤에서 바꾸지 않는다

## preflight가 멈추면

- 대상 저장소 루트를 줬다 → 위 순서로 자리를 다시 정해 부른다
- PR의 base를 이 저장소에서 찾을 수 없다 → `git fetch origin <base>` 뒤 다시 부르거나 사용자에게 범위를 묻는다
- 변경이 전부 테스트 · mock이거나 검토 안 함(React 규칙이 다루지 않는 언어)이다(C-5) → 리뷰어를 띄우지 않고 리포트도 쓰지 않는다. preflight가 낸 범위를 사용자에게 그대로 알리고 끝낸다

## 출력에서 리포트의 `리뷰 기준`에 옮길 것

손으로 세지 않고 출력의 줄을 옮긴다. 이 단계가 끝나면 기억해 둘 필요는 없다 — 같은 값이 `run.start`와 스냅숏에 남는다.

- `base` 줄(기준과 이유), `HEAD` · `작업 트리` · `실행 ID`
- 작업 트리에 커밋하지 않은 변경이 있다고 하면 그 사실
- `base 앞섬` · `의존성 변경` 줄 — 도구 실패를 읽을 때 다시 쓴다
- 호스트에서 시간 상한이 무엇을 보장하는지에 대한 문장 — 지키지 못하는 상한을 지킨다고 쓰지 않는다
- `gh`가 없거나 PR이 없으면 그 사실
- `리포트 위치` 줄이 나오면(저장소 안 · 무시 목록 밖) 그 사실 — 리포트가 함께 커밋될 수 있다

리뷰하는 동안 같은 폴더에서 다른 작업을 할 거라면 리뷰는 전용 worktree에서 돌린다.
