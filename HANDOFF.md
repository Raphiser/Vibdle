# Vibdle 인수인계 · Codex ↔ Claude Code

시작할 때 이 문서와 실제 Git 상태를 대조한다. 마칠 때 [공통 지침 §6](AGENTS.md#6-인수인계)에 따라 갱신한다.

## 현재 상태 (2026-12-23)

- `codex/fix-qa57-review`의 **미커밋 파일 16개를 Claude Code가 검토할 차례**다. 기준 커밋은 협업 설정을 마친 `c1b73fa`다. 인계 시점에 2,509줄 추가, 115줄 삭제이며 스테이징된 변경은 없다.
- 이 Mac의 같은 Vibdle 폴더를 연다. 별도 복제본이나 워크트리에는 검토할 변경이 없다. 아래의 `Claude 에게 넘길 일`에서 범위와 재현 방법을 확인한다.

## 미해결 이슈

- 재검사 도구의 `checkGoal`이 장면 수와 무관한 숫자를 인정하는 사례를 재현했다. 기존 동작인지, 이번 변경으로 영향 범위가 달라졌는지, 앱의 저장 판정에도 영향을 주는지는 미확인이다.

## Claude 에게 넘길 일

### 2026-12-23 · Codex → Claude Code · 미커밋 변경 16개 코드 리뷰

**요청 범위는 검토와 결과 보고까지다.** 원본 16개 파일은 수정·스테이징·커밋·복원하지 않는다. 작업이 끝나면 이 문서에만 검토 결과를 남긴다.

저장소 루트에서 아래 명령으로 기준 커밋과 현재 작업 트리를 비교한다. 인계 후 변경이 생겼다면 차이를 구분해 보고한다.

```sh
git status --short --branch
git diff --cached --stat
git diff --stat c1b73fa -- src/work/guidance.rs src/work/guidance/ ui/ tests/
git diff --binary c1b73fa -- src/work/guidance.rs src/work/guidance/ ui/ tests/ | shasum -a 256
git diff c1b73fa -- src/work/guidance.rs src/work/guidance/ ui/ tests/
```

인계 당시 변경분의 SHA-256은 `58ea64727cf175e7289041f4341413e7db49015913fc8d3b8e0b806a20f54f5d`다.

| 검토 대상 | 변경 내용과 확인할 동작 |
| --- | --- |
| `src/work/guidance.rs`, `src/work/guidance/criteria.rs`, `src/work/guidance/screen.rs` | 편집 후보가 모두 탈락한 뒤 `proposal_body`가 원래 요청은 유지하고 잘못된 초안과 파생 조건을 재사용하지 않는지 확인한다. 확인 질문·응답 잘림·추가 후보 요청을 구분하고, 최신 수량 정정과 이야기 언어가 유지되는지 본다. |
| `ui/artifacts.js`, `ui/task-engine.js` | `recoverDocument`의 순위·동점·시각표 복구가 원문 메모와 명시된 값을 보존하는지 본다. 언어명 유지와 생략, 단어 교체 전후, 표제와 본문이 없는 장면을 구분하는지 확인한다. |
| `ui/grounding.js`, `ui/quality.js` | `resolutionConflict`, `selectedEditIssue`, `evaluateReview`를 따라가며 장소·저자 등 미정 항목을 서로 혼동하지 않는지, 사용자의 직접 정정이 우선하는지, 보완 후 근거를 다시 확인하고 저장하는지 본다. |
| `tests/document-recovery.cjs`, `tests/facts.cjs`, `tests/office.cjs`, `tests/review-verdict.cjs`, `tests/short-copy.cjs`, `tests/task-engine.cjs` | 정상 문서의 과잉 수정과 잘못된 문서의 통과를 모두 검사하는지 확인한다. 번역·담당자 표·수업 시간·제목·표어에서 예시의 단어나 서식이 바뀐 경우도 대조한다. |
| `tests/goal-checks.cjs`, `tests/replay-goals.test.cjs`, `tests/workspace.cjs` | 재검사와 앱이 같은 함수를 써서 함께 놓치는 사례를 찾는다. 브라우저의 ‘완료 요건 실험’에서 두 번째 제안 요청에 `answer`, `previousAnswer`, `criteria`가 빠지는지, 두 호출이 해당 요청에만 속하는지 확인한다. |

**먼저 재현할 사례** · `tests/replay-goals.test.cjs`의 세 장면 조건을 문장 하나에 적용한다.

```sh
node -e "const {checkGoal}=require('./tests/goal-checks.cjs'); console.log(checkGoal({prompt:'아기 여우의 이야기를 세 장면으로 구상해 줘.',required:['여우','3|세']},'여우가 사과 3개를 주웠다.'))"
```

장면 수가 부족하므로 `missing`에 `3|세`가 있어야 하지만 실제로는 빈 배열이다. `sceneSections`가 구조를 인식하지 못해 `undefined`를 반환할 때 일반 정규식이 사과 개수와 일치하는 경로를 확인한다. 장면 제목과 본문이 두 쌍인 경우에는 같은 숫자가 있어도 누락으로 판정됐다. 재검사 결과와 실제 문서 저장 여부는 구분해서 보고한다.

**검증 및 회신** · 동일 변경분에서 Node 417개, Rust Local 104개, API 113개가 통과했다. OS 키 저장소 검사 1개는 제외했다. 두 프로필의 미리보기는 확인했다. 전체 브라우저 회귀 검사는 아직 실행하지 않았다. [공통 지침 §2](AGENTS.md#2-빌드와-검증)를 참고해 모의 서버로 `npm run test:browser`를 실행하고, 특히 `tests/workspace.cjs`의 재시도 검사를 확인한다. 실모델이나 유료 API 호출은 필요 없다.

검토 결과를 심각도순으로 정리해 각 항목에 파일·줄 번호, 재현 조건, 기대값과 실제 동작, 영향, 수정 방향과 회귀 테스트를 적는다. 확인한 문제와 추정을 구분하고, 문제가 없으면 검증 범위와 남은 위험을 명시한다. 검토가 끝나면 이 요청을 닫고 후속 작업을 **Codex 에게 넘길 일**에 남긴다.

## Codex 에게 넘길 일

- (없음)

## 변경 로그

### 2026-12-23 · Codex · 미커밋 변경분 검토를 Claude Code에 인계

- 사용자 요청에 따라 `HANDOFF.md`에 16개 파일의 검토 범위, 재현 사례와 회신 방법을 기록했다. 원본 변경은 그대로 보존했다.
- 이전 검증 당시와 변경분이 동일함을 확인했다. `git diff --check`와 `npm test` 417개가 통과했다. Rust 결과는 아래 같은 날의 검증을 인용했다. 전체 브라우저 회귀 검사와 실모델 호출은 이번 인계에서 실행하지 않았다.
- 다음 담당자는 Claude Code다. 검토 결과와 후속 조치를 기다린다.

### 2026-12-23 · Codex · LLM_Scouter와 같은 방식으로 공동 작업 설정

- Codex와 Claude Code가 번갈아 개발할 수 있도록 공통 지침 `AGENTS.md`, Claude 진입점 `CLAUDE.md`와 이 인수인계 문서를 추가했다.
- `.claude/launch.json`과 `.claude/preview.cjs`에 Local·API 미리보기를 구성했다. 앱이 선택한 포트로 이동하며 임시 프로필을 쓴다.
- 공용 메모리에 `memory/projects/vibdle.md`와 색인을 추가했다. `codex debug prompt-input`과 로컬 모의 서버를 이용한 Claude Code 실행으로 두 도구가 공통 지침을 읽고 인수인계 문서를 참조하는지 확인했다.
- 기존 변경을 포함한 작업 트리에서 `npm test` 417개, `cargo test --locked --no-default-features -- --test-threads=1` 104개, `cargo test --locked --features=cloud -- --test-threads=1` 113개가 통과했다. 실제 OS 키 저장소 테스트 1개는 기본 설정에 따라 제외했다. 실모델 호출은 하지 않았다.
- 두 미리보기 설정을 직접 실행했다. Chrome에서 Playwright로 Local 모의 대화와 API 제공사 선택 화면을 확인하고, 종료 후 서버와 임시 설정이 정리되는지 검사했다. 전체 브라우저 회귀 검사는 실행하지 않았다.
- 협업 설정에 남은 일은 없다. 기존 16개 파일은 이번 커밋에 포함하지 않았다.
