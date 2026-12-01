# 단계: 리포트 조립과 종료

리포트는 오케스트레이터가 직접 조립한다 — sub-agent에 맡기지 않는다. 새로 쓰는 것은 틀의 `{…}` 칸(리뷰 기준 · 판정 · 요약 · 도구 실행 결과 · 미해결)뿐이다.

## 1. 빈 곳 확인

`review-timeline.mjs --check --before-end`. 종료 코드 1은 리뷰 실패가 아니다 — 짚은 빈 곳을 `실행 타임라인` 칸에 적는다. 빠진 줄을 사후에 채우지 않는다.

## 2. 틀을 쓴다

`$RULES_DIR/report-template.md`를 **파일 쓰기 도구로** `.timing/$REPORT_BASENAME.template.md`에 옮겨 `{…}` 칸만 채운다. `{{plan}}` · `{{findings}}` · `{{synthesis}}` · `{{timeline}}` 줄은 그대로 둔다(그 줄에 다른 글자를 두지 않는다). 골격(섹션 이름 · 순서 · 헤딩)은 틀과 C-7을 따르고 새 섹션을 만들지 않는다. H1은 `# {브랜치} 전체 코드 리뷰 리포트`다.

- **판정**: 틀의 「판정 쓰는 법」대로. 차단 수는 렌더러의 `높은 영향의 차단 후보`에서, 완결성은 스냅숏의 `검토 상태`에서 옮긴다
  - `검토 상태`가 `완료`가 아니면 통과로 쓰지 않는다. `부분 완료` · `실패`는 `FAILED orchestration`이다(C-8)
  - 스냅숏이 `검토 도중 대상이 바뀌었다`를 그렸으면 판정에 한 줄 적는다
  - `검증 유지`와 `반박 후 정책상 유지`를 나눠 적고 합쳐 "확인된 결함"이라 쓰지 않는다
- **리뷰 기준**: preflight 출력에서 옮긴 줄(base · HEAD · 작업 트리 · 실행 ID · 시간 상한 문장 · PR 유무 · `--previous` 경로)
- **요약**: 일반 · Props · 수학 · 예외 · 정확성 패스 상태와 `SKIPPED` 사유(정확성을 켜지 않았으면 `SKIPPED`(선택 패스)). 이전 리뷰와 비교했으면 스냅숏의 수를 옮기되 **해결 확인만 해결이라고 쓴다** — 재확인 필요는 `미해결 / 후속 확인`으로
- **도구 실행 결과**: `tools-wait` 단계에서 읽은 대로 — 도구마다 명령 · 패키지 루트 · 종료 코드 · 시간, 실패면 무리별 파일 · baseline 비교 · 복구 안내, 돌리지 않았으면 그 이유
- **미해결 / 후속 확인**: 렌더러 stderr 알림(범위 미확정 · 지운 반박 · 종합 결과 경고), 종합 단계 실패, 스냅숏의 검색 줄이 실패 · 미완료 · 돌지 않음이면 "중복 검색 미완료", 재확인 필요 항목, 도구 단계에서 남긴 후속 확인. 다른 판정과 모순돼 보이는 `needs-context`는 그 모순도 함께 적는다

수치는 스크립트 출력에서 옮긴다. 손으로 세지 않는다. coverage 숫자의 출처를 함께 적는다 — 어느 스크립트의 출력인지, 돌리지 않았으면 미실행이라고. candidate ID를 리포트에 쓰면 finding과의 매핑을 같은 리포트 안에 싣는다 — 규칙 ID와 위치로만 지칭해도 된다. 사용자가 고르지 않은 것을 "요청에 따라"로 적지 않는다.

## 3. 조립

```bash
node "$RULES_DIR/../scripts/assemble-report.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --template "$REPORT_DIR/.timing/$REPORT_BASENAME.template.md"
```

`$REPORT_DIR/$REPORT_BASENAME.md`를 쓰고 `path` · `lines` · `sha256`을 낸다. 거부하면(종료 코드 2) 아무것도 쓰지 않은 것이다 — 메시지대로 틀이나 조각을 고쳐 다시 부른다(조각 문제면 `review-flow next`가 render 단계로 돌려보낸다). 조각을 셸 변수나 `$(…)`로 받아 틀에 끼우지 않는다.

## 4. 끝

1. `review-timeline.mjs --phase render.wrote --set path=<path> --set lines=<lines>`
2. `review-flow next`가 `end`를 내면 `review-timeline.mjs --phase run.end --set verdict=<partial|blocking|no-high-impact>` — **`run.end`가 마지막 줄이다.** 그 뒤로 아무것도 덧붙이지 않고, 리포트를 고쳐도 `render.*`를 다시 남기지 않는다
3. 사용자에게 리포트 경로와 판정을 알린다

멈춘 실행(`halted`)도 리포트를 쓰고 `run.end`를 남긴다(부분 보고). 사용자가 더 돌리라고 하면 `review-tasks.mjs resume`이 새 구간을 연다 — 그 뒤는 `review-flow next`가 다시 이끈다. 끝난 뒤 사용자가 리포트를 옮기라고 하면 `.timing/`도 함께 옮기고, 기록의 `render.wrote` 경로는 옛 자리를 가리킨다고 알린다.
