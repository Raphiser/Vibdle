# Vibdle 작업 안내 · Codex와 Claude Code 공용

두 에이전트는 같은 저장소에서 작업을 번갈아 맡는다. [CLAUDE.md](CLAUDE.md)가 이 파일을 불러오므로 공통 규칙은 여기에서만 관리한다.

## 0. 시작할 때

1. Codex 데스크톱 앱과 Claude Code에서 이 파일이 있는 **Vibdle 저장소 루트**를 연다. 다른 폴더에서 시작했다면 이 파일을 직접 읽는다.
2. [HANDOFF.md](HANDOFF.md)의 현재 상태, 미해결 이슈, 자신에게 넘긴 일과 최근 변경을 확인한다. 이번 사용자 요청을 우선한다.
3. `git status --short --branch`, `git log -3 --oneline`, `git diff`, `git diff --cached`로 브랜치와 기존 작업을 구분한다. 코드와 테스트를 직접 확인하고 기록과 다르면 현재 파일을 기준으로 판단한다.
4. 같은 작업 트리에서 두 에이전트가 동시에 편집하지 않는다. 넘겨받은 작업에 미커밋 변경이 있으면 범위를 확인하고 보존한다.

## 1. 프로젝트

Vibdle(비들)은 Rust로 만든 생성형 AI 업무 도구다. Local은 vLLM·SGLang 등 내부 모델 서버에, API는 사용자 키로 OpenRouter·OpenAI·Anthropic에 연결한다. 두 빌드는 CLI와 웹 화면을 제공한다. 사용법은 [한국어 README](README.md)와 [English README](README.en.md)를 참고한다.

## 2. 빌드와 검증

저장소 루트에서 실행한다. 이 Mac에 설치된 프로젝트 전용 Rust는 아래처럼 활성화한다. `build.sh`는 이 경로를 자동으로 찾는다.

```sh
if [ -x .build/cargo/bin/cargo ]; then
  export CARGO_HOME="$PWD/.build/cargo" RUSTUP_HOME="$PWD/.build/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
export VIBDLE_KEY_STORAGE=memory VIBDLE_AUTO_DIAGNOSE=0 VIBDLE_TEST_VAULT=0
export VIBDLE_CONFIG_DIR="$(mktemp -d)"

npm test
python3 -B packaging/macos/test_package.py
cargo fmt --check
cargo clippy --locked --no-default-features --all-targets -- -D warnings
cargo clippy --locked --features=cloud --all-targets -- -D warnings
cargo test --locked --no-default-features -- --test-threads=1
cargo test --locked --features=cloud -- --test-threads=1

sh build.sh local
sh build.sh api
python3 tests/cli-terminal.py dist/vibdle-local
node tests/installed-browser.cjs dist/vibdle-local local
node tests/installed-browser.cjs dist/vibdle-api api
npm run test:browser
```

- Node.js 22와 Python 3을 사용한다. 브라우저 검사에는 `npm ci --ignore-scripts`로 설치한 Playwright와 Chrome이 필요하다. Chromium을 쓸 때는 [CI 절차](.github/workflows/browser.yml)를 따른다.
- CI는 Rust 1.100.1을 쓴다. 버전을 올릴 때는 `.github/workflows/`의 두 파일을 함께 바꾼다. 새 Node 테스트 파일은 `package.json`에, 새 브라우저 검사는 `tests/run-browser.cjs`에 추가한다. 빠지면 검사가 실패한다.
- 코드 변경 후 Node와 두 Rust 프로필을 검사한다. 웹 화면·연결 흐름을 바꿨다면 두 빌드를 갱신한 뒤 브라우저 검사도 한다. 화면 파일이 실행 파일에 내장되어 있어 기존 빌드에는 수정이 반영되지 않는다. 문서·설정만 바꿨다면 해당 경로와 동작을 검증한다.
- Claude Code의 [미리보기 설정](.claude/launch.json)은 `vibdle-local`과 `vibdle-api`다. 터미널에서도 `node .claude/preview.cjs local` 또는 `node .claude/preview.cjs api`로 실행한다. Local은 고정된 모의 응답을 제공한다. API는 키 없이 초기 화면을 확인한다. 종료하면 임시 프로필이 사라진다.

## 3. 주요 파일

