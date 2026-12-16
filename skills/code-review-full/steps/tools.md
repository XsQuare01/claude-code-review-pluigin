# 단계: lint · typecheck · test 띄우기

**기본으로 돌린다(C-6).** 세 도구마다 돌린 기록이나 돌리지 않은 이유가 있어야 다음 단계로 간다. 결과는 `도구 실행 결과` 섹션에만 쓰고 리뷰 지적과 섞지 않는다(`00-rule.md` 00-9).

## 돌린다

- **`review-flow.mjs next`가 준 `do`의 줄을 그대로 부른다. 명령을 직접 짜지 않는다.** 줄마다 `--package-root <폴더>`가 있고 `--` 뒤 명령은 없다 — `review-tool.mjs`가 그 폴더의 `package.json`에서 `<이름>` 스크립트를 찾아 그 폴더에서 돌린다. 패키지 매니저는 `packageManager` 필드와 lockfile로 고른다(`pnpm run <이름>` 등, 없으면 `npm run <이름>`). `npm --prefix … exec`, `npx vitest`처럼 러너를 직접 부르는 명령으로 바꾸지 않는다 — 저장소 루트에서 돌면 설정의 경로 별칭이 풀리지 않아 코드와 무관하게 실패한다
- 그 `package.json`에 스크립트가 없으면 `review-tool.mjs`가 돌리지 않고 `tool.skipped`(`no-script`)를 남긴다. 따로 남기지 않는다
- 문서만 바뀐 패키지 루트와, 의존성이 없어 아래 패키지의 스크립트를 넘겨 부르기만 하는 루트의 줄은 나오지 않는다(`toolRoots`). **도구는 이 목록의 폴더에서만 돈다** — 다른 폴더면 `--package-root`를 주어도 `review-tool.mjs`가 거절한다
- 돌릴 폴더가 하나도 없으면 `do`에 `tool.skipped`(`no-package-root`)를 남기는 줄만 나온다. 대상 저장소 지시가 검사 명령을 정해 두지 않았으면 그 줄을 그대로 부른다
- `npx <도구>`는 그 폴더에 설치본이 없으면 내려받지 않고 실패한다(`npx canceled due to missing packages`). 실행 폴더가 틀렸거나 의존성이 설치되지 않은 것이다 — 다른 버전을 내려받아 돌리지 않는다
- **대상 저장소 지시(`AGENTS.md` · `CLAUDE.md` · `CONTRIBUTING.md` 등)가 검사 명령을 정해 두었으면 그것을 따른다.** 전체 대신 바뀐 파일만 돌리라고 하거나(`npx vitest run --changed origin/main`), 스크립트 이름이 다르거나(`type-check` · `test:unit`), 인자가 정해져 있을 때다. `do`의 줄 끝에 `--shell -- "<지시가 정한 명령>"`을 붙인다: `--name test --package-root apps/web --detach --queue --shell -- "npx vitest run --changed origin/main --passWithNoTests"`. `--package-root`와 `--name`(`lint` · `typecheck` · `test`)은 그대로 둔다. 지시에 없는 명령을 추측해 짜지 않는다 — 지시가 없고 스크립트도 없으면 `no-script`다
- **지시가 목록 밖의 폴더에서 돌리라고 정해 두었을 때만**(검사를 저장소 루트에서 돌리는 저장소 — `turbo run lint` 등) `--package-root <그 폴더> --allow-folder "<지시 파일과 내용>"`을 준다: `--name lint --package-root . --allow-folder "AGENTS.md: lint는 저장소 루트에서 turbo run lint" --shell -- "pnpm turbo run lint" --detach --queue`. 근거는 기록(`folderReason`)에 남는다. 지시가 없는데 이 옵션으로 저장소 루트에서 돌리지 않는다 — `npm --prefix … exec`와 `npx`는 실행 폴더에서 돌아, 그 패키지의 설정을 읽지 않은 틀린 결과를 낸다
- **수정 옵션 없이** 돈다(`--fix` 등 금지). 자동 수정은 사용자가 명시적으로 요청했을 때만 한다
- **`--detach --queue`로 연달아 띄우고 바로 다음으로 간다.** 끝나기를 기다리지 않는다 — 모듈 리뷰와 겹쳐 돈다. 결과는 렌더 직전 `tools-wait` 단계에서 받는다
- **도구는 한 번에 하나씩 돈다. 그 차례는 스크립트가 지킨다.** `--queue`로 띄운 도구는 이 실행에서 앞서 띄운 도구가 끝난 뒤에 시작한다. 대상 저장소가 로컬 검사를 한 번에 하나만 돌리라고 정해 두었어도 이 단계에서 `--wait`로 기다리거나 도구 하나가 끝나기를 기다렸다가 다음을 띄우지 않는다 — 띄운 호출이 돌아오면 바로 `review-flow.mjs next`다

```bash
node "$RULES_DIR/../scripts/review-tool.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --name typecheck --package-root apps/web --detach --queue
node "$RULES_DIR/../scripts/review-tool.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --name test --package-root apps/web --detach --queue
```

- 작업별 완료 알림이 없는 호스트(OpenCode)에서는 도구를 첫 리뷰어 묶음과 같은 차례에 부르지 않는다 — 묶음 전체가 끝나야 돌아오므로 도구가 끝날 때까지 다음 리뷰어를 띄우지 못한다. `--detach`면 바로 돌아오므로 이 단계에서 먼저 띄운다
- 호스트의 셸 시간 제한이 도구보다 짧으면 그 제한을 늘려 부른다. 도구 자체 상한은 `--timeout`(기본 1800초)이다

## 돌리지 않는 도구는 이유를 남긴다

이유는 닫힌 목록에서 고른다. 시간이 걸린다는 것은 이유가 아니다.

| `reasonCode` | 뜻 |
|---|---|
| `user-request` | 사용자가 돌리지 말라고 했다 |
| `no-script` | 그 `package.json`에 스크립트가 없다 — `review-tool.mjs --package-root`가 직접 남긴다 |
| `deps-missing` | 의존성이 설치되지 않았고 설치하지 못했다 |
| `no-package-root` | 도구를 돌릴 패키지 루트가 없다 — `review-flow.mjs next`가 준 줄로 남긴다 |

```bash
node "$RULES_DIR/../scripts/review-timeline.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --phase tool.skipped --set name=test --set reasonCode=deps-missing --set "reason=apps/web에 node_modules가 없고 npm ci가 실패했다"
```

`도구 실행 결과`에도 같은 이유를 적는다.
