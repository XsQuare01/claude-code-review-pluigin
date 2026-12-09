# 단계: lint · typecheck · test 띄우기

**기본으로 돌린다(C-6).** 세 도구마다 돌린 기록이나 돌리지 않은 이유가 있어야 다음 단계로 간다. 결과는 `도구 실행 결과` 섹션에만 쓰고 리뷰 지적과 섞지 않는다(`00-rule.md` 00-9).

## 돌린다

- preflight의 `패키지 루트` 폴더마다, 그 `package.json`에 있는 스크립트로 돌린다. 저장소 루트에 `package.json`이 없으면 루트에서 돈 명령은 코드와 무관하게 실패한다
- **수정 옵션 없이** 준다(`--fix` 등 금지). 자동 수정은 사용자가 명시적으로 요청했을 때만 한다
- **`--detach --queue`로 셋을 연달아 띄우고 바로 다음으로 간다.** 끝나기를 기다리지 않는다 — 모듈 리뷰와 겹쳐 돈다. 결과는 렌더 직전 `tools-wait` 단계에서 받는다
- **도구는 한 번에 하나씩 돈다. 그 차례는 스크립트가 지킨다.** `--queue`로 띄운 도구는 이 실행에서 앞서 띄운 도구가 끝난 뒤에 시작한다. 대상 저장소가 로컬 검사를 한 번에 하나만 돌리라고 정해 두었어도 이 단계에서 `--wait`로 기다리거나 도구 하나가 끝나기를 기다렸다가 다음을 띄우지 않는다 — 셋을 띄운 호출이 돌아오면 바로 `review-flow.mjs next`다
- `--name`은 `lint` · `typecheck` · `test` 이름 그대로 준다
- 셸이 필요한 명령(Windows의 `npm` 등)은 `--shell`을 주고 `--` 뒤에 명령 문자열 하나를 준다

```bash
node "$RULES_DIR/../scripts/review-tool.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --name typecheck --detach --queue -- npx tsc --noEmit
node "$RULES_DIR/../scripts/review-tool.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --name test --shell --detach --queue -- "npm --prefix apps/web test"
```

- 작업별 완료 알림이 없는 호스트(OpenCode)에서는 도구를 첫 리뷰어 묶음과 같은 차례에 부르지 않는다 — 묶음 전체가 끝나야 돌아오므로 도구가 끝날 때까지 다음 리뷰어를 띄우지 못한다. `--detach`면 바로 돌아오므로 이 단계에서 먼저 띄운다
- 호스트의 셸 시간 제한이 도구보다 짧으면 그 제한을 늘려 부른다. 도구 자체 상한은 `--timeout`(기본 1800초)이다

## 돌리지 않는 도구는 이유를 남긴다

이유는 닫힌 목록에서 고른다. 시간이 걸린다는 것은 이유가 아니다.

| `reasonCode` | 뜻 |
|---|---|
| `user-request` | 사용자가 돌리지 말라고 했다 |
| `no-script` | 그 `package.json`에 스크립트가 없다 |
| `deps-missing` | 의존성이 설치되지 않았고 설치하지 못했다 |
| `no-package-root` | 도구를 돌릴 패키지 루트가 없다 |

```bash
node "$RULES_DIR/../scripts/review-timeline.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --phase tool.skipped --set name=test --set reasonCode=no-script --set "reason=apps/web/package.json에 test 스크립트가 없다"
```

`도구 실행 결과`에도 같은 이유를 적는다.
