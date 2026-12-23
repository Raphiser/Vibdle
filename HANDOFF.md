# Vibdle 인수인계 · Codex ↔ Claude Code

시작할 때 이 문서와 실제 Git 상태를 대조한다. 마칠 때 [공통 지침 §6](AGENTS.md#6-인수인계)에 따라 갱신한다.

## 현재 상태 (2026-12-23)

- `codex/fix-qa57-review`에 진행 중인 변경은 없다. Codex가 만든 16개 파일의 변경과 검토에서 찾은 17건의 수정은 `767dc6f`에, 미상 항목 정정 수정은 그다음 커밋에 있다. 원격에는 푸시하지 않았다.
- Node, Rust 두 프로필, 두 빌드, 브라우저 검사 다섯 개가 통과했다. 화면의 검토 규칙은 34다. 실모델 품질은 이번에 확인하지 않았다.

## 미해결 이슈

- 재검사 도구의 `checkGoal`이 장면 수와 무관한 숫자를 인정하는 사례를 재현했다. 기존 동작인지, 이번 변경으로 영향 범위가 달라졌는지, 앱의 저장 판정에도 영향을 주는지는 미확인이다.

## Claude 에게 넘길 일

- (없음)

## Codex 에게 넘길 일

- (없음)

## 변경 로그

### 2026-12-23 · Claude · 미상이라던 항목을 정정해도 저장이 막히던 문제 수정

- 사용자 요청에 따라 미해결 이슈에 있던 저자 정정 문제를 고쳤다. “저자는 알 수 없어” 뒤에 “저자는 김하늘이야.”라고 정정하면 더는 미상 표시를 요구하지 않는다.
- `ui/grounding.js`의 정정 판독을 `correctedItems`로 분리해 `ui/quality.js`의 미상 표시 검사와 함께 쓴다. 정정과 다른 이름, 정정을 취소한 경우, 정정하지 않은 다른 항목은 계속 막는다. `reviewRuleVersion`은 34다.
- `tests/facts.cjs`에 회귀 테스트를 추가하고, 수정 전에 실패하는 것을 확인했다.
- 검증: `npm test` 432개, Rust Local 105개와 API 114개 통과(OS 키 저장소 검사 1개 제외). 두 빌드를 갱신한 뒤 브라우저 검사 다섯 개를 병렬로 실행해 모두 통과했다. 실모델 호출은 하지 않았다.
- 새로 맡긴 일은 없다. `checkGoal`의 장면 수 이슈는 그대로 남아 있다.

### 2026-12-23 · Claude · 검토에서 찾은 17건 수정 후 기존 16개 파일과 함께 커밋

- 사용자가 Codex에 넘긴 수정을 Claude Code가 직접 하도록 요청했다. 재현 테스트가 실패하는 것을 확인한 뒤 고쳤다.
- 작성 힌트(`criteria.rs`, `screen.rs`): 자동화·운동화와 동화 관련 안내문·제목을 이야기 작성에서 제외했다. 언어명 금지 표현, 개수 힌트 취소, 첫말·끝말 지정의 판단도 바로잡았다.
- 근거 검사(`grounding.js`): 직접 정정한 장소를 인정하되 마지막 정정을 우선한다. 다른 항목의 확정, 사용자가 준 시대·상징, 대표번호와 괄호 있는 번호를 구분한다.
- 결과 검사(`quality.js`, `task-engine.js`, `artifacts.js`): 읽는 때, 편집 버튼 이름, OX 안내, 등장인물 소개, 한 줄 순위, 반복 활동 시간, 구체적인 손상 상태의 오판을 고쳤다. `reviewRuleVersion`은 33으로 올렸다.
- 재검사 도구(`goal-checks.cjs`): 확정한 항목과 관계있는 조건만 누락으로 처리한다. `resolutionConflict`는 충돌한 항목을 모두 돌려주는 `resolutionConflicts`로 바꿨다.
- `facts.cjs`, `replay-goals.test.cjs`, Rust 단위 테스트에 통과할 예와 막을 예를 짝으로 추가했다.
- 검증: `npm test` 431개, Rust Local 105개와 API 114개 통과(OS 키 저장소 검사 1개 제외). 두 프로필의 `cargo clippy -- -D warnings`, `cargo fmt --check`, `git diff --check` 통과. `sh build.sh local`과 `sh build.sh api`로 `dist/`를 갱신한 뒤 `npm run test:browser`의 다섯 검사를 병렬로 실행해 모두 통과했다.
- `installed-browser.cjs`, `cli-terminal.py`, 별도 패키징 검사와 실모델 호출은 실행하지 않았다. 새로 맡긴 일은 없다.

### 2026-12-23 · Claude · 미커밋 변경 16개 검토 후 수정 사항을 Codex에 인계

- 사용자 요청에 따라 코드를 고치지 않고 16개 파일을 검토했다. 새로 생긴 문제 17건의 위치, 재현 입력, 기대값과 실제 동작, 수정 방향을 `Codex 에게 넘길 일`에 적었다.
- 변경한 파일은 `HANDOFF.md`뿐이다. 원본 16개 파일의 변경분 SHA-256이 검토 전후 같음을 확인했다.
- 원본 저장소에서 `npm test` 417개, Rust Local 104개와 API 113개가 통과했다(OS 키 저장소 검사 1개 제외). `cargo fmt --check`, `node --check`, `git diff --check`도 통과했다.
- 임시 복제본에서 두 프로필을 빌드해 `npm run test:browser`의 다섯 검사를 병렬로 실행했고 모두 통과했다(`workspace.cjs` 79개 묶음 포함). 두 프로필의 `cargo clippy -- -D warnings`도 통과했다. 원본의 `dist/`는 갱신하지 않았다.
- `installed-browser.cjs`, `cli-terminal.py`와 패키징 검사는 실행하지 않았다. 실모델과 유료 API는 호출하지 않았다.
- 다음 담당자는 Codex다. 17건을 고친 뒤 16개 파일을 커밋한다. `미해결 이슈` 목록은 바꾸지 않았다.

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
