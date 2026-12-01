# 단계: 검증 결과 집계

`upheld` · `rejected`를 직접 세지 않는다. `tally-verdicts.mjs --collect`가 작업별 판정 파일을 bundle → isolated → 승격 순서로 읽어 후보별 마지막 판정을 세고 `$REPORT_BASENAME.verdicts.json`과 `crossverify.end`를 남긴다.

- `--targets`(routed 출력)를 빠뜨리지 않는다 — 판정을 받지 못한 후보를 ID로 센다
- 수치를 바로잡으려 다시 돌릴 때는 `--note <사유>`를 준다
- 재확인 · 같은 결함 판정(C-13)은 `$REPORT_BASENAME.rechecks.json`에 따로 남는다. 렌더 단계가 `--rechecks`로 넘긴다
- 판정 파일이 없는 작업이나 교정 뒤에도 계약을 어긴 판정은 `noVerdict`로 센다. 스크립트가 알린다
- coverage 숫자는 이 출력을 그대로 옮긴다
- **종합(`synthesis.start`) 전에 끝낸다.** 종합 뒤에 판정을 다시 받으면 종합의 입력과 최종 판정이 어긋난다

## 재현 근거 (C-11) — 선택

지적을 어떻게 확인했는지 근거 파일로 남길 수 있다. 이 단계에서, 렌더 전에 한다. 차단 후보(`impact = high`)처럼 확인 방법이 판정에 걸리는 지적부터 남긴다. 남기지 않은 지적은 리포트에 그대로 나온다.

```bash
node "$RULES_DIR/../scripts/review-evidence.mjs" exec --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --candidate <candidateId> --expect-exit <코드> -- <명령> <인자...>
node "$RULES_DIR/../scripts/review-evidence.mjs" note --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --input <항목 JSON 경로>
```

- 재현 명령은 직접 돌리지 않고 `exec`로 돌린다. 무엇이 재현인지는 돌리기 전에 `--expect-exit`(필요하면 `--expect-output`)로 정한다. 수정 옵션 없이 돈다. 셸이 필요하면 `--shell`과 명령 문자열 하나
- base 쪽 재현(`--side base --repo <merge-base 트리>`)은 그런 트리가 있거나 사용자가 만들기를 허용했을 때만. 없으면 base는 미측정이다
- 항목 JSON은 파일 쓰기 도구로 쓴다: `candidateId` · `method`(`static-trace`/`executed`/`not-run`) · `condition` · `procedure` · `expected` · `observed`, `executed`면 `executions`, `not-run`이면 `reason`
- 재현 안 됨 · 환경 실패는 반증이 아니다. 그 결과로 지적을 빼거나 등급을 바꾸지 않는다
- 근거 파일이 생기면 렌더 단계가 `--evidence`로 넘긴다
