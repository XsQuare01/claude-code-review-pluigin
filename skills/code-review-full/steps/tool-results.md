# 단계: 도구 결과 받기와 읽기

도구가 이미 끝났어도 이 단계를 거친다 — 도구가 끝난 것과 그 결과를 받아 읽은 것은 다르다. `review-tool.mjs --wait --out <…tools.json>`이 이 실행에서 띄운 도구가 모두 끝나기를 기다려 결과를 `done`에 모아 내고 같은 결과를 그 파일에 쓴다. `review-flow`는 그 파일이 지금 기록의 도구 호출을 모두 담아야 다음으로 간다 — 도구를 다시 돌렸으면 다시 받는다. 그 항목의 `exit` · `durationSec` · `tail` · `failures` · `log`(`.timing/$REPORT_BASENAME.tool.<이름>.<callId>.log`)로 리포트의 `도구 실행 결과`를 쓴다(리포트 단계에서 칸을 채운다 — 여기서 읽은 것을 그대로 쓴다).

- `lost`에 오른 도구는 돌지 않았다(끝을 남기지 못하고 사라졌거나 띄우지 못했다) — 같은 명령을 `--detach` 없이 다시 돌리고 `--wait --out`으로 다시 받는다. 다시 돌린 호출은 `replacedBy`에 적히고, `review-flow`는 그 호출이 있어야(또는 그 도구의 `tool.skipped`가 있어야) 다음으로 간다. 원래 호출이 끝나기를 더 기다리지 않는다
- `notWaited`의 `reuse-search`는 기존 구현 검색이다. 도구가 아니므로 `도구 실행 결과`에 넣지 않고 다시 돌리지 않는다

## 실패한 도구는 실패한 자리부터 본다(C-6)

`failures`가 실패한 파일을 세 무리로 가른다.

| 무리 | 뜻 | 할 일 |
|---|---|---|
| `inChange` | 이 변경이 바꾼 파일 | baseline과 비교한다(아래) |
| `outsideChange` | 추적하지만 이 변경이 바꾸지 않은 파일 | **무관하다는 뜻이 아니다** — 바꾼 함수를 쓰는 다른 파일이 깨질 수 있다. baseline과 비교한다 |
| `untracked` | 추적하지 않는 파일(.gitignore · 커밋 안 한 새 파일) | 그 파일과 함께 "이 변경 · 저장소와 무관"이라고 적고 차단 사유에 넣지 않는다 |

- `unlocated`: 경로를 파일 하나로 정하지 못했다. 무관하다고 적지 않는다 — 로그에서 도구가 돈 폴더를 확인해 실제 경로를 찾고 그 무리로 다룬다. 못 찾으면 그 사실을 적고 실패로 둔다
- 시간 초과(`timeouts` · `timedOutFiles`): 그 파일만 다시 돌린다. 처음 호출과 같은 `--package-root`를 주고, 파일 경로는 그 폴더 기준으로 바꿔 넘긴다(예: `--name test-rerun --package-root apps/frontend --shell -- "npx vitest run src/…/A.test.tsx"` — `timedOutFiles`의 `apps/frontend/src/…`에서 앞의 `apps/frontend/`를 뗀다). `npm --prefix … exec`나 `--config`로 저장소 루트에서 돌리지 않는다 — 설정을 읽지 못해 실패하고 루트에 `node_modules`가 생긴다. 혼자 통과하면 부하로 난 시간 초과라고 적고 실패로 세지 않는다
- 도구 전체가 시간 상한에 멈췄으면(`timedOut: true`) 위와 다르다. 실패한 파일만 다시 돌려 통과했거나 추적하지 않는 파일만 실패했어도, 나머지는 돌지 않았으므로 통과했다거나 무관하다고 적지 않는다. 비교하거나 이유를 남기는 일은 같고, 못 돈 나머지는 조립이 `미해결 / 후속 확인`에 적는다
- `failures.parsed`가 거짓이면 로그를 직접 읽는다
- 도구가 본체(ESLint · TypeScript · Vitest)에 닿기 전에 준비 단계(npm `pre*` 훅 · 코드 생성 · 의존성 확인)에서 멈췄으면, 그 사실과 **로그 끝에 준비 단계가 남긴 복구 안내를 그대로** 옮긴다(예: 「`apps/backend`에서 `uv sync`를 먼저 돌리세요」). 안내가 없으면 없다고 적는다

## 비교하거나, 비교하지 않은 이유를 남긴다

**실패한 호출마다** 둘 중 하나가 기록에 있어야 `review-flow`가 다음 단계로 간다. `review-flow next`의 `failed`가 남은 호출을 `callId`와 함께 낸다.

