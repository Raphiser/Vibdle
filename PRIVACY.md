# Vibdle by Raphiser · 데이터 저장과 전송 안내

Vibdle v0.1.1 Beta · [English summary](#english-summary)

**업무 대화와 개인 기록은 이 기기에 암호화되지 않은 파일로 저장됩니다.** 같은 운영체제 계정이나 해당 폴더에 접근할 수 있는 사람은 내용을 읽을 수 있습니다. 공용 기기에서는 민감한 자료를 다루지 마세요.

브라우저 화면과 CLI는 이 기기에서 실행됩니다. 브라우저는 실행할 때마다 정해지는 `http://127.0.0.1`의 임시 포트로 엔진과 통신합니다. 실행 주소의 `?key=` 값은 한 번만 쓸 수 있고, 연결된 브라우저만 화면을 열 수 있습니다. 연결 정보는 앱을 종료하면 쓸 수 없게 됩니다. 터미널에 표시된 새 주소를 다른 사람에게 보내지 마세요. Vibdle은 개발자 서버를 거쳐 모델에 연결하지 않으며, 개발자에게 사용 통계나 대화 로그를 자동 전송하는 기능이 없습니다.

## 어디로 전송되나요?

| 기능 | 받는 곳과 전송 시점 |
| --- | --- |
| **Local** | 설정한 PC 또는 사설망의 모델 서버에 연결합니다. 화면을 열거나 연결을 확인할 때, 사용 중 상태를 갱신할 때 모델 목록이나 서버 부하를 조회할 수 있습니다. 여러 서버를 등록하면 작업별로 배정된 서버가 달라질 수 있습니다. |
| **API** | 선택한 OpenRouter, OpenAI 또는 Anthropic에 직접 연결합니다. OpenRouter를 쓰면 선택한 모델의 제공사도 요청을 처리할 수 있습니다. 서비스에 접속하면 접속 IP 등 통신 정보가 전달됩니다. |
| **개인 비서** | 일정·일기·메모의 저장과 검색, 개인 대화는 기기에서 처리합니다. 이 기능은 입력한 내용과 검색 결과를 모델이나 외부 도구로 보내지 않습니다. 업무 대화에 직접 복사하면 업무 전송 범위에 포함됩니다. |

**API 연결과 질문 전송은 별도 단계입니다.** 웹 화면을 열면 이전 설정을 읽습니다. 저장된 키가 있어도 이 페이지에서 연결을 선택해야 외부 모델 목록을 조회합니다. OpenRouter 공개 목록 조회에는 키를 보내지 않습니다. OpenAI와 Anthropic 목록 조회에는 해당 키를 보냅니다. 새 키를 적용하면 키가 맞는지 그 제공사에 한 번 확인합니다. 이때 키만 보내고 대화나 질문은 보내지 않습니다. CLI에서 제공사를 지정해 모델 목록·질문·진단 명령을 실행하면 웹 확인창 없이 연결될 수 있습니다.

### 업무 대화와 첨부

- 질문을 보내면 모델 ID, 질문, 실행 지침과 함께 **현재 대화의 이전 질문·답변 최대 8쌍**이 포함될 수 있습니다. 처음 요청과 수정 사항, 선택 이력, 작성 중인 결과물도 사용할 수 있습니다. **API 제공사를 바꿔도 대화는 유지됩니다.** 새 제공사에 이전 내용을 보내고 싶지 않다면 **새 대화**에서 시작하세요.
- API 웹 화면의 첫 전송 안내에서 제공사, 모델, 이전 대화 수와 첨부 목록을 확인하세요. **보낼 질문 확인**에서 실제 질문을 볼 수 있습니다. 같은 대화에서 같은 연결과 모델로 일반 질문을 이어 가면 다시 묻지 않고 전송할 수 있습니다. 새 대화, 연결·모델 변경, 새 첨부 시 다시 확인합니다.
- 첨부 문서는 브라우저에서 읽습니다. 전송을 허용하면 **파일명과 추출한 텍스트** 또는 **다시 인코딩한 이미지**가 모델에 전달됩니다. 문서는 파일명을 눌러 보낼 내용을 편집할 수 있습니다. 원본 파일, 추출문 전체나 이미지 데이터를 별도 첨부로 대화 파일에 보관하지 않습니다. 다만 파일명, 질문이나 답변에 옮겨진 내용, 인용문과 결과물 버전은 남아 후속 요청에 포함될 수 있습니다.
- 한 번 보내도 작업 분할·취합, 완료 조건과 선택지 생성·검증, 교정, 이어 쓰기, 재시도, 검토 등으로 **추가 요청과 비용**이 발생할 수 있습니다. 검토에는 이전 초안이나 최종 답변이 포함될 수 있습니다. 저장 전 원문 대조에 문서 내용을 다시 보낼 때는 별도로 확인합니다. 중단해도 이미 전송된 자료나 실행한 도구 작업은 회수되지 않습니다.
- **고급 설정 → 처음 쓰는 모델 자동 설정**을 켜면 모델을 처음 사용한 뒤 합성 자료로 추가 진단을 실행할 수 있습니다. 초기값은 Local에서 켜짐, API에서 꺼짐입니다. 수동 종합 진단은 등록된 MCP 서버를 시작하고 도구 목록도 조회할 수 있습니다.

### 서버와 도구

Local도 다른 기기의 서버에 연결할 수 있습니다. 이 기기의 루프백을 벗어나 모델이나 HTTP 도구에 인증 키를 보낼 때는 HTTPS가 필요합니다. 인증 없이 사설망에서 HTTP를 쓰면 질문, 첨부 내용, 도구 인수와 응답이 암호화되지 않습니다.

등록한 도구의 이름·설명·입력 형식, 스킬 설명과 선택한 스킬 본문, 도구 결과가 모델에 전달될 수 있습니다. REST·MCP 서버에는 해당 호출의 인수와 설정한 인증 정보가 전달됩니다. GET 인수는 주소에 포함되어 서버 로그에 남을 수 있습니다. 연결 시험, 목록 조회와 스킬 가져오기도 해당 서버에 요청을 보낼 수 있습니다.

자동 선택과 승인 설정에 따라 도구를 매번 묻지 않고 실행할 수 있습니다. 로컬 MCP 실행 파일은 현재 OS 계정 권한으로 실행되며 자체적으로 파일이나 네트워크에 접근할 수 있습니다. 신뢰하는 도구만 등록하고 확인할 수 있는 경우 전송할 인수도 검토하세요.

## 기기에 무엇이 남나요?

| 운영체제 | Local 기본 폴더 | API 기본 폴더 |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\Vibdle\local` | `%LOCALAPPDATA%\Vibdle\openrouter` |
| macOS·Linux | `~/.vibdle/local` | `~/.vibdle/openrouter` |

`VIBDLE_CONFIG_DIR`를 설정하면 지정한 폴더 아래의 `local`과 `openrouter`를 사용합니다. API 제공사 세 곳이 `openrouter` 폴더를 공유합니다. 구버전에서 업그레이드하면 새 기본 폴더가 없을 때 기존 `~/.rizz` 또는 `%LOCALAPPDATA%\RizZ`를 새 경로로 옮깁니다.

| 저장 위치 | 남는 정보 |
| --- | --- |
| `conversations-v1.json` | 웹 업무 대화와 대화형 CLI 기록, 제목, 질문과 답변, 확인 질문, 첨부 파일명, 사용한 도구와 작업 정보, 결과물 버전과 검토 내역 |
| `personal-conversations-v1.json`, `personal-v1.json` | 개인 비서 대화와 기록함의 일정·일기·메모를 각각 저장 |
| `templates-v1.json`, `extensions-v1.json` | 업무 양식, 등록한 스킬 본문, 도구 주소·실행 인수·인증 환경 변수 이름 등. 직접 만든 `mcp.json`과 `skills/`도 확인하세요. |
| `servers-v1.json`, `cloud-selection-v1.json` | Local 서버 설정, API 제공사와 마지막으로 선택한 모델 정보 |
| `model-state-v1.json`, `auto-diagnosis.json` | 서버와 모델별 설정·진단 결과, 자동 진단 설정 |

대화를 전송하기 전에 질문부터 저장하므로 요청이 실패해도 기록이 남을 수 있습니다. 마지막으로 연 대화 정보는 `.selection` 파일에도 남습니다. 대화형 CLI의 `/resume`은 이전 업무 대화를 이어서 사용합니다. `/clear`와 **새 대화**는 이전 기록을 보관합니다. 단발성 CLI 명령과 비대화형 입력은 업무 대화 파일에 저장하지 않습니다.

### 브라우저와 초안

업무 입력창의 미전송 초안과 첨부 유무는 탭의 `sessionStorage`에 저장되어 새로고침 후 복원될 수 있습니다. 파일은 다시 첨부해야 합니다. 개인 비서 미전송 초안은 탭 메모리에만 있으며 새로고침하면 사라집니다. 화면 테마, 글자 크기, 언어, 토큰 한도, 대화 선택지 등은 브라우저 저장소와 설정 쿠키에 남을 수 있습니다. 설정 쿠키의 유효 기간은 최대 1년입니다.

### 로그와 사본

명령행 인수와 출력은 셸 기록, 터미널 화면이나 직접 저장한 로그에 남을 수 있습니다. 내려받은 문서, 내보낸 대화, 클립보드, 백업·동기화 폴더에도 사본이 남을 수 있습니다. 모델이나 도구 운영자가 보관하는 요청 기록은 해당 운영자에게 확인하세요.

## 키 보관과 삭제

- **Local**에서 화면에 입력한 서버 키는 엔진 메모리에만 둡니다. `VIBDLE_LOCAL_API_KEY`는 기본 서버 주소에 사용합니다. HTTP 도구에는 `VIBDLE_TOOL_`로 시작하는 별도 환경 변수 이름을 지정합니다. 대화, 명령행 인수, URL이나 도구 설정 본문에 키 값을 넣지 마세요.
- **API**에서 키 저장소를 사용할 수 있으면 웹 입력창의 저장 옵션이 기본으로 선택됩니다. 이번 실행에서만 새 키를 쓰려면 해제하세요. 이미 저장한 키를 교체하면 저장 값도 바뀝니다. 임시 키를 쓰려면 기존 저장 키를 먼저 지우세요.
- 키는 제공사별로 macOS 키체인, Windows 자격 증명 관리자 또는 Linux Secret Service에 저장합니다. 기존 저장소 식별자는 `Vibdle Cloud`입니다. `VIBDLE_CONFIG_DIR`를 지정하면 경로별로 별도 항목을 사용합니다. `VIBDLE_KEY_STORAGE=memory`로 실행하면 기존 항목을 읽거나 새로 저장하지 않으며, 기존 항목은 그대로 남습니다.
- 웹 화면은 저장된 키를 우선 사용하고, CLI는 환경 변수 → 저장된 키 → 대화형 숨김 입력 순으로 사용합니다. CLI 숨김 입력도 저장소를 사용할 수 있으면 기본적으로 저장합니다. `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`에서 불러온 값은 자동 저장하지 않습니다.

### 앱을 제거하기 전과 후

1. **제거 전**에 **API 연결 관리 → 제공사 선택 → 등록한 키 지우기**를 각 제공사에 반복하세요. 키를 저장할 때와 같은 설정 경로와 OS 계정에서 진행하세요. 환경 변수와 시작 스크립트에 남은 값은 따로 지우세요. 구버전을 썼다면 `VIBDLE_*` 값이 없을 때 대신 읽는 `RIZZ_*` 변수도 확인하세요. 키 자체를 폐기하려면 발급한 서비스에서도 취소하세요.
2. 업무 대화는 **대화 옵션 → 이 대화 삭제**에서 지웁니다. 개인 비서는 **이전 대화**와 **기록함**에서 각각 삭제하세요. 한쪽을 지워도 다른 쪽에 같은 내용이 남을 수 있습니다.
3. 브라우저 탭을 닫고 실행 창에서 `Ctrl+C`로 엔진을 종료하세요. **Windows 앱을 제거하거나 macOS 앱 폴더를 지워도 설정·대화 폴더와 저장한 키가 남습니다.** 필요한 자료를 먼저 백업한 뒤 위 경로에서 지우려는 프로필 폴더만 삭제하세요. API 폴더를 지우면 세 제공사의 기록이 함께 지워집니다.
4. 브라우저의 `127.0.0.1` 사이트 데이터, 다운로드·내보내기 파일과 백업도 별도로 확인하세요. 사이트 데이터를 모두 지우면 같은 주소를 쓰는 다른 로컬 앱에도 영향을 줄 수 있습니다. 기기에서 삭제해도 이미 서버에 전송된 자료는 삭제되지 않습니다.

## 제공사별 안내 · Provider policies

사용하기 전에 해당 서비스와 선택한 모델 제공사의 이용 조건, 데이터 처리와 보관 정책을 확인하세요.

| Service | Terms | Privacy |
| --- | --- | --- |
| OpenRouter | [이용약관](https://openrouter.ai/terms) | [개인정보처리방침](https://openrouter.ai/privacy) |
| OpenAI | [서비스 계약](https://openai.com/policies/services-agreement/) | [개인정보처리방침](https://openai.com/policies/privacy-policy/) |
| Anthropic | [상업 이용약관](https://www.anthropic.com/legal/commercial-terms) | [개인정보처리방침](https://www.anthropic.com/legal/privacy) |

보안 문제는 [비공개 신고 안내 · Security policy](https://github.com/Raphiser/Vibdle/security/policy)를 참고하세요. 공개 이슈에 키, 대화 파일, 원본 로그나 민감한 화면을 올리지 마세요.

## English summary

- **Browser access** uses a one-time `?key=` in the printed address. Only a connected browser can open the UI, and access ends when the app stops. Do not share the new address shown in the terminal.
- **Local** connects to your computer or configured private network servers. Model listings and load checks may run automatically. HTTP traffic is unencrypted. Authentication keys require HTTPS outside loopback. Personal assistant records and searches stay on your device unless you copy them into a work request.
- **API** connects directly to OpenRouter, OpenAI or Anthropic. In the web UI, connecting or requesting a public list shares your IP. OpenRouter's public list uses no key. OpenAI and Anthropic require a key for model listings. Applying a new key sends it once to that provider to check that it works, without any conversation content. CLI commands may connect without a web prompt. OpenRouter may route requests to the selected model's provider. Check the policy links above.
- **Work requests** may include up to eight prior exchanges, document names and extracted text, re-encoded images, instructions, tool results and document versions. Switching API providers keeps your conversation. Start a new chat to avoid sharing earlier context. Follow-ups, extra model calls, reviews, diagnostics and tools may run without another prompt and may incur charges. Local MCP programs run with your OS account's permissions.
- **Storage** uses unencrypted files under `%LOCALAPPDATA%\Vibdle` on Windows or `~/.vibdle` on macOS and Linux, unless overridden by `VIBDLE_CONFIG_DIR`. Local uses `local` and all API providers share `openrouter`. Interactive CLI chats share web work history. File names and quoted content can remain in history. Work drafts use browser session storage. Unsent personal drafts stay in tab memory. Preferences may use local storage and cookies.
- **Removal** leaves history, settings and saved credentials behind. Before uninstalling, clear each provider's saved key in API connection settings. OS credential storage is on by default when available. `VIBDLE_KEY_STORAGE=memory` skips vault access without deleting old entries. Clear environment variables separately and revoke keys with the issuer. Delete personal chats and records separately. Stop the engine before deleting a profile folder. Check browser data, shell history, logs, exports and backups. Local deletion does not remove data already sent to other services.
