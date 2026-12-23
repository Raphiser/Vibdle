# Vibdle 인수인계 · Codex ↔ Claude Code

시작할 때 이 문서와 실제 Git 상태를 대조한다. 마칠 때 [공통 지침 §6](AGENTS.md#6-인수인계)에 따라 갱신한다.

## 현재 상태 (2026-12-23)

- 작업 브랜치는 `codex/fix-qa57-review`다. 협업 설정을 시작한 시점의 기준 커밋은 `4bb0419`다.
- 협업 설정 전부터 **미커밋 변경 16개**가 있었다. `src/work/guidance.rs`와 `src/work/guidance/{criteria,screen}.rs`에서 초안 재시도와 편집 조건 검토를 보완했다. `ui/{artifacts,grounding,quality,task-engine}.js`에서 출처·수량·순위·시각·번역·장면 수 등 요청 조건의 검토와 복구를 수정했다. 관련 테스트 파일도 9개 바뀌었다. 이 작업은 협업 설정과 분리해 보존했다.
- 위 변경은 이 작업 트리에만 남아 있다. 이어받을 때 `git diff --stat`과 `git diff`로 범위를 확인한다. 별도 복제본이나 워크트리에는 미커밋 코드가 따라가지 않는다.

## 미해결 이슈

- (없음)

## Claude 에게 넘길 일

- (없음)

## Codex 에게 넘길 일

- (없음)

## 변경 로그

### 2026-12-23 · Codex · LLM_Scouter와 같은 방식으로 공동 작업 설정

- Codex와 Claude Code가 번갈아 개발할 수 있도록 공통 지침 `AGENTS.md`, Claude 진입점 `CLAUDE.md`와 이 인수인계 문서를 추가했다.
- `.claude/launch.json`과 `.claude/preview.cjs`에 Local·API 미리보기를 구성했다. 앱이 선택한 포트로 이동하며 임시 프로필을 쓴다.
- 공용 메모리에 `memory/projects/vibdle.md`와 색인을 추가했다. `codex debug prompt-input`과 로컬 모의 서버를 이용한 Claude Code 실행으로 두 도구가 공통 지침을 읽고 인수인계 문서를 참조하는지 확인했다.
- 기존 변경을 포함한 작업 트리에서 `npm test` 417개, `cargo test --locked --no-default-features -- --test-threads=1` 104개, `cargo test --locked --features=cloud -- --test-threads=1` 113개가 통과했다. 실제 OS 키 저장소 테스트 1개는 기본 설정에 따라 제외했다. 실모델 호출은 하지 않았다.
- 두 미리보기 설정을 직접 실행했다. Chrome에서 Playwright로 Local 모의 대화와 API 제공사 선택 화면을 확인하고, 종료 후 서버와 임시 설정이 정리되는지 검사했다. 전체 브라우저 회귀 검사는 실행하지 않았다.
- 협업 설정에 남은 일은 없다. 기존 16개 파일은 이번 커밋에 포함하지 않았다.