| 작업 | 먼저 읽을 곳 |
| --- | --- |
| CLI, 모델 연결과 라우팅 | `src/main.rs`, `src/provider.rs`, `src/provider/cloud.rs`, `src/routing.rs` |
| 작업 계획, 검토와 재시도 | `src/work.rs`, `src/work/`, `src/agents.rs`, `ui/task-engine.js`, `ui/quality.js`, `ui/grounding.js` |
| 웹 서버, 대화와 파일 | `src/ui.rs`, `src/ui/`, `ui/app.js`, `ui/workspace.js`, `ui/artifacts.js` |
| MCP, 스킬과 REST | `src/extensions.rs`, `src/mcp.rs`, `skills/`, [확장 설정](docs/extensions.md) |
| 테스트와 패키징 | `tests/`, `package.json`, `build.sh`, `packaging/`, `.github/workflows/` |

## 4. 작업 원칙

- Local 빌드의 외부 제공사 차단, API 빌드의 키 보호, 루프백·Origin·세션 검사와 도구 실행 승인을 유지한다. [개인정보 안내](PRIVACY.md)와 [보안 지침](SECURITY.md)을 참고한다.
- 검증은 모의 서버와 임시 설정으로 한다. 실제 모델 호출, 유료 QA, 실제 키 저장소 검사는 사용자가 허용한 범위에서만 한다. API 키, 대화 원문, 첨부 자료와 개인 설정을 로그·인수인계·커밋에 남기지 않는다.
- 사용자가 보는 동작을 바꾸면 한국어·영어 문서의 해당 부분도 맞춘다. 개인 경로와 로컬 산출물은 저장소에 추가하지 않는다.
- 검증 후 이번 작업 파일과 `HANDOFF.md`만 골라 **한 작업에 한 커밋**으로 남긴다. 제목은 `[Codex] 한국어 요약` 또는 `[Claude] 한국어 요약`으로 쓴다. 이전 변경과 분리할 수 없거나 검증이 막힌 경우 상태와 이유를 기록한다. 원격 푸시·릴리스·이력 변경은 사용자가 요청했을 때만 한다.

## 5. 역할 분담

- **Codex**가 일반 기능 구현, 원인이 분명한 버그 수정, 화면·문구·설정·문서 변경 및 회귀 테스트를 기본으로 맡는다.
- **Claude Code**는 원인 불명의 오류, 검토 결과 이상, 스트리밍·동시성 문제, 여러 모듈의 구조 변경, 새 제공사 설계 등 심층 분석을 맡는다.
- 넘길 때 해당 작업의 편집을 멈추고 §6에 따라 기록한 뒤 사용자에게 담당자와 다음 단계를 알린다. Claude가 분석한 뒤 구현이나 검증을 Codex에 돌려줄 때도 같은 절차를 쓴다. 사용자가 직접 지정한 역할과 범위가 우선한다.

## 6. 인수인계

작업을 마치거나 넘길 때 [HANDOFF.md](HANDOFF.md)를 갱신한다.

1. **현재 상태**에 날짜, 브랜치, 진행 중인 변경과 검증 범위를 반영한다. 해결된 이슈와 완료한 인계 항목은 목록에서 내린다.
2. **Claude 에게 넘길 일** 또는 **Codex 에게 넘길 일**에 목표, 증상·재현 방법, 관련 파일과 미커밋 범위, 확인한 결과, 가설과 다음 검증 방법을 적는다. 미해결 이슈와 실제로 맡긴 일을 구분한다. 빈 목록에는 `(없음)`을 쓴다.
3. **변경 로그** 맨 위에 아래 형식으로 추가한다. 실행하지 않은 검사와 실패한 검사도 구분한다.

```md
### YYYY-MM-DD · Codex 또는 Claude · 한 줄 제목
- 요청 사항
- 변경한 파일과 이유
- 검증 명령, 결과 및 실모델 호출 여부
- 남은 일과 다음 담당자
```

## 7. 공용 메모리

이 Mac에서 두 도구의 `workspace-memory` 스킬은 `~/Documents/Codex/Memory_md/agent.md`를 사용한다. 프로젝트 카드는 같은 폴더의 `memory/projects/vibdle.md`다. 위치·목적·역할처럼 오래 유지할 정보만 카드에 반영한다. 진행 중인 작업은 이 저장소의 `HANDOFF.md`에서 관리한다. 공용 메모리가 없는 환경에서도 이 파일과 인수인계 문서로 이어서 작업할 수 있다.