- 그 호출을 가리키는 비교 실행(아래 「baseline과 비교한다」) — `--compares <실패한 호출의 callId>`와 `--tree`를 준다
- 그 호출을 가리키는, 비교하지 않은 이유:

  ```bash
  node "$RULES_DIR/../scripts/review-timeline.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --phase tool.uncompared --set name=test --set callId=<실패한 호출의 callId> --set reasonCode=no-comparison-tree --set "reason=merge-base worktree에서 npm ci가 ERESOLVE로 실패했다(react 19 peer 충돌)"
  ```

  `reason`에는 **무엇을 시도했고 어떤 오류를 봤는지** 적는다. 없으면 이유로 치지 않는다 — 리포트를 읽는 사람이 무엇을 다시 시도할지 알아야 한다

| `reasonCode` | 뜻 |
|---|---|
| `untracked-only` | 실패한 자리가 모두 저장소가 추적하지 않는 파일이다 |
| `prep-stage` | 도구가 본체에 닿기 전 준비 단계에서 멈췄다 — 복구 안내를 리포트에 옮긴다 |
| `rerun-passed` | 시간 초과로 실패한 파일만 다시 돌려 통과했다 |
| `no-comparison-tree` | 비교할 트리를 만들지 못했거나 그 트리의 의존성을 설치하지 못했다 |
| `user-request` | 사용자가 비교하지 말라고 했다 |
| `instructions` | 지침 파일(`CLAUDE.md` · `AGENTS.md` 등)이 비교할 트리를 만드는 일을 막았다 — `--set source=<그 지침 파일의 절대 경로>`를 함께 준다. 없거나 그 자리에 파일이 없으면 기록이 거부한다 |

시간이 걸린다는 것은 이유가 아니다. 리포트의 `도구 실행 결과`의 「baseline 미측정」과 `미해결 / 후속 확인`의 다시 잴 방법은 조립이 이 기록에서 쓴다 — 지침 파일이 막았으면 `instructions`와 그 파일 경로를 남긴다. 2026-12-21 sidiz 실행은 사용자 홈의 전역 지침을 `no-comparison-tree`의 사유 문장에 「저장소 지침」으로 적었다.

- 패키지 루트가 여럿이면 실패한 호출도 여럿일 수 있다. 호출마다 따로 푼다 — 다른 패키지의 통과는 이 패키지의 실패를 풀지 않는다
- 같은 명령을 같은 트리에서 다시 돌려 통과했으면(`--compares` 없이) 그 호출이 앞 호출을 대신한다. 다른 트리에서 `--compares` 없이 돌린 것은 비교로도 재실행으로도 세지 않는다 — `review-flow next`가 `unlinked`로 알린다
- 비교 호출의 결과를 읽지 못했으면(`--wait`의 `note`: 결과 파일이 없다) 비교로 세지 않는다. 로그 머리의 `# cwd … · HEAD …` · `# exit …`를 확인하고, 확인할 수 없으면 다시 돌린다

## baseline과 비교한다

남은 실패(`inChange` · `outsideChange`)가 이 변경의 것인지는 baseline과 비교해야 안다. baseline 트리(merge-base를 꺼낸 worktree 등)를 `--repo`로 주고 같은 `--name`으로, `--compares <실패한 호출의 callId> --tree merge-base`와 함께 돌린다. 실패한 파일만 다시 돌려도 된다(typecheck는 전체).

- **`의존성 변경`이 있으면** baseline 트리에 그 트리의 의존성을 설치해 잰다. 설치하지 못하면 `baseline 미측정`이다
- **preflight의 `base 앞섬`이 이 브랜치와 같은 파일을 바꿨다고 하면**, 실패가 base를 따라잡지 않은 트리의 결과일 수 있다. 이 브랜치를 지금 base에 합친 트리에서 다시 돌려 가린다

  ```bash
  git worktree add --detach "$MERGED" <base>
  git -C "$MERGED" merge --no-commit --no-ff <리뷰한 HEAD sha>
  # 그 트리의 의존성을 설치한 뒤
  node "$RULES_DIR/../scripts/review-tool.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --repo "$MERGED" --package-root <같은 패키지 루트> --name <같은 이름> --compares <실패한 호출의 callId> --tree merged -- <같은 명령>
  git worktree remove --force "$MERGED"
  ```

  - 합친 트리에서 사라지면: 두 결과를 함께 적고 `미해결 / 후속 확인`에 "rebase 뒤 다시 잰다". 차단 사유로 쓰지 않는다
  - 합친 트리에서도 실패하면: base 끝의 트리(합치기 전의 `<base>`를 꺼낸 worktree)에서 `--tree base-tip`으로 한 번 더 돌린다. base 끝에서 통과하면 이 변경이 만든 실패다. `review-flow`는 이 결과나 이유(`tool.uncompared`)가 있어야 넘어간다
  - 합치지 못했으면(충돌): 그 사실과 rebase를 후속 확인에 적는다. 실패를 base 탓으로 돌리지 않는다
- 파일이 겹친다는 것만으로 실패를 차단 사유에서 빼지 않는다
