# Vibdle user guide

[한국어](user-guide.md) · **English** · [README](../README.en.md) · [Download v0.1.2 Beta](https://github.com/Raphiser/Vibdle/releases/tag/v0.1.2-beta)

Turn meeting notes into a table, update one detail and save the result. If you don’t have a model server or API key yet, install Vibdle and try [adding an event with the personal assistant](#add-an-event-with-the-personal-assistant).

The interface is in Korean. The **bold Korean labels** below match the controls on screen.

[Install](#install-and-launch-vibdle) · [Local](#connect-vibdle-local) · [API](#connect-vibdle-api) · [First document](#turn-meeting-notes-into-a-table) · [Review and save](#review-and-save) · [Troubleshooting](#troubleshooting)

## Install and launch Vibdle

Both editions open in a browser on your computer. Choose the edition that connects to the AI service you plan to use.

| Connection | Windows 10 or 11 (x64) | Apple Silicon Mac |
| --- | --- | --- |
| **Local** · A vLLM or SGLang server on your computer or private network | `Vibdle-Local-Windows-x64-Setup.exe` | `Vibdle-Local-macOS-arm64.zip` |
| **API** · Your own OpenRouter, OpenAI or Anthropic API key | `Vibdle-API-Windows-x64-Setup.exe` | `Vibdle-API-macOS-arm64.zip` |

1. From **Assets** on the [release page](https://github.com/Raphiser/Vibdle/releases/tag/v0.1.2-beta), download **one file** from the table and `SHA256SUMS.txt`. Local needs a separate model server running to generate documents.
2. In your download folder, run the command below for your system. Compare the result with the value next to the same filename in `SHA256SUMS.txt`. If they differ, stop before opening the file. This release has no Windows publisher signature, macOS Developer ID signature or Apple notarization. You can also [verify the build’s origin](../README.en.md#verify-a-release).
3. On **Windows**, run the installer, then open **Vibdle Local** or **Vibdle API** from the Start menu. On **Mac**, unzip the archive and open **Vibdle Local.command** or **Vibdle API.command**. Keep the `dist` folder beside the launcher. If a warning appears, see [Open a blocked app](#open-a-blocked-app).
4. Leave the command window open while you use Vibdle. If your browser doesn’t open automatically, copy the full `http://127.0.0.1:…` address from that window into your browser. To quit Vibdle, press `Ctrl+C` in the command window.

| Checksum tool | Command to run in the download folder |
| --- | --- |
| Windows PowerShell | `Get-FileHash .\Vibdle-*-Setup.exe -Algorithm SHA256` |
| Mac Terminal | `shasum -a 256 Vibdle-*-macOS-arm64.zip` |

### Open a blocked app

This release isn’t signed or notarized, so your system may block the first launch. Continue **only if the checksum in step 2 matches**. On a work computer, ask your administrator first.

- **Windows** · In the **Windows protected your PC** window, select **More info → Run anyway**. If **Run anyway** is missing, a company policy is blocking the app. Contact your administrator.
- **Mac** · Close the warning and open **System Settings → Privacy & Security**. Scroll down, click **Open Anyway** and enter your Mac password. The button is available for about an hour after you try to open the app. If macOS also blocks the program in the `dist` folder, repeat these steps.

## Connect Vibdle Local

If you see **사내 AI 연결됨** (Connected to internal AI) at the top, skip to [your first document](#turn-meeting-notes-into-a-table).

1. Click **연결 설정** (Connection settings) or open **메뉴 열기 → 사내 AI 연결** (Open menu → Connect to internal AI) at the top left.
2. In **서버 주소** (Server address), enter the model server URL, including `/v1`. For a server running on port 8000 on this computer, use `http://127.0.0.1:8000/v1`. Vibdle’s browser window uses its own port, which can change each time you launch the app.
3. Enter a key only if the server requires one. To send a key to another computer, use an HTTPS address. Local keeps the key until you quit Vibdle.
4. Click **연결 확인 후 저장** (Test connection and save). If **모델 선택** (Choose a model) appears, pick your model.

## Connect Vibdle API

![Vibdle API on first launch, with the button to select a provider and enter a key in the center](images/vibdle-api.png)

1. Click **API 선택 및 키 등록** (Choose a provider and enter a key). OpenRouter is selected by default. Choose your provider and check the destination, terms, data handling and pricing.
2. If you don’t have a key, sign in to your provider and create one. [OpenRouter](https://openrouter.ai/settings/keys) · [OpenAI](https://platform.openai.com/api-keys) · [Anthropic](https://platform.claude.com/settings/keys). Copy it right away, since the full key may be shown only once. Most providers ask for a payment method or credits first.
3. Enter your key only in the **API 키** (API key) field for that provider. When you first add a key, clear the save checkbox to use it for this session only. Saved keys go into Windows Credential Manager or macOS Keychain.
4. Click **API 키 적용 및 연결** (Apply key and connect) and choose a model. Vibdle checks the key once with the provider at no charge. If you already saved a key, click **API 연결 확인 → 연결하고 모델 조회** (Confirm API connection → Connect and list models). OpenRouter’s **키 없이 공개 모델 목록 조회** lets you browse public models without a key. You still need a key to send a request.
5. To change providers or keys, open **메뉴 열기 → API 연결 관리** (Open menu → Manage API connections). Click **등록한 키 지우기** (Remove key) to delete a key from this device. To revoke the key, use your provider’s website.

> **Before sending your first request**, check the provider, model, number of previous exchanges and attachments. Expand **보낼 질문 확인** (Preview request) to read the full prompt. A request can include up to eight previous question-and-answer pairs. Follow-ups may go out immediately. Switching providers keeps your conversation, so start a **새 대화** (New chat) to keep earlier messages private. Reviews and retries may incur extra charges.

## Turn meeting notes into a table

Click **회의 메모 정리** (Organize meeting notes) to fill in the prompt. Press `Shift+Enter` to start a new line, then paste the two lines below. For a guided walkthrough, click **단계별로 시작** (Start step by step), choose a task and add your notes.

```text
독서 모임 안내문은 민지가 6월 8일까지 작성한다.
장소는 아직 정하지 않았다. 예약 담당자와 기한도 미정이다.
```

The notes say that Minji will write the book club announcement by June 8. The venue, the person who will book it and the booking deadline are all undecided.

![The request for a table of decisions, owners and deadlines with the book club notes ready to send](images/vibdle-meeting.png)

1. Below the text box, **알아서 처리** (Auto) lets Vibdle use tools as needed. Choose **도구 없이 답변** (Answer without tools) to skip connected tools or **원문과 다시 대조** (Check against the source again) for an extra review.
2. Click **보내기** (Send ↑) at the bottom right of the text box or press `Enter`. If Vibdle asks for clarification, pick an option or type a reply.
3. Find **안내문 작성** (Write the announcement) in the table. Check that the owner is 민지 (Minji) and the deadline is 6월 8일 (June 8). **June 8 applies only to the announcement.** Correct the table if that date appears as the meeting date or booking deadline. The venue, booking owner and booking deadline should all be marked 미정 (undecided).
4. Now suppose you’ve chosen a venue. In the same chat, send `장소는 도서관 2층으로 확정됐어. 예약 담당자와 기한은 미정으로 유지해 줘.` (“The venue is confirmed as the second floor of the library. Leave the booking owner and deadline undecided.”) Open **결과물 → 비교·복원** (Document → Compare and restore) and check that only the venue changed.

### Attach files

- Click the paperclip **파일 첨부** (Attach file) or drag a file into the window. Click the filename to check the extracted text and remove anything unnecessary. With API, use only material you can share externally.
- Vibdle reads PDFs with selectable text, DOCX, XLSX, CSV, TSV, TXT, MD and JSON. Dates, times and percentages in XLSX files follow the cell format. Rows, columns and sheets that are hidden or filtered out are skipped and counted. Click the filename to include them. For documents locked by a password or DRM, attach an unlocked copy. Save HWP, HWPX, DOC and XLS files as DOCX, XLSX or PDF before attaching them. Vibdle can’t extract text from scanned images in a PDF. You can send up to six files per request, each up to 16 MB. The prompt and extracted text together can contain up to 65,536 bytes.
- To send an image, choose a model that accepts images and select **도구 없이 답변** (Answer without tools). Attach one PNG, JPG or WebP file. [Learn more about attachments](../README.en.md#attachments)

## Review and save

**Vibdle saves conversations automatically on this device.** Download the document separately when you’re ready.

| What you want to do | How to do it |
| --- | --- |
| Download a document | On the latest reply, click **검토 후 저장** (Review and save). If asked to resend the source, check the destination and material. For a reviewed version, click **저장** (Save). |
| Resolve a paused download | If you see **문서 다운로드 보류** (Document download on hold), compare the flagged sentence or **검토 근거** (Review evidence) with the source. To recheck the same draft, click **다시 검토 후 저장** (Review again and save). If you find an error, ask Vibdle to fix it and click **검토 후 저장** on the new reply. |
| Copy a table to a spreadsheet | Click **표 복사** (Copy table), select the first cell and paste. Use **본문 복사** (Copy text) for the whole reply. Headings and tables keep their formatting in Word and Hangul. |
| Resume a task | Open **최근 작업** (Recent work) at the top and choose a conversation. To export the entire chat, use **대화 옵션 → 대화 파일로 저장** (Chat options → Save chat to file). |

The same model writes and reviews the reply. Even after it passes review, check names, dates, figures and decisions against the source. **현재 버전 그대로 받기** (Download current version as is) lets you save a draft even if the review is incomplete.

## Add an event with the personal assistant

Open **개인 비서** (Personal assistant) at the top of the screen, even before you connect a model. The assistant works in Korean. It handles events, diary entries and notes on your device without sending them to a model or external tool.

1. Send `다음 주 수요일 오후 3시 독서 모임` (“Book club next Wednesday at 3 PM”). Check the date and time in the saved event. If you leave out 오전 (AM) or 오후 (PM) for hours 1 to 7, the assistant asks before saving.
2. Click **새 대화** (New chat) and ask `다음 주 일정이 어떻게 되지?` (“What’s on my schedule next week?”). The date depends on your device’s calendar and may differ from the screenshot.
3. Use **기록함** (Records) to find, edit or delete the event. Click **업무로** (Back to work) to return to your work chat. Calendar sync and reminders are unavailable.

![A new personal assistant chat showing the date and time of next week’s book club meeting](images/vibdle-schedule.png)

**Personal chats and records are saved separately.** To remove both, delete the chat from **이전 대화** (Past chats) and the event from **기록함** (Records). Work conversations and personal records stay on your device in unencrypted files after you uninstall Vibdle. [See where data is stored and how to delete it](../PRIVACY.md#english-summary)

## Troubleshooting

| What happened | What to try |
| --- | --- |
| Local can’t connect to internal AI. | Check that your server is running, you’re on the right network and the server URL ends in `/v1`. Click **다시 확인** (Check again). |
| I can see API models but can’t send a request. | Check that you’ve entered a key for the current provider and have access to the model. OpenRouter’s public list is available without a key. |
| The address only shows connection instructions. | Copy the whole address from the terminal window, including `?key=`. It works once. For another browser, use the new address shown in the terminal. |
| Saved server settings cannot be read. | Fix the file named in the message and restart, or save the servers again. The original stays in the same folder. |
| A message says Vibdle has closed and nothing was sent. | Click **작성한 글 복사** (Copy draft), restart Vibdle and paste the text into the new window. |
| An attachment is too large. | Click the file to shorten what is sent. You can attach up to 6 files, each up to 16 MB, and PDFs of up to 150 pages. |
| The source document is missing after a refresh. | On the review screen, click **자료 다시 선택** (Select source again) and choose the same file. For a new request, attach the file again. |
| The reply arrived but the conversation failed to save. | Before closing the window, click **저장만 다시 시도** (Retry saving only). Resending the request could run tools again or incur more API charges. |

[Advanced settings and CLI](../README.en.md) · [Manage your data](../PRIVACY.md#english-summary) · [Report a problem](https://github.com/Raphiser/Vibdle/issues/new/choose)
