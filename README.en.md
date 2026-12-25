# Vibdle by Raphiser

[한국어](README.md) · **English** · [Data, storage and deletion](PRIVACY.md#english-summary) · [Security reports](https://github.com/Raphiser/Vibdle/security/policy)

Turn meeting notes into action items, draft a weekly report or polish an email. The personal assistant can save and find schedules and notes even before you connect a model.

**[User guide](docs/user-guide.en.md)** · [Download](https://github.com/Raphiser/Vibdle/releases) · [Try the meeting notes example](docs/user-guide.en.md#turn-meeting-notes-into-a-table)

![Vibdle Local home screen with a message box and shortcuts for meeting notes, weekly reports and email](docs/images/vibdle-home.png)

Vibdle is a Rust-based generative AI tool. **Vibdle Local** connects to a vLLM or SGLang server on your computer or internal network. **Vibdle API** runs on your computer and connects to OpenRouter, OpenAI or Anthropic with your own API key. Neither edition requires a cloud infrastructure account. The web UI and CLI support MCP, skills, and REST APIs. Vibdle can split a task across up to three concurrent subagents and saves model diagnostics and run settings on the device.

[Windows x64 installer](#installation-on-windows-x64) · [Air-gapped server setup](#using-vibdle-on-an-air-gapped-network) · [Vibdle API on Mac](#using-vibdle-api-on-mac)

The web UI binds to an ephemeral port on `127.0.0.1` and prints the address in the terminal. The `?key=` value at the end works once. After a browser connects, the terminal prints a new address for opening Vibdle in another browser. A browser that has not connected sees only instructions when it opens the address without `?key=`.

On first launch after an upgrade, Vibdle moves the old default settings directory to `~/.vibdle`, or to `%LOCALAPPDATA%\Vibdle` on Windows. An existing destination or an explicitly configured settings directory stays in use. The new `VIBDLE_*` environment variables take precedence over their legacy names.

## First request

Type a request into the centered composer, pick one of the three illustrated starters or open **더보기** for all six. **단계별로 시작** walks you through task selection, input and review. Changing the task keeps your draft and attachments. Send when ready. Use **메뉴 열기** at the top left to reach the sidebar and advanced settings. **가가** enlarges prompts, replies and tables, and remembers your choice in this browser on the default loopback host.

Ordinary documents have save and copy controls above the text. When a review is on hold, check the warning before saving. For meetings with a pending location, **장소 입력하기** prepares an editable follow-up in the composer. Save reusable instructions under **업무 양식**. The standard choices are **알아서 처리** (Auto), **도구 없이 답변** (Basic) and **원문과 다시 대조** (Deep review). Check cited sources and their context before relying on a result. Some nearby retraction phrases cause the app to withhold a positive verdict. The same model performs the review.

Copy text or tab-separated tables, save a reply, export a conversation from the top menu, shorten a response or regenerate it. Regeneration uses the original question and preceding turns with the current settings. Stopping prevents new work. Previously dispatched calls may still complete. Check tool effects before retrying.

### Resume a conversation

- Vibdle saves submitted questions, answers and document versions on this device and reopens the last work conversation at startup. Use **최근 작업** or **대화 옵션 → 대화 검색** to search titles and messages. **새 대화** starts fresh and keeps previous threads. **대화 옵션 → 대화 이름 바꾸기** renames a thread, and the list shows when each was last saved. **대화 옵션 → 이 대화 삭제** asks for confirmation before deletion.
- Opening a conversation never replays a request or runs a tool. A follow-up may include up to eight message pairs from that thread. Check for side effects before repeating an interrupted request. Drafts stay in the browser tab. Reattach original files as needed. File names and excerpts quoted in replies may remain.
- Archives are plain text in `~/.vibdle/` or `%LOCALAPPDATA%\Vibdle` on Windows. Set `VIBDLE_CONFIG_DIR` to override this root. Local uses the `local` subdirectory. All API providers share `openrouter`. Work chats use `conversations-v1.json` and personal assistant chats use `personal-conversations-v1.json`. Anyone using the same OS account can read them. Keep secrets out of messages.
- Each save request can hold up to 8 MiB and each archive up to 32 MiB. Conflicting updates or oversized writes leave existing data intact. Save any needed text separately before deleting old conversations. Export work conversations with **대화 옵션 → 대화 파일로 저장**. User templates persist in `templates-v1.json`.

- The last selection uses a small `.selection` file. Search includes the current document and displays its version. Exports mark interrupted or truncated answers. Only complete exchanges enter ordinary follow-up requests.
- If a save conflicts before sending, preview the latest thread or copy the draft into a new conversation. Retry a failed result save before closing the tab. This does not repeat the model call. Turning suggestions off preserves existing clarification questions.
- When a record is malformed or its ID is duplicated, valid records open in read-only mode. Export needed work threads, quit Vibdle, copy the original archive and restore a known good backup.
- Document checks record the document and rule versions and time of review. Vibdle checks all cited lines for event times and runs local checks on older reviews. A new model review requires explicit action.

### Personal assistant

Day-only replies use the previously requested month or week. Invalid dates and contradictory times require clarification. Records and chat history save separately. If a history write fails, open the unsaved thread in the same tab and choose **대화만 다시 저장** to retry without creating another record. For conflicts, view the saved thread before saving a separate copy.

Open **개인 비서** from the web UI header or sidebar. This separate Korean-language chat works without an AI connection or API key. Questions and records stay on the device and are excluded from model requests and work tools. **업무로** returns to the work chat.

| Kind | Save one entry | Ask in a fresh conversation |
| --- | --- | --- |
| Event | 다음 주 수요일 오후 3시에 김부장님과 회의 있어. | 다음 주 일정이 어떻게 되지? |
| Diary | 오늘 일기: 퇴근길에 산책을 했다. | 오늘 일기 보여줘. |
| Memo | 설비 A의 이상 원인은 온도 센서 불량이었어. 기억해 둬. | 설비 A의 이상 원인이 뭐였지? |

Use the prefixes `일정:`, `일기:` or `메모:` to specify a category. Verify the saved date and text on the card. Reply with a date for an undated event, or type “취소” to cancel. Weeks start on Monday and use the device calendar. Use explicit times such as “오후 3시” or “15:00”. For hours 1 to 7 without 오전 (AM) or 오후 (PM), the assistant asks before saving. When a month and day have passed, a yearless event defaults to next year. Calendar sync and reminders are unavailable.

Negated and cancelled events do not create a new appointment. Ambiguous requests offer search and add actions. The **이전 대화** panel lists in-progress personal drafts in this tab. They are kept in memory and disappear on reload or tab close.

The assistant restores the last conversation and pending questions. **새 대화** starts a new thread. Use **이전 대화** to open or delete older threads. Deleting a conversation keeps library records. Editing or deleting a library entry leaves the original conversation text intact. Delete both to remove both copies. Retrieval uses local dates and keyword matching. **기록함** lets you search by text, category or ISO date, edit individual entries and confirm deletions.

The plain-text file is `~/.vibdle/local/personal-v1.json` or `%LOCALAPPDATA%\Vibdle\local\personal-v1.json` on Windows. The Vibdle API profile uses a separate `openrouter` directory. `VIBDLE_CONFIG_DIR` overrides the parent folder. Entries are limited to 64 KiB each and 16 MiB per profile in total. People using the same OS account can read the file.

### Guided follow-ups

Broad requests can trigger short clarifications before a model call. Pick a direction, use **알아서 진행** to proceed with reasonable assumptions or type a custom answer. Clear requests go straight to the model. The latest response offers contextual next steps. If a draft exists, the app asks before adding a choice to it.

- The first option is recommended. Use **선택지 보기** to jump to choices below long replies. **선택 변경** revisits decisions from the last eight turns without undoing earlier actions. Report audience and email tone are remembered within the chat.
- **처음 요청과 선택한 내용 보기** shows the task and selections. When a chain of choices exceeds eight exchanges, the browser keeps the first exchange and the latest seven within size limits. The model is asked to address missing work, check source facts and complete the deliverable. Similar edits are grouped, while distinct replies to a question are preserved.
- When a reply is recognized as a clarification, choose an answer or use **답변 입력**. To save the question itself, use **실행 정보 → 질문만 저장**. Progress, cancellation and tool approval are separate for concurrent requests in different browser tabs.
- **다른 형식** offers a report, email, table, checklist or summary even when those formats are missing from the recommendations. Follow-ups use the conversation and do not automatically resend attachments. Check numbers and causal claims against your sources.
- Starting a report or email without source material offers a local blank template (**빈 양식 만들기**) or a practice example generated by the model. **도구 없이 계속** can recover from missing answer text or invalid planning. After confirmation it sends a single basic request and preserves the selected mode. File and external-send confirmations still apply. In automatic mode, a copied plan example or a malformed plan for a selected follow-up can trigger a new text-only answer from the same model before tools run. This recovery is limited to requests without attachments or explicit extensions.
- **그래프로 보기** can chart a numeric column in any suitable answer table with 2–30 data rows. It runs locally in the browser.
- **AI가 정한 완료 조건** expands the model's checklist. With guided choices enabled, eligible text answers add up to one potentially billable checklist request to the selected model. It uses the current task's requests and selections, excluding prior drafts and original attachments. Quoted sources must occur in the requests. Plain lists are also supported. Ambiguous chat input is checked for continuity. Long threads prioritize the first request and up to four recent manual corrections within the eight-turn window. If the model cannot supply checks, the review uses the original request. Images, explicit tools and manually split tasks retain their separate paths.
- Before display, the model checks candidate buttons against the goal, direct edits and result. This includes clarifications, inline options and additional suggestions. Screening adds one potentially billable request and can retry once for a truncated or invalid response. It can select only IDs of already filtered options, has no tools and receives no attachment originals. No accepted options means local alternatives or direct typing. **실행 정보** shows counts.
- **AI가 제안하는 다음 단계** displays model-written requests. A click binds the visible request to a review, correction, document edit or a scoped line edit. Unless the answer already contains enough suggestions, the same model receives excerpts from the original goal, recent requests, the previous answer, the latest request and the completed result. A complete set in the reply avoids a separate generation call. If suggestions arrive separately, you can copy a completed reply and its tables from the preview while you wait. Otherwise, this adds one potentially billable call, with at most one more generation if suggestions are cut off, malformed, purely stylistic or too few. The budget accounts for model metadata and observed reasoning usage, subject to user and advertised server limits. Vibdle tracks latency, truncation and reasoning usage in memory per server and model, separately for criteria, suggestions, screening, intent checks, reviews and rechecks. These calls request reduced or disabled reasoning where supported. The app respects mandatory reasoning, drops explicitly rejected options and adjusts later timeouts and budgets. **실행 정보** shows how suggestions were generated or why they were unavailable. Original attachments and images are excluded. Quotes in replies may be included.
- If a selected edit repeats the last direct answer verbatim, the same model can receive one additional, potentially billable text-only revision request. This cannot replay tools. The usage panel includes the call.
- For analysis focus, announcement channel, report audience or email tone, the app asks a question and the selected model drafts contextual choices. **기본 선택지** switches back to the built-in set. You can also type a response.
- Use **다른 AI 제안** for new ideas based on the same conversation. Recently displayed labels are excluded. **이전 제안** restores the preceding list. Neither action changes the reply or an unsent draft.
- Each clarification or new set may add up to two billable calls. Vibdle API asks first. Declining keeps the existing options. Unsent drafts and original attachments are excluded, though quotations in earlier answers may be included. A blank template without source material remains local.
- The suggestion call cannot execute tools. On failure the answer stays available with local alternatives under **기본 선택지**. Source and file controls, review warnings, recovery and **다른 형식** are local. The app confirms guided requests to external APIs and guided tool execution.
- After choosing a model suggestion to refine one part, use **전체에 반영** to request a complete draft with the latest edits. It uses the available chat history and leaves downloaded files unchanged. This app control starts another potentially billable request.
- Set **고급 설정 → 대화 선택지** to four (default), three or off. The browser remembers this per profile. Disabling returns pending clarification text to the composer. CLI behavior is unchanged.

### Task and version history

- Guided text work retains the original request, direct amendments and decisions separately from the current document. The task panel shows active changes. A choice reuses the checklist, while a direct correction can replace outdated conditions.
- Planning may add one billable tool-free request per eligible text response. It includes the task, direct corrections, checklist, current draft and suggestions. The plan can reference screened labels and line ranges. Source files stay out, although the document may quote them.
- Review can run without downloading. Use **비교·복원** to compare versions and restore an earlier document as a new version. Restoration keeps the active goal and invalidates outdated checks and actions. Version history is saved with the conversation on this device. Restoration does not reverse external side effects.
- The browser checks a limited set of explicit constraints such as line counts, quoted boundaries, excluded digits and simple arithmetic. It treats the model's proposed predicates as untrusted. Semantic review still uses the selected model and can miss errors.
- When the initial request clearly reschedules an event, Vibdle checks both the day and the time. It replaces a simple mistaken range between those two times with a change arrow and retains the raw reply. A length requirement for a note above or below a table applies separately to that note.
- For a single CSV or TSV with one numeric column and an optional label column, the browser can check the requested total, mean, minimum and maximum over all rows, including zeros, and weekday labels for extrema. Ambiguous columns, filters and unsupported layouts rely on regular review. The browser can also check a processing rate and remaining count from explicit totals. These checks do not replace final review.
- Incomplete evidence can show the affected condition or a citation count. Line references that include a blank line, table divider or missing line cannot validate a document.
- For source-based Korean writing, the browser checks selected decision states, commitments, reported causes, dates, quantities and follow-up assignments against the original user request, direct edits and attachments. Prior AI answers and suggestions are not primary sources. A narrow redundant purchase-decision clause can be removed while keeping the original reply available. Other suspicious claims trigger a warning. For an explicit sentence cap on the whole reply, punctuation-based counts include greetings. These Korean-language checks can miss or misclassify claims. Review before saving checks revisions again and can withhold automatic download. Direct copy and unreviewed download remain available.
- The check compares times, dates, amounts and counts in the reply with those in the Korean request, and looks for values swapped between two items. When a discount, fee, VAT or simple interest has one base amount and one rate, the browser calculates the result and compares it. Calculations with several steps can still slip through.
- These language-specific checks and model review can miss unsupported claims. Creative work, calculations and proposed schedules have exceptions. Check the original before sending an important document.

### Office tasks

- Production spreadsheets use local column detection for the initial choices. **팀장님께 핵심만 보고** requests a report with conclusions and next steps first. Select a table and a measure in the chart to compare matching monthly columns. Totals are separate. Rate calculations and the optional budget calculator run locally. Changing headcount does not change the document.
- Eligible first-turn notices with an explicit limit of at most 200 characters use a shorter path. It skips model-generated criteria, suggestions and planning. Request suggestions on demand. Explicit tools, attachments and deep checks retain their normal handling.
- **더보기** contains rewrite and regenerate controls. The local connection help button copies a fixed symptom without addresses, keys or documents.

### Review on save

Review retries, revisions and puzzle checks share three requests per review. An unresolved review blocks automatic download. For conflicting event times, compare both times and jump to the highlighted sentence. The work conversation is saved separately.

- Report and mail variants trigger an audience or tone question only when still needed. Ambiguous writing choices can add one model request containing the task and selected label.
- **검토 후 저장** on the latest complete answer checks it against the original goal, subsequent requests and choices. It can include up to two earlier drafts from the same task for editing context. The selected model can revise the result and recheck it, up to three potentially billable text requests in total. Except for short notices, an initial pass with a checklist gets a second reading without the first verdict or previous drafts. A revision clears suggestions made for the old text. Vibdle API asks first. The check uses no tools. Saving an approved answer again makes no new request.
- For checklist reviews the model links each condition to a line or quotation from the candidate. The browser verifies that every reference exists and shows excerpts under **검토 근거**. Missing references and unverified revisions pause the download. A real quotation can still support an incorrect conclusion.
- Extracted text stays in page memory for review. Sending it again requires confirmation of the named documents. Images, unavailable sources after a refresh, excessive input and inconclusive checks leave the draft intact and pause automatic download.
- **더보기 → 현재 버전 그대로 받기** downloads the displayed version without review. **실행 정보 → 검토 전 원문 저장** downloads the complete pre-review document when the review changed it. Restore missing review sources via **자료 다시 선택** and confirm the text before permitting a separate review request. Turn the check off in **고급 설정 → 저장 전 AI 검토**. Earlier answers, partial results, blank templates, manually split tasks and blocked deep reviews keep their existing save behavior. The reviewer can make mistakes. Check important claims against the source.

### Attachments

Changing an attachment or tool while a request is being prepared stops that submission. Check the updated selection and send again. Failed clarification saves retain the draft. After reloading the tab, reattach the file or choose to continue without it.

Select a file, drag it into the window or paste an image. Click its name to review the content. The limits are six files, 16 MB each and 65,536 bytes for the question plus extracted text. Manual splitting does not support files.

- The browser extracts editable text from PDFs with text layers (up to 150 pages), DOCX, XLSX, CSV, TSV, TXT, MD and JSON. Check for missing pages, table order, dates, and cached formula values. Hidden XLSX rows, columns and sheets are left out and counted. Click the filename to include them. Vibdle also reports PDF pages with unreadable text and documents locked by a password or DRM. No OCR or macro execution. Document requests require approval for all tool calls.
- Basic supports one PNG, JPEG or WebP image with a compatible model. The browser scales and re-encodes the image as JPEG. If the model does not advertise its capabilities, check image support before sending.
- Attachments are omitted from subsequent history. Reattach them after refresh or for further analysis. Answers and quotes may still contain excerpts.

## Using Vibdle API on Mac

Vibdle is an independent open-source project. It ships without API keys or models. Requests go from your device to your chosen provider. Review its terms, pricing and data handling policies before use. The MIT license does not grant access to external services.

- [OpenRouter](https://openrouter.ai/terms) requires users to be at least 18. If OpenRouter is the active provider and has no configured key, click **키 없이 공개 모델 목록 조회** to load the public list. This discloses your IP address. Check the terms and data handling practices of the selected model provider as well.
- For direct access to [OpenAI](https://openai.com/policies/services-agreement/) or [Anthropic](https://www.anthropic.com/legal/commercial-terms), use only your own authorized API key.
- Only submit material you can share externally. Exclude personal or confidential information. Review generative AI responses for errors before use.

The confirmation lists the provider, model, actual number of previous exchanges and attachments. Expand the prompt to check the assembled question. Ordinary follow-ups in the same chat with the same model use this approval. New chats, attachments and provider or model changes ask again.

On an Apple Silicon Mac, extract `Vibdle-API-macOS-arm64.zip` and run **Vibdle API.command**. You can also run the launcher from the project checkout. Keep it alongside the `dist` directory.

1. Open **API 선택 및 키 등록** and choose OpenRouter, OpenAI or Anthropic. The first launch defaults to **OpenRouter**. Review the host, terms, privacy policy and costs. Opening the UI, reloading it or selecting a provider does not request its model list. Stored preferences alone do not authorize a connection.
2. Enter the provider's key, leave **macOS 키체인에 저장** checked and click **API 키 적용 및 연결**. For a configured key, click **연결하고 모델 조회**. OpenAI and Anthropic receive the key when listing models. OpenRouter receives no key for the public list. Applying a key checks it once with the provider, without calling a model or adding a charge, and reports a rejected key or a used-up limit right away. Vibdle loads it automatically on subsequent launches under the same Mac account. Uncheck the box for a one-time key. Keys held only in memory by an earlier version need to be entered once in the new version.
3. Keep the suggested model or choose a chat model from the provider's list. The public OpenRouter list is available without a key. Tool support, image support and output limits vary by model.
4. Use **메뉴 열기 → API 연결 관리** to register another key or switch back to a saved provider. Enter a new key to replace the saved one for that provider. Click **등록한 키 지우기** and confirm to remove its entry from this device. To revoke the key itself, use the provider's account controls.

The header shows the current provider and model. Click it to change models. Vibdle remembers one model per provider, including manually entered IDs. If a previously listed model disappears, the UI asks you to select another one. If the key is missing, the provider stays selected and the UI prompts for a key.

Vibdle stores the provider, model IDs and manual entry flags in `~/.vibdle/openrouter/cloud-selection-v1.json`. Setting `VIBDLE_CONFIG_DIR` changes the parent of the `openrouter` directory.

CLI commands that request models or generate answers connect directly to the provider. Check the destination before running them. Connection and AI notices go to standard error. Generated answers are marked in the UI and conversation exports. Individual generated documents use `AI생성` in their filenames to preserve the original Markdown, code and tables.

### API key storage

- Vibdle stores a separate entry for each provider under the original service name `Vibdle Cloud` in the [macOS Keychain](https://developer.apple.com/documentation/security/keychain-services) with iCloud synchronization disabled. A custom `VIBDLE_CONFIG_DIR` uses a separate set of entries scoped to its path. Keys are excluded from app settings and browser storage. Saved values never populate the password field.
- If macOS asks for access, check the application and item names before allowing it. Check Keychain access and unlock status on errors. Failed writes and deletions in the web UI leave the current connection in place. Run with `VIBDLE_KEY_STORAGE=memory` to skip all vault reads and writes.
- The web UI prefers a saved key and falls back to the environment variables below. Environment values are never saved automatically. Clearing a key in the app leaves environment variables intact, so they can supply it again on restart. The CLI checks the environment first, then saved keys, then a hidden prompt. It saves keys entered at that prompt by default. Keep keys out of command-line arguments and the repository.
- API builds on Windows use [Credential Manager](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw). Linux builds require [secret-tool](https://manpages.debian.org/bookworm/libsecret-tools/secret-tool.1.en.html) and Secret Service for persistence. Without a supported store, keys last for the current run. The Local build's server key handling is unchanged.

| Provider and API guide | Environment variable |
| --- | --- |
| [OpenRouter](https://openrouter.ai/docs/quickstart) | `OPENROUTER_API_KEY` |
| [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) | `OPENAI_API_KEY` |
| [Anthropic (Claude)](https://platform.claude.com/docs/en/api/openai-sdk) | `ANTHROPIC_API_KEY` |

Switching providers keeps the current work conversation. Check the destination before sending. The request can include up to eight previous message pairs and, for ongoing tasks, the original goal, changes, selected actions and results. Start a new chat (**새 대화**) to keep previous messages separate. Test with public or synthetic data. Calls can incur charges, so automatic diagnostics on first use are off by default.

Vibdle API continues to use `~/.vibdle/openrouter/` for existing settings and personal assistant entries. You can look up the same records in the personal assistant after switching providers. The assistant keeps entries and lookup results on the device. Model settings are keyed by provider endpoint and model ID.

Press `Ctrl+C` in the server terminal to stop Vibdle. The `api ui` launcher and interactive `api chat` share the last selection. An explicit provider takes precedence. One-shot commands such as `models` and `ask`, and noninteractive scripts, continue to use OpenRouter when the provider is omitted. Replace `MODEL` with an ID from the corresponding provider's `models` command.

~~~sh
./dist/vibdle-api api ui --open
./dist/vibdle-api api models
./dist/vibdle-api api anthropic models
./dist/vibdle-api api openai chat MODEL
./dist/vibdle-api api openrouter ask MODEL 'Hello'
~~~

Interactive CLI chat saves completed turns to the same work archive as the web UI. Use `/history` to list threads and `/resume 1` to select a thread for the next prompt. Use `/clear` to start fresh while keeping previous threads. One-shot commands and piped input do not save conversations. Use `/probe` to test tool calling. Use `/help` to list the commands. Exit with `/quit`, `/exit` or `Ctrl+D`; an empty line is ignored. A server error does not end the chat. `--version` prints the version.

- Starting `chat` without a model ID shows numbered candidates. Enter a number or an ID, or `/models` for the full list. An ID that is not listed must be entered twice.
- Terminals on macOS and Linux accept long questions and multi-line pastes as one question. Press `Enter` after pasting to send. The terminal must support bracketed paste.
- The Windows console also takes lines pasted together as one question. If the pasted text ends with a line break, it is sent without pressing `Enter`. Several lines typed ahead while a reply is in progress are also joined into one question.
- Piped input reads one question per line.
- Mistyped commands such as `/help save` or a lone `/` stay on the device. A question that starts with a path, such as `/etc/hosts explained`, is still sent.
- `deep` ends with a verdict on standard error: `확인됨` (confirmed), `문제 발견` (issues found) or `보류` (unverified), with the reason. An unverified answer is still printed and the exit code is 0.

## Agent diagnostics

In **Settings → Advanced → Automatic setup for new models** (**설정 → 고급 설정 → 처음 쓰는 모델 자동 설정**), enable or disable automatic diagnostics. They are on by default for the air-gapped profile and opt-in for Vibdle API. Vibdle saves this preference in `auto-diagnosis.json` for each profile. If there is no saved preference, `VIBDLE_AUTO_DIAGNOSE=0` disables the air-gapped default.

- The app and interactive CLI (`chat`) use shared defaults the first time you run a model without saved diagnostics or settings. They run diagnostics in the background after handling the request. Browsing or selecting models does not trigger diagnostics. One-shot CLI commands read existing settings and exit.
- With automatic server selection, diagnostics cover the models actually used by the main agent and subagents. Vibdle runs the check once on the first assigned server for each connection and model ID. It checks different models in sequence and shares the same three execution slots with diagnostic inference.
- After diagnostics finish, Vibdle saves a recommended run mode, output limit, and language correction setting. Language choice, streaming, and automatic continuation retain their previous values. The new settings take effect on later requests. Requests in progress and manually saved settings are preserved.
- Vibdle keeps shared defaults if it cannot connect during diagnostics. An existing result prevents automatic reruns. Use **Settings → Advanced → Agent diagnostics** (**설정 → 고급 설정 → 모델 점검**) to inspect the result and rerun diagnostics manually. If the app closes before saving the result, it retries on the next use.

To run diagnostics manually, choose a model and select **Run diagnostics** (**모델 점검 실행**). Apart from listing models, Vibdle sends up to five sequential requests with synthetic data. Each request uses up to 2,048 output tokens, subject to the model limit. External API calls can incur charges. If the first request fails, Vibdle skips subsequent inference calls and continues local checks.

- Checks cover model connectivity, response speed, task planning in JSON, subagent calculation and reporting, Korean script mixing, language correction, a test tool round trip, skill loading, MCP connectivity, the concurrency cap, and model limits. Timing covers the entire first request. If the server omits the output token count, Vibdle displays elapsed time only. This short diagnostic is an indicator of expected behavior and can differ from actual workloads.
- Vibdle starts registered MCP servers for initialization and listing only. Diagnostic model requests exclude user conversations, external skill contents, and MCP catalogs. The test runs a single calculation specified by built-in instructions. It does not execute tasks proposed by the model. Six local test tasks verify the cap of three concurrent runs.
- Vibdle recommends **Auto** when planning, reporting, extensions, and execution slots pass their checks and the recommended output limit is at least 1,024 tokens. It otherwise recommends **Basic**, and withholds a recommendation when it cannot connect. Server tool calling support is reported separately from planning in JSON. Choose **Deep review** when the importance of the task warrants it.
- The recommended output limit is the lowest of half the context window, the server output limit, and 16,384 tokens. If the context length is unknown, the recommendation is capped at 8,192 tokens. A synthetic sentence checks that language correction can remove disallowed characters while preserving quantities.

### Per-model records and settings

Vibdle saves the latest diagnostic result and timestamp on the device. Choose **Apply to this model** (**이 모델에 적용**) after manual diagnostics to save the mode, token limit, streaming, automatic continuation, reply language, and language correction settings. Manual edits to these settings persist through subsequent diagnostics.

Vibdle restores settings when you select the same connection and model ID, including after restarting the app and browser. Restoring settings needs no model call. **Clear model settings** (**모델 설정 해제**) restores shared defaults, and **Delete diagnostic record** (**진단 기록 삭제**) removes the last result. Rerun diagnostics if a deployment or extension setup has changed while keeping the same address and model ID.

The default files are `~/.vibdle/local/model-state-v1.json` and `~/.vibdle/openrouter/model-state-v1.json`. Set `VIBDLE_CONFIG_DIR` to change the root directory. Records are keyed by inference server address and model ID and survive changes to the UI port or API key. Vibdle excludes API keys, conversation text, and user skill contents from these files. Earlier settings saved only in browser tabs are outside the per-model records.

The CLI commands `./dist/vibdle-local diagnose MODEL`, `./dist/vibdle-api api diagnose MODEL`, and the chat command `/diagnose` use the same records and return JSON with `checks` and a `verdict`. The CLI uses saved output and language settings unless environment variables override them. An explicit model ID uses the mode of the invoked command. `@vibdle-auto` prioritizes the assigned model's saved Basic, Auto, or Deep review mode. `probe` and `/probe` check the tool round trip only.

## Run modes

Choose a mode under the composer. In a narrow window, click the current mode name to switch. New conversations start in **Auto** unless a model has its own settings.

| Mode | Behavior | CLI |
| --- | --- | --- |
| Basic (**기본**) | The selected model answers directly and skips task delegation and MCP calls. | `ask`, `chat` |
| Auto (**자동**) | The model answers simple requests directly or delegates and combines results. It can add a deep review when you request cross-checking or important evidence conflicts. | `work` |
| Deep review (**심층 검증**) | A separate context reviews the finished draft, including direct answers. If it finds an issue, it revises the draft once and reviews it again. | `deep` |

Auto and Deep review apply [vibdle-core](skills/vibdle-core/SKILL.md) starting at the planning stage. Vibdle adapts the core principles of pstack. [Original notice](skills/vibdle-core/PSTACK-LICENSE.txt) A request can split into up to 32 tasks. Workers, reviews, and revisions share **three concurrent execution slots**. Choose manual splitting under **고급 설정 → 실행 모드 및 수동 분할**. Both clients accept 1–32 manual tasks of up to 65,536 UTF-8 bytes each. A worker waits up to 120 seconds for a slot. Users may cancel queued work. An upstream server may still complete a request already sent.

Expand the review record below a reply to see issues and cited evidence. Review uses the same model in a separate context. The engine checks that quotations appear in the user request, draft, or tool output. A matching quotation does not establish the truth of the conclusion. Review skips external commands and tool calls. Missing evidence or a failed review is marked as unresolved.

A delegated request usually takes one model call per task plus two calls for planning and synthesis. Deep review adds one review call and, when needed, two calls for revision and rechecking. These can increase API costs. The draft is displayed after completion of the review process.

Register MCP servers, skills, and REST APIs in **Tools and skills → Add** (**고급 설정 → 도구 및 스킬 관리 → 추가**). Selection is automatic by default. In Auto or Deep review, the agent matches the request against the descriptions of registered items. To require an item, click its name to insert it into the composer. For example, enter `$brief @stats.summary Write a weekly report with the sum and average of 100, 120, and 140.` MCP servers registered through the UI require approval before execution by default. REST requests other than GET always require approval. The selected provider may receive the selected skill contents and tool results. [Extension settings and examples (Korean)](docs/extensions.md)

## Reply language

Choose **Settings → Reply language** (**설정 → 답변 언어**). Vibdle saves settings separately for the air-gapped and Vibdle API profiles and applies changes on the next request.

- **Detect input language** is the default. Korean questions allow Hangul and English and filter Chinese characters and expressions. English questions allow English only. Other questions allow the detected language and English.
- **Korean and English only** limits replies to Hangul and English for all input languages. This is useful when you paste foreign-language material into the air-gapped profile.
- Language detection runs on the device. It excludes quotes, links, skill names, and tool names. A message with no language cues, such as a number-only request, uses the most recent user message with a detected language. If there is no such message, Vibdle allows Korean and English. Short text and languages that share a script can be misclassified.
- **Automatically correct mixed-language output once** is on by default. If Vibdle detects disallowed characters, it pauses streaming from that point and asks the same model to correct the reply once. It skips tool re-execution. Vibdle API correction can incur an additional charge. If correction is disabled or Vibdle cannot correct the text safely, it replaces the affected section with `[filtered]`.

In the CLI, use `VIBDLE_LANGUAGE=auto` (default) or `VIBDLE_LANGUAGE=ko-en`. Set `VIBDLE_LANGUAGE_REPAIR=0` to disable correction.

## Token limits and continuation

- Use **Advanced → Token settings** (**고급 설정 → 답변 길이**) or click the token count in the detailed view. The default output limit for Basic and each agent request is **16,384** tokens. **Analysis and coding** sets **32,768**. Custom values range from 1 to 1,048,576. Each connection profile saves its own values.
- The web UI uses the maximum output and context window from the model catalog. It estimates tokens for inputs and history and drops older turns first when needed. If the server omits the limits, the UI shows them as unavailable. Limits can vary with the tokenizer and deployment configuration.
- Basic shows an estimate while generating and then shows server-reported usage and the actual requested limit. Reasoning tokens can count against the output limit. Disable **Streaming in Basic and Auto** for servers without streaming support.
- When the output limit is reached, Vibdle keeps the text received. **Continue generating** (**이어서 생성**) sends one more request with the original question and the tail of the partial answer. If there is no answer text, raise the limit and choose **Regenerate** (**다시 생성**). Automatic continuation makes one extra call in Basic mode when partial answer text is available. In shared settings this applies to the current tab only. Per-model settings persist after restart. Vibdle API continuation can incur charges.
- Set `VIBDLE_MAX_TOKENS=32768` before starting the CLI to set a different output limit. During a conversation, use `/continue` to continue. The CLI and web engine cap output using both the catalog and user settings for ask, chat, agents, work and deep. The CLI warns when a manual model has no verified limit. A single tool probe caps output at 2,048 tokens per request and skips truncated tool calls.

## Using Vibdle on an air-gapped network

When a different tab changes the server configuration, confirm the new destination before resending. Local API clients should send the retrieved `keyRevision` with server edits and model requests. An omitted revision is treated as the initial revision 0. A stale revision returns HTTP 409 and requires confirmation of the new destination.

On Apple Silicon, extract `Vibdle-Local-macOS-arm64.zip` and run **Vibdle Local.command**. On Windows, use the [Windows x64 installer](#installation-on-windows-x64). For a single server open **사내 AI 연결**. Administrators can set `VIBDLE_LOCAL_BASE_URL` and `VIBDLE_DEFAULT_MODEL` to preselect an available model. Manage multiple servers under **고급 설정 → 사내 AI 서버 관리**.

**Protect credentials.** Use HTTPS with a trusted certificate for other machines. Local model servers and REST or MCP tools reject authenticated HTTP outside loopback. Unauthenticated intranet HTTP can expose prompts, attachments and results. HTTP on this computer's loopback address is supported.

1. Edit the default server row and add up to 16 servers with **Add server** (**서버 추가**). Use addresses such as `https://llm.intranet.example:8000/v1`. Enter a key only in the server row that needs it.
2. Choose **Check connections and load** (**연결 및 부하 확인**) to inspect models and load per server. A server with one model is automatically eligible for routing. For servers with multiple models, specify the model ID to use for automatic routing.
3. Save the settings and choose **Automatically select the least busy server** (**여유 서버 자동 선택**) in the advanced model picker. This can choose a different model for each request. Selecting a specific model ID limits routing to servers that provide it. Each reply shows the server and model that ran the request. Use `@vibdle-auto` for automatic routing in the CLI.

Vibdle queries each server's `/v1/models` and `/metrics` endpoints and can reuse results for up to one second. It compares queued requests first and running requests second. When metrics are unavailable, Vibdle uses zero as the unknown queue count and estimates load from the tasks it has assigned. Ties favor measured load and rotate among equivalent servers. Connection timing is informational. [vLLM metrics](https://docs.vllm.ai/en/stable/design/metrics/) · [SGLang metrics](https://github.com/sgl-project/sglang/blob/main/docs/docs/references/production_metrics.mdx)

A server that fails to return a model list is used after the others if Vibdle has seen its models before. A connection error, timeout, HTTP 429, or HTTP 5xx blocks new assignments to that server for 10 seconds, growing to at most 60 seconds if failures continue. If no other server is available, Vibdle still sends the request to a paused server. Vibdle skips retries for already-sent tasks. The main agent stays on its server through synthesis and review. The limit of three concurrent subagents applies across all servers.

### Per-model settings with automatic routing

- The main agent and each subagent receive a separate server assignment. Vibdle looks up saved settings for the assigned model ID and current server list. It uses the request's shared defaults when a model has only diagnostic results or no saved settings. Settings for the main agent's model do not change the defaults for other models.
- The browser honors your selected mode. To restore automatic mode selection for new chats in this tab, enable **서버 자동 선택 시 배정된 모델의 저장 모드 사용** in advanced settings. Your explicit choice still takes precedence. The main agent uses saved output limits, reply language, and correction settings. The browser also uses saved streaming and automatic continuation preferences for Basic. Continuation keeps the assigned model ID. Model limits and the remaining context can reduce the actual output allowance.
- Automatic and manual task splitting both use each worker model's own output, language, and correction settings. Each worker handles its assigned task without further delegation. Manual splitting runs only when you select it.
- The reply and subagent details show the actual server, model, source of settings, and token settings. The composer keeps the shared default for the next request. If you chose an explicit model ID, subagents also run on servers that offer that same ID.

Vibdle saves the server list in `~/.vibdle/local/servers-v1.json`, or below `local` in `VIBDLE_CONFIG_DIR`. Keys entered in the UI stay in memory, so re-enter them after restart. If the file is damaged, Vibdle still opens and shows where the file is. Saving servers again keeps the original as `servers-v1.damaged-<time>.json`. Saving an empty server list returns to the single-server environment configuration. `VIBDLE_LOCAL_API_KEY` applies only to a server matching the default address. Diagnostics for an explicit model ID stay on one server. Multi-server diagnostics and applied settings are grouped by the server address list and model ID. Reordering servers retains the same records.

### Separating reasoning on the server

For models that print their reasoning, such as Qwen3 or DeepSeek-R1, separate it from the answer on the server. Both vLLM and SGLang take `--reasoning-parser` with a name that matches the model, for example `--reasoning-parser qwen3`. Check your server version's documentation for the supported names. Without it, Vibdle still removes the text before `</think>`. A model that starts reasoning without an opening tag may briefly show it as answer text in its first reply.

Deploy the target platform's **vibdle-local** build on an air-gapped network. Its connections are limited to the local profile. Both builds start with the local profile by default and keep the selected connection profile for the running session.

~~~sh
export VIBDLE_LOCAL_BASE_URL='http://127.0.0.1:8000/v1'
./dist/vibdle-local ui
./dist/vibdle-local models
./dist/vibdle-local chat 'MODEL_ID_FROM_SERVER'
./dist/vibdle-local probe 'MODEL_ID_FROM_SERVER'
~~~

Open the printed address after running `ui`. On macOS and Windows, `ui --open` opens the default browser. Set `VIBDLE_LOCAL_API_KEY` when the server requires authentication. The address must end in `/v1`. Allowed addresses include loopback, private IPv4, and IPv6 ULA. Model requests go directly to the configured server with proxies and redirects disabled. Apply the approved server list and network policy for your deployment.

## Conversations and agent activity

The **작업 진행 상황** panel in detailed view (**고급 설정 → 상세 화면**) shows the assigned server and model ID for each task. Automatic splitting sends a start event. Manual splitting polls about every 0.4 seconds. Tasks waiting for a turn show **Waiting for server assignment** (**서버 배정 대기**). Assignment information remains available after a task finishes. The Vibdle API profile shows the service and requested model ID. Provider load is unavailable in that profile.

In the air-gapped profile, **Server load** (**서버 부하**) shows running requests, queued requests, and tasks assigned by this Vibdle engine. The Vibdle count includes main-agent assignments for synthesis and review and can overlap with the server's running count. Read the two counts separately. When `/metrics` is unavailable, the running and queued columns display **—**. The UI distinguishes connection failures from temporary assignment pauses after errors.

During a task the table refreshes every two seconds, and while idle it refreshes every 15 seconds. Assignment changes also trigger a refresh. Tabs share load measurements for up to one second. Closing the panel or hiding the tab pauses polling from that view.

The browser and CLI use up to eight previous message pairs. The CLI tool probe uses synthetic requests and up to two model calls to verify that a temporary code returns correctly. It requires a model with structured tool calling.

For manual splitting, choose **고급 설정 → 실행 모드 및 수동 분할 → 수동 분할** and enter one task per line. Agent activity shows queued, running, completed, and failed tasks. Each UI server accepts one batch, with up to three tasks running concurrently. Each task calls its model once in a separate context. Other tasks continue when one fails, and results appear in input order. Vibdle processes that use the same temporary directory share the three subagent execution slots.

~~~sh
./dist/vibdle-local agents MODEL 'First task' 'Second task' 'Third task' 'Fourth task'
~~~

The UI starts with the operating system theme. The theme button in the top bar switches between light and dark.

MCP supports stdio and Streamable HTTP. You can write skills directly or import SKILL.md files. REST tools support fixed URLs and OpenAPI 3 JSON imports. [Extension settings (Korean)](docs/extensions.md)

## Installation on Windows x64

Download the desired installer and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/Raphiser/Vibdle/releases). Before publication, see **Artifacts** in a successful [Windows workflow](https://github.com/Raphiser/Vibdle/actions/workflows/windows.yml) for the same commit.

| Windows 10 and 11 x64 installer | Start menu | Default location |
|---|---|---|
| `Vibdle-Local-Windows-x64-Setup.exe` | Vibdle Local | `%LOCALAPPDATA%\Programs\Vibdle` |
| `Vibdle-API-Windows-x64-Setup.exe` | Vibdle API | `%LOCALAPPDATA%\Programs\Vibdle API` |

1. In PowerShell, compare `Get-FileHash .\Vibdle-*-Setup.exe -Algorithm SHA256` with the release checksums. The installers are unsigned. Transfer only the verified Local installer to an air-gapped network.
2. Run the installer, then open the matching Start menu entry. Both editions can coexist under one user account without elevation. Installation and UI startup work offline with an installed browser and require no separate runtime or model. If the browser does not open, copy the whole printed address, including everything after `?key=`.
3. For **Local**, add a reachable vLLM or SGLang server in **사내 AI 연결**. For **API**, select a provider and apply your own API key in **API 선택 및 키 등록**. Optional key storage uses Windows Credential Manager. API sends prompts and attachments to the selected external service over the internet. Charges may apply. Use only public material.

Press `Ctrl+C` in the console to stop the app. Uninstalling through **Installed apps** preserves settings and conversations in `%LOCALAPPDATA%\Vibdle` under `local` for Local and `openrouter` for API. Set `VIBDLE_CONFIG_DIR` to override the parent directory. To remove a saved API key, use **API 연결 관리** before uninstalling.

## Verify a release

Starting with v0.1.1 Beta, a tagged build checks all four packages and runs the browser tests before generating SHA256SUMS.txt. GitHub [attests the original packages and the checksum file](https://github.com/Raphiser/Vibdle/attestations). Verify the downloaded file using GitHub CLI. Replace the filename with your package name to verify it directly and use the tag for your release.

```sh
gh attestation verify SHA256SUMS.txt -R Raphiser/Vibdle --source-ref refs/tags/v0.1.3-beta --signer-workflow Raphiser/Vibdle/.github/workflows/windows.yml
```

Compare the SHA-256 for the package you downloaded against its line in the verified list. Use `shasum -a 256 filename` on macOS or `Get-FileHash -Algorithm SHA256 filename` in PowerShell. The Windows installer has no publisher signature. macOS packages have no Developer ID signature or Apple notarization.

## Windows build and tests

Push to `main`, open a pull request or select **Actions → Vibdle builds → Run workflow**. Browser regression, Apple Silicon packaging and Windows x64 jobs run on the same commit in parallel. The Windows jobs run Rust tests, compile each executable with a static C runtime and build the installers using Inno Setup. Each job installs under a path containing spaces and Korean characters, verifies notices and shortcuts, opens the UI and checks settings after uninstall. Local tests Korean chat and recovery with a loopback model. API tests startup without a real key.

Manual builds use stable Rust with `rust-docs`, the x64 MSVC tools, Python 3.9+, PowerShell 7.4+ and Inno Setup 6. Use `--no-default-features` for Local and `--features=cloud` for API. After each build, pass the corresponding `-Profile local` or `-Profile api` to both `packaging/windows/package.ps1` and `smoke-test.ps1`. Use separate output directories. The [workflow](.github/workflows/windows.yml) includes the full commands and test prerequisites.

## Build and verify

On Apple Silicon, run `sh build.sh release` to package both engines and create SHA-256 manifests beside the ZIP files. Run `sh build.sh verify` to recheck both packages against the sources, embedded UI, review rules and engine binaries. The verifier starts both extracted engines in temporary profiles. To share a ZIP with others, build it with `sh packaging/macos/release-public.sh`. It removes the build computer's folder paths from the binaries, and `verify` fails if any remain.

To build from source, install stable Rust and Cargo and the platform TLS development libraries. When the checkout contains a project-local Rust toolchain under `.build`, `build.sh` finds it automatically. Otherwise it uses the system Cargo.

~~~sh
./build.sh local
./build.sh api
cargo test --locked --no-default-features
cargo test --locked --features cloud
~~~

Tests need loopback socket access. A simulated LLM and a real stdio MCP process verify conversations, automatic delegation, skill handling, tool calls, and synthesis. Prepare the dependencies for the target platform before deploying to an air-gapped network.

With Node.js 22, Chrome, and Python 3, build both profiles, run `npm ci --ignore-scripts`, `npm test` and `npm run test:browser`. CI installs the matching Chromium revision with `npx playwright install --with-deps chromium` and sets `VIBDLE_TEST_BROWSER=chromium`. The browser suite uses temporary profiles and a loopback mock. It skips OS credential storage by default. To test the OS vault with synthetic credentials in a unique temporary scope, run `VIBDLE_TEST_VAULT=1 node tests/cloud-browser.cjs`.

## License

Vibdle's own code and documentation are provided under the [MIT License](LICENSE). Third-party components such as pstack and Lucide retain their original licenses.

Vibdle is an independent open-source project. Its app icon and Fold mascot are based on AI-generated designs made for this project. Third-party service names identify the available connections.

Each macOS ZIP and Windows installer carries its own `licenses/THIRD-PARTY-NOTICES.txt` collected from the locked Cargo runtime and build dependencies for that target and feature set. The same notices include the [Unicode License v3](https://www.unicode.org/license.txt) for Unicode 18.0.0 data used by `unicode-script` 0.5.9. The build toolchain supplies `licenses/RUST-STANDARD-LIBRARY-COPYRIGHT.html`. Install missing documentation with `rustup component add rust-docs`.

Vibdle's MIT text is in `LICENSE` on Mac and `LICENSE.txt` on Windows. Notices for pstack, Lucide, Feather, [browser libraries](ui/vendor/README.md) and the [core-js 3.51.0 code bundled in PDF.js](ui/vendor/core-js-LICENSE.txt) are in `skills/vibdle-core`, `ui` and `ui/vendor` on Mac, and `licenses` on Windows.


### Offline replay

Strict replay reports missing responses and runtime failures separately from unexpected holds. Short suggestion lists are advisory.

`node tests/replay-goals.cjs <run-directory>` checks recorded documents, files, required and prohibited content, citations and hold decisions. Unexpected warnings and holds fail the command. Use `--explore` for diagnostics or `--baseline <file.json>` to supply reviewed exceptions in the form `{"alerts":[{"id":"case ID","issue":"exact message"}],"holds":["expected hold ID"]}`. File and citation mismatches remain separate failures.

Replay reports the original hold reason separately from current local checks. A clean local check never approves an earlier hold. Equivalent form fields and narrowly scoped Korean variations of unknown values and date changes are listed separately. Prohibitions and explicit literals are checked against the original text.

To check proposed revisions, run `node tests/replay-goals.cjs <run-directory> --explore --drafts <drafts.json>`. Map each case ID to the full proposed text. For a single rename starting from a corrected initial draft, supply `{"initial":"corrected first draft","final":"renamed draft"}` as the value. Replay checks the first draft and verifies that only the requested name changed. Candidate errors fail even in exploration mode. The check runs offline and leaves the original files, citations and decisions intact.
