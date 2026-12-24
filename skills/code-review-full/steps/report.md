# 단계: 리포트 조립과 종료

리포트는 오케스트레이터가 직접 조립한다 — sub-agent에 맡기지 않는다. 오케스트레이터가 새로 쓰는 것은 제목 · `리뷰 기준` · `실행 타임라인`의 검사 결과 줄뿐이다. 판정 · 요약 · 도구 실행 결과 · 미해결은 `assemble-report.mjs`가 기록에서 쓴다 — 2.31.7까지 오케스트레이터가 다시 쓰던 이 네 섹션에서 실행마다 다른 말이 나왔다(틀 파일의 「왜 스크립트가 쓰는가」).

## 1. 빈 곳 확인

`review-timeline.mjs --check --before-end`. 종료 코드 1은 리뷰 실패가 아니다 — 짚은 빈 곳을 `실행 타임라인` 칸에 적는다. 빠진 줄을 사후에 채우지 않는다.

## 2. 틀을 쓴다

`$RULES_DIR/report-template.md`의 틀을 **파일 쓰기 도구로** `.timing/$REPORT_BASENAME.template.md`에 옮긴다. 자리표시자 줄(`{{verdict}}` · `{{plan}}` · `{{findings}}` · `{{summary}}` · `{{synthesis}}` · `{{tools}}` · `{{timeline}}` · `{{followups}}`)은 그대로 둔다(그 줄에 다른 글자를 두지 않는다). 골격(섹션 이름 · 순서 · 헤딩)은 틀과 C-7을 따르고 새 섹션을 만들지 않는다. H1은 `# {브랜치} 전체 코드 리뷰 리포트`다.

- **리뷰 기준**: preflight 출력에서 옮긴 줄(base · HEAD · 작업 트리 · 실행 ID · 시간 상한 문장 · PR 유무 · `--previous` 경로). 프로젝트 프로파일은 `plan-modules` 단계의 한 줄 그대로다
- **실행 타임라인**: 1의 검사가 짚은 빈 곳. 없으면 그 칸 줄을 지운다
- 판정 · 실행 계획 · 요약 · 도구 실행 결과 · 미해결 섹션에는 자리표시자 줄 말고 **아무것도 쓰지 않는다** — 조립이 거부한다. 보탤 말이 있어 보이면 그 말의 재료(기록 · 결과 파일)가 빠진 것이다. 기록을 남기고(예: 비교하지 않은 도구는 `tool.uncompared`) 조립을 다시 부른다
- 리포트 독자가 모르는 말(내부 단계 이름 · 프로파일 조건 이름 · 후보 ID의 `#n` · 옛 표기)은 조립이 거부한다 — 틀 파일의 「쓰는 법」 5

<!-- OWNER_RESTATEMENTS:BEGIN -->
- coverage 숫자의 출처를 함께 적는다
- candidate ID를 리포트에 쓰면 finding과의 매핑을 같은 리포트 안에 싣는다
<!-- OWNER_RESTATEMENTS:END -->

수치는 스크립트 출력에서 옮긴다. 손으로 세지 않는다. 출처: 조립이 쓰는 섹션은 출처 줄을 스스로 달고, 리뷰 기준에 옮기는 수(범위 · 작업 트리)는 어느 스크립트의 출력인지 적는다. candidate ID: 렌더러 · 조립은 렌더러가 매긴 규칙 ID 표기로 쓰고, 오케스트레이터가 쓰는 줄의 후보 ID(`17-2#1`)는 조립이 거부한다. 사용자가 고르지 않은 것을 "요청에 따라"로 적지 않는다.

## 3. 조립

```bash
node "$RULES_DIR/../scripts/assemble-report.mjs" --dir "$REPORT_DIR" --run "$REPORT_BASENAME" --template "$REPORT_DIR/.timing/$REPORT_BASENAME.template.md"
```

`$REPORT_DIR/$REPORT_BASENAME.md`를 쓰고, 쓴 기록(`render.wrote` — `path` · `lines` · `sha256` · `verdict`)도 남긴 뒤 그 넷을 낸다. 거부하면(종료 코드 2) 아무것도 쓰지 않은 것이다 — 메시지대로 틀이나 조각을 고쳐 다시 부른다(조각 · 렌더 결과 · 스냅숏 JSON이 맞지 않으면 `review-flow next`가 render 단계로 돌려보낸다). 조각을 셸 변수나 `$(…)`로 받아 틀에 끼우지 않는다.

## 4. 끝

1. `render.wrote`는 손으로 남기지 않는다 — 조립이 남겼다. 기록은 손으로 남긴 줄도 리포트 파일의 해시와, 렌더 결과 · 스냅숏에서 다시 고른 판정에 맞춰 보고 다르면 받지 않는다
2. `review-flow next`가 `end`를 내면 그 명령 그대로 — `run.end`의 `verdict`는 조립이 `render.wrote`에 남긴 것과 같아야 하고, 리포트 파일이 조립한 그대로여야 기록이 받는다. **`run.end`가 마지막 줄이다.** 그 뒤로 아무것도 덧붙이지 않는다. 리포트를 손으로 고치지 않는다 — 고칠 것이 있으면 틀을 고쳐 다시 조립한다(끝난 뒤에 고치면 `--check`가 짚는다)
3. 사용자에게 리포트 경로와 판정을 알린다

멈춘 실행(`halted`)도 리포트를 쓰고 `run.end`를 남긴다(부분 보고). 사용자가 더 돌리라고 하면 `review-tasks.mjs resume`이 새 구간을 연다 — 그 뒤는 `review-flow next`가 다시 이끈다. 끝난 뒤 사용자가 리포트를 옮기라고 하면 `.timing/`도 함께 옮기고, 기록의 `render.wrote` 경로는 옛 자리를 가리킨다고 알린다.
