# Protocol notes

Everything here was reverse engineered from live venice.ai web traffic. These endpoints are undocumented and can change; treat this file as the map of what the code depends on.

> Keep this file in sync with `src/lib/venice.mjs`, `src/lib/emulate.mjs` and `src/lib/server.mjs`. If Venice changes something, the fix belongs in those files and the finding belongs here.

---

## 1. Authentication

```
browser cookie jar                     your machine                Venice
──────────────────                     ────────────                ──────
.clerk.venice.ai  __client  ──read──>  session.json
                                       │
                                       ├── POST clerk.venice.ai/v1/client/sessions/<sid>/tokens ──> JWT (~60 s)
                                       ├── POST outerface.venice.ai/api/app/user/client_attestation/mint ──> token (~5 min)
                                       └── POST outerface.venice.ai/api/inference/chat/agents/ad-hoc
```

* **`__client`** is a Clerk JWT on the `.clerk.venice.ai` host. It is long lived (months) and is the *only* credential needed. The proxy stores it in `session.json` (mode `600`).
* Clerk **rotates** `__client` while it is used. `veneziaFetch()` reads `set-cookie` from every response and rewrites the session file when it changes.
* The session JWT that actually authorises inference lives ~60 seconds. `mintToken()` caches it and refreshes it 15 s before expiry, single-flight so parallel requests share one mint.
* **Only `__client` is sent back - never `cf_clearance`.** `cf_clearance` is bound to the browser's TLS/IP and expires; `__client` alone passes Cloudflare. `user-agent` must look like a real browser (picked from the browser that owns the cookie), otherwise Cloudflare replies `403` with `cf-mitigated: challenge`.
* **The inference host is reached through the system `curl`, not Node's fetch** (`src/lib/curl.mjs`, since 2026-11-04). Cloudflare blocks Node's HTTP client on `/api/inference/*` with an "Attention Required!" `403 text/html` whatever the headers, cookies or TLS options. Measured:

  | client | result |
  | --- | --- |
  | Node `fetch` / `node:https` (default, Chrome cipher list, TLS 1.2 only) | 403 html |
  | `curl --http2` | 403 html |
  | `curl --http1.1` with `accept: text/event-stream` | 403 html |
  | `curl --http1.1` with the user agent as a plain `-H` line (lands after `Accept`) | 403 html |
  | `curl --http1.1 -A <browser UA>`, default `Accept: */*` | **200 SSE** |

  So: HTTP/1.1, the user agent via `-A`, no `accept: text/event-stream` (the backend streams SSE without it), one short-lived curl process per request. Clerk calls still use Node's fetch. `VENICE_WEB_TRANSPORT=fetch|curl` overrides the default `auto` (curl when installed).

  **Linux** (measured 2026-11-16, Ubuntu 24.04 in a VM that shares the public IP of a Mac whose curl passes, same session):

  | client | result |
  | --- | --- |
  | macOS curl 8.7.1 (LibreSSL / SecureTransport) | 5/5 **200 SSE** |
  | Ubuntu curl 8.5.0 / OpenSSL 3.0.13, defaults | 0/5 403 html |
  | same, `--curves X25519:prime256v1:secp384r1` | 0/5 403 html |
  | same, `--tlsv1.3` | 5/5, then 10/10 **200 SSE** |
  | same, `--tls-max 1.2` / Chrome cipher list / `--no-alpn` | 5/5 200 SSE each |
  | macOS curl with `--tlsv1.3` | exit 4 (not built in) |

  Cloudflare rejects the stock OpenSSL ClientHello and nothing else about the request, so `tlsArgsFor()` adds `--tlsv1.3` when `curl --version` names OpenSSL as the backend in use and adds nothing otherwise. `VENICE_WEB_CURL_TLS_ARGS` replaces that choice (space separated, empty for none) in case the rule moves. A TLS-impersonating npm client (`wreq-js`) was proposed for this and is not needed.

  Headers never go on the command line, where `ps` would show the bearer token: they are written to a `0600` file in a fresh `0700` directory just before curl starts (`-H @file`) and removed once the response head arrives. The file holds nothing `session.json` does not already store with the same mode. They used to go over `/dev/fd/3`, which works on macOS only: Node's extra stdio pipes are sockets, Linux cannot reopen a socket through `/proc/self/fd/N`, and curl exited with code 26 before sending anything.
* A single block is often transient: the session is fine and the same request passes a moment later. `veneziaFetch()` therefore sends a blocked curl (or Clerk) request again, up to `VENICE_WEB_CF_RETRIES` times (default 2) with a growing pause (`VENICE_WEB_CF_RETRY_DELAY`, default 750 ms, then twice that). Node fetch on the inference host is blocked every time and is not retried.
* If a request is still challenged after that, the proxy raises a `SignInError` which surfaces as **HTTP 401** with a "refresh the cookies" message.

Session discovery (`GET /v1/client`) yields the active session id and account. It picks the session matching the stored `uid` when several exist.

## 2. Inference request

```
POST https://outerface.venice.ai/api/inference/chat/agents/ad-hoc
authorization: Bearer <session JWT>
x-venice-middleface-version: 0.1.1128
x-venice-request-timestamp-ms: <now>
x-venice-client-attestation: <minted token>
content-type: application/json
accept: text/event-stream
user-agent / origin / referer / cookie(__client)
```

Body (responses-API flavoured, not chat-completions):

```jsonc
{
  "modelId": "deepseek-v4-1-flash-free",
  "systemPrompt": { "instructions": "…all system messages joined…" },
  "messages": [
    { "id": "<uuid>", "type": "message", "status": "completed", "role": "user",
      "content": [{ "type": "output_text", "text": "…", "annotations": [] }] }
  ],
  "tools": [],        // Venice *server* tools (web_search, view_media, …). Requires a `type` discriminator.
  "clientTools": [],  // client-side tools; needs `inputSchema`. See §4.
  "reasoningMode": "disabled" | "adaptive" | "enabled"
}
```

Notes:

* `modelId` uses the web catalogue's dotted ids (`zai-org-glm-5.2`), not the API's dashed ids.
* `tools` and `clientTools` are what the web *agent* uses. Sending `tools: []` does not disable Venice's built-in server tools - the model may still call `view_media`/`get_attachment`.
* The endpoint ignores `temperature`, `top_p` and `max_tokens`.
* Requests with `attestationToken` minted are required for `/api/inference/*`; the mint call needs the same headers (sans attestation).

## 2b. Images

Measured 2026-11-16 on the ad-hoc route with a 768x512 test picture (a red circle and the number `4719`).

A user message part `{ "type": "input_image", "media_id": "<id>", "detail": "auto" }` refers to an image. What the web client does: upload the file to `POST /api/v2/agents/media` (multipart `file`, answers `{ mediaId }`), send the turn with the id, and when Venice answers with a `function_call` named `hydrate_content` (`media_ids`, `signature`, `pending_tool_calls`, `current_iteration`), send the turn again as **multipart**: the JSON body in a `request` field and each image in a `media.<media_id>` field, plus the `hydrate_content` call, its `function_call_output` (`{ "items": { "<id>": { "type": "image", "mime_type": … } } }`) and `ok` for every pending call. (Field names and the hydration flow were worked out by @crisazas in #4.)

Measured shortcuts:

| request | result |
| --- | --- |
| JSON body, uploaded id | `hydrate_content` with a pending `view_media`; answered once, then "4719, red" |
| multipart with the bytes, uploaded id, no hydration messages | answer in one round trip |
| multipart with the bytes, **an id that was never uploaded** | answer in one round trip (2/2) |

So the proxy uploads nothing. Each image of the user's latest message gets an id derived from its bytes, the request goes out as multipart with the bytes in `media.<id>`, and Venice reads them straight from the request: no upload endpoint (which rate-limits with `429`), no id cache, nothing stored on disk. `upstreamChat(…, files)` builds the multipart body with `multipartBody()` (the encoder `fetch()` uses), so it travels through curl like any other body.

Every model in `src/lib/models.mjs` answered "4719" and "red", including the ones the catalogue does not flag `supportsMultiModal`. PNG, a 2.5 MB 3000x2000 PNG, and two images in one message (both read) work too.

**The image has to be in the last user message.** Venice shows the model an image directly only when it sits in the last user message; anywhere earlier the model calls Venice's own `view_media` to look at it (2/2, both answered after that server call). With emulated tools that call is written into the envelope, where nothing runs it: 5 of 5 image questions ended in an invalid `view_media` call and then an unrelated `bash`. The format and retry reminders are user messages that come after the user's own, so `withImagesLast()` moves the image parts onto the last user message with a line saying whose they are. After that: 5/5 answered with tools on, 0 `view_media` calls, and in a tool loop the model still sees the picture (`write code.txt "4719"` after a tool result), on macOS and Linux, through the proxy and through real `opencode run -f`.

Only the latest user message's images are sent. In a tool loop that is the message that started the work, so the picture stays visible on every step; after the user's next message it is history and stays `[image]`.

## 3. Inference response

Newline-delimited SSE (`\n\n` separated `event:`/`data:` frames, `: keepalive` comments, `data: [DONE]` terminator) with `content-type: text/event-stream`. Event names seen:

| Event | Meaning |
| --- | --- |
| `response.created`, `response.in_progress` | lifecycle |
| `response.output_item.added` / `.done` | item boundaries; `item.type` is `message`, `reasoning`, `veniceai:tool_call_generation`, `veniceai:server_function_call`, `veniceai:server_function_call_output` |
| `response.content_part.added` / `.done` | content part boundaries |
| `response.output_text.delta` / `.done` | text deltas (also used for reasoning - disambiguate via the `item.type` of the `output_index`) |
| `response.reasoning_text.delta`, `response.reasoning_summary_text.delta` | reasoning deltas |
| `response.completed` / `response.incomplete` | terminal |
| `veniceai:tool_call_generation.in_progress` / `.done` | the server-side step that parses tool calls out of the model's text (`detected_tools`) |
| `error`, `response.failed` | failures |

The multi-item stream (`agent-node:llm:0`, `llm:1`, …) is the *server's own* agent loop. With `clientTools` set, the server tries to detect and execute tools itself, which is why `§4` matters.

## 4. Why tools are emulated

Two facts make this necessary:

1. `POST …/agents/ad-hoc` rejects OpenAI `tools`:
   ```
   invalid_union_discriminator at ["tools",0,"type"]: expected one of calculator, web_search, …
   ```
2. `clientTools` must be shaped `{ name, description, inputSchema }`, and handing them over did **not** make the model call them: it kept calling Venice's own server tools (`view_media`) and then concluded `read_file` did not exist. Making that path work would mean teaching the model Venice's own call syntax *and* handling `veniceai:client_function_call` items - more moving parts than the envelope below.

So the proxy hides the tool machinery from Venice entirely and asks the model for an envelope:

```json
{"content": "text for the user", "status": "continue", "tool_calls": [{"name": "read", "arguments": {"path": "a.txt"}}]}
```

`status` is `continue` (more work, a tool call follows), `done` (the request is finished) or `ask` (a question only the user can answer). It is how the proxy learns whether a turn may end without reading the prose (§4.7).

The proxy then emits real OpenAI `tool_calls` and, on the next turn, sends results back as a user message containing `{"tool_result": {"tool_call_id": …, "content": …}}`.

### Reliability measures

A small model asked for a custom format is *usually* compliant, but not always. Four measures, each measured on ~6-12 runs of a real OpenCode session:

| Measure | Effect |
| --- | --- |
| **Format reminder as the last user message** (`(format reminder) …`, two variants depending on whether the last real message is a tool result) | the strongest single lever: `1/4 → 4/4` tool use on a task that needs files |
| **System prompt rewritten to envelope form + "these ARE called directly, not inside `execute`"** | the OpenCode Code Mode paragraph ("the tools listed below cannot be called directly") otherwise convinces the model that tools are broken |
| **Assistant history re-serialised as envelopes** | the model imitates its own previous turns; a plain-text assistant turn makes it drop the format |
| **Retry when the reply is unhelpful**: prose, an envelope without tool calls on a first turn, or an *empty* reply | turns the remaining flakes into successes; free on the web plan |
| **Broken JSON is repaired, not dropped**: repair ladder (control chars, trailing commas, raw `arguments` blobs) + `salvageCalls()` + `cleanLeakedEnvelope()` | a raw file dump after `"arguments":` used to cost both tool calls and leak the envelope into the answer |
| **Structural JSON repair** (`readLenient()`): unclosed call objects, `arguments` closed one key early, unescaped quotes, a missing final bracket | 13 replies in one day lost tool calls or showed raw JSON; all 8 distinct shapes now parse into complete calls (§4.6) |
| **Calls are checked against the tool's own schema** (`inspectCalls()`): an unknown tool or a missing required argument is sent back to the model instead of to the agent | `edit` reached OpenCode without `newString` twice; `view_media` was called 12 times |
| **`status` decides, not words** (§4.7): `continue` without a tool call is retried; any other answer after a tool result goes to the judge | the word lists missed 13 of 13 real early stops (§4.7) |
| **Invented tool names are normalised**: `bash`, `cat`, `ls` and friends are mapped onto the available tool via `normalizeToolName()` | the model otherwise calls a tool that does not exist and the turn dies |
| **A blank reply never wins**: `preferAnswer()` guards the retry, and `applyFallback()` uses the raw text then an `(empty reply)` marker | an empty assistant message has no parts at all, so the client shows nothing and the session looks frozen |

Additional hardening in `extractEnvelopes()`:

* multiple concatenated envelopes are all parsed (models emit 2-3 at once),
* prose before/after an envelope is kept as `content`,
* arguments may sit at the call's top level instead of under `arguments`,
* `<tool_result>` / `<tool_response>` blocks and DeepSeek's native `｜DSML｜` tool markup are stripped; a complete native `invoke` block is read as a tool call,
* an envelope written *inside* the `content` string of another envelope is unwrapped,
* keys that landed on the call object instead of `arguments` are moved back,
* string escapes and nested braces are scanned correctly,
* `normalizeToolName()` maps invented tool names (`bash`, `sh`, `cat`, `ls`, `rg`, …) onto the real tool when that tool is available, and leaves unknown names alone.

### 4.6 Structural JSON repair

Measured on every reply of 2026-11-04 (9 sessions, ~190 requests): 13 replies showed envelope JSON to the user, and 4 of them lost a tool call outright. The slips are structural, not textual:

| Shape (fixture in `test/fixtures/real-replies.mjs`) | Before | After |
| --- | --- | --- |
| call object never closed: `…"timeout":120000}]}` | no call, raw JSON shown, turn ended | call kept |
| `arguments` closed after `oldString`, `newString` on the call object, call not closed before the next | first `edit` sent without `newString` | both edits complete |
| the same on the last call, meeting `]` | no call | call complete |
| `"},\n{"name":…` between two calls | first call lost silently | both calls kept |
| an envelope inside `content` | inner call shown as text, never run | inner call runs |
| `｜DSML｜` tail / `<parameter name="content">` wrapper / invented `<tool_response>` | markup shown | stripped |

`readLenient()` (`src/lib/lenient-json.mjs`) reads JSON by structure only: an object that meets `]`, the end, or `{` where a key belongs is closed; an array that meets `}` is closed; a `"key": value` inside an array continues the object before it; a quote ends a string only when JSON can follow it. It never looks at what the text says, so it behaves the same in every language. It runs after strict `JSON.parse` and the older text repairs, and before `salvageCalls()`. A reply that still cannot be read is retried with a "send valid JSON" reminder instead of being shown.

### 4.7 Deciding whether a turn may end

The hardest failure is the model ending its turn halfway: it writes what it is about to do ("Testi çalıştırıp sonucu bildiriyorum.", "Devam ediyorum.", a "Remaining:" list) with no tool call. The first fix matched Turkish and English words; on the labelled set below it caught **0 of 13** real early stops and could never work for other languages, so it was removed. Two structural layers replace it:

1. **`status` in the envelope.** `continue` without a tool call is retried at once. The model writes the field reliably only when its history has it too, so re-serialised assistant turns carry `continue` (calls) or `done` (no calls): `8/15 → 15/15` replies with a status.
2. **The judge.** Any other reply without tool calls after a tool result (`done`, `ask`, or no status) is shown to a second model with the user's request, the last two tool outputs and the reply, and it answers `finished`, `needs_user`, `stopped_early`, `ignored_failure` or `missing_result`. The last three trigger a retry with `CONTINUE_REMINDER` / `FAILURE_RETRY_REMINDER` / `RESULT_REMINDER`. A judge failure or timeout keeps the reply. The same check replaces the old English failure-word list ("not found", "failed", …).

Judge measurement: 29 labelled turn endings from real sessions (13 early stops, 16 correct endings; 6 of them translated into German, Japanese and Spanish), reasoning disabled:

| Judge model | Correct (1 run) | Missed stops | Needless retries | Median |
| --- | --- | --- | --- | --- |
| `qwen3-5-35b-a3b` (default) | 27/29 | 1 | 1 | 1.6 s |
| `zai-org-glm-5.2` | 25/29 | 1 | 3 | 1.6 s |
| `deepseek-v4-1-flash-free` | 24/29 | 2 | 3 | 1.5 s |
| `kimi-k2-5` | 24/29 | 2 | 3 | 2.0 s |
| old word lists | 16/29 | 13 | 0 | - |

Over 3 more runs Qwen scored 76/87 (4 missed stops, 7 needless retries; all translated cases right in 17 of 18). Most disagreements are borderline labels (a summary that ends with "two notes remain", an honest "1 test still fails" report). A needless retry costs one upstream call: `preferAnswer()` keeps the first answer when the retry is not better.

Replaying the real conversations up to the 9 points where the model stopped (twice each, tool calls not executed): the new proxy continued at **18/18**, the previous build at 15/18; no reply leaked JSON.

#### Venice's own tool loop ("the tools all returned Tool not found")

The most common way a long task ended without its result had nothing to do with the envelope. `/agents/ad-hoc` runs Venice's own agent loop inside one response. When the model calls a tool with its *native* function calling instead of the envelope, Venice tries to run it server-side, answers `Tool not found` (or, for `view_media`, "invalid media_id"), and lets the model try again - up to 10 steps. None of it reaches the client. After a few rounds the model is sure its tools are broken and writes "bash/read/glob all returned Tool not found, I could not read the files" with `status: done`. The user asks again and the next turn works, because the fresh request starts without that history.

What the stream shows (debug mode logs it): one `veniceai:tool_call_generation` item per step (`id: tcg_agent-node:llm:<n>`), and `veniceai:tool_call_generation.in_progress` carries `detected_tools: [{"type":"Unrecognized","name":"bash"}]`. Arguments are not exposed, so the call cannot be forwarded. `veniceai:server_function_call(_output)` items appear only for Venice's own tools. Unknown request fields (`maxSteps`, `toolChoice`, `disableTools`, …) are accepted and ignored; there is no known switch for the loop.

| Steps in one response | Seen (code-stats/tests-fix runs) | Outcome |
| --- | --- | --- |
| 0-1 | most | normal reply |
| 2-3 | a few | the model recovered and sent a proper envelope |
| 10 (Venice's cap) | 12 of 86 replies | gave up without the result, every time |

Fix: `collectStream()` stops reading once a response starts a 4th step (`SERVER_LOOP_STEPS = 3`), and the request is sent again with `NATIVE_CALL_REMINDER` ("your tools work; the only way to call a tool is `tool_calls`"). It counts as a format retry; the last allowed retry runs to the end so the turn always gets an answer. Format retries and judge checks now have separate budgets (2 each): with a shared budget, two format retries used it up and the last reply reached the user without the judge seeing it. The judge also treats "my tools are unavailable" as `stopped_early` when the tool results it sees worked.

Measured on the two tasks that triggered it (OpenCode, 6 runs each): before, 2 of 8 and 2 of 12 runs ended with a "tools are broken" answer and the result only came after "Sonucu söyle."; after, 12 of 12 delivered the result in the final message, with 10 loops stopped and retried along the way.

#### "Done" without the result

A second way a turn ends badly: the work is done, but the answer only says so ("İşlem tamamlandı, sonuçlar rapor.md'de", "All tests pass now") and leaves out what the user asked to be told; the user then has to ask "sonucu söyle". The first judge prompt had no verdict for this. Fed 5 such replies (Turkish and English: a pointer to a file, "tests pass" without the asked counts, a checked todo list, "analysis finished") twice each, `qwen3-5-35b-a3b` let **9 of 10** through: its reasons named the missing values, but it had to pick `finished` or `needs_user`, and neither retries.

Fix: a fifth verdict, `missing_result` ("the work is done, but the reply does not state a result the user asked to be told"), `finished` now requires the asked-for result, and `needs_user` requires an actual question. `missing_result` retries with `RESULT_REMINDER`, and that retry may replace the first answer (`preferAnswer(…, { replaceAnswer: true })`; otherwise two real answers keep the first, which would throw the corrected answer away). The tool prompt also says a `done` answer states the results, not just that the work is done.

| Probe (3 runs each) | Before | After |
| --- | --- | --- |
| no-result replies caught | 1/10 | **15/15** |
| needless retries on complete answers (short answers, action-only requests, a real question) | 0/4 | 3/18 |

The 3 needless retries are one case, "compute X and write it to a file" answered with "written to the file": the judge reads "compute" as wanting the figures. A retry there costs one call and returns the figures.

### Things that do **not** help (measured)

* Sending `execute`/`search` to the model: OpenCode's Code-Mode wrappers confuse tool naming (`tools.shell` inside `execute` fails with *Unknown tool*), so they are filtered out when real tools exist. `1/4 → 3/4` when removed.
* Longer, bullet-list format instructions: they read as advice rather than a contract. `3/4 → 0/4` with one draft versus the short wording.
* Retrying with a *system* reminder: `1/4`, versus `4/4` for a user-message reminder.

## 5. Translation tables

OpenAI → Venice:

| OpenAI | Venice |
| --- | --- |
| `system` / `developer` messages | joined into `systemPrompt.instructions` |
| `assistant` text | envelope `{"content": …, "tool_calls": []}` |
| `assistant.tool_calls` | envelope with `tool_calls: [{ id, name, arguments }]` |
| `tool` message | `user` message with `{"tool_result": {…}}` |
| `reasoning_effort` | `reasoningMode`: `none|minimal|disabled` → `disabled`, `medium|auto|adaptive` → `adaptive`, else `enabled` |
| `tools` | prompt text (see §4) |
| `stream` | response framing (upstream is always a stream) |

Venice → OpenAI:

| Venice | OpenAI |
| --- | --- |
| `response.output_text.delta` on a `message` item | `choices[0].delta.content` |
| `response.*reasoning*.delta` | `choices[0].delta.reasoning_content` |
| end of stream | parsed envelope → `delta.tool_calls` + `finish_reason: "tool_calls"`, or `delta.content` + `finish_reason: "stop"` |
| `response.completed` | final chunk carrying an estimated `usage` block |

Usage is estimated (`countTokens` ≈ characters/4) because the web endpoint reports none.

## 5b. Image generation and editing

Measured 2026-11-16, macOS and Linux, through `POST /v1/images/generations` and `/v1/images/edits`.

The web app makes pictures with Venice's own agent, not the ad-hoc route:

```
POST /api/inference/chat/agents/venice?paidImagesMode=block
{ "input": { "messages": [ { …one user message… } ] }, "clientTools": [] }
```

The agent calls its server tool `generate_image` (`{"requests":[{"prompt","resource_id","width","height","seed"?}]}`) or `edit_image` (`{"requests":[{"prompt","media_ids","resource_id"}]}`) and the bytes stream back in the same response. `paidImagesMode=block` keeps it on free models. Events, in order: `response.output_item.added` with a `veniceai:image_generation` item whose `requests[]` carry the `model_id`, `prompt` and `dimensions` really used; `response.content_part.added` (`veniceai:output_image`, `format`); `veniceai:image_generation.image_chunk` (`item_id`, `content_index`, `chunk_index`, `image_chunk_b64`); `response.content_part.done` (final `dimensions`, `is_blurred`, `is_content_violation`); `veniceai:image_generation.done`; then the server call, its output and a short message. `imageCollector()` reads them.

What was measured:

| question | result |
| --- | --- |
| prompt in plain words | the agent rewrites it, picks the size, chats afterwards |
| "Call generate_image once … exactly this prompt, unchanged … Model (resource_id): X. Width W, height H." | prompt used verbatim, model and size honoured, reply "Done." |
| sizes | clamped by the model with the aspect kept: 1792x1024 → 1344x768; chroma 512x512 → 768x768 |
| free models in the catalogue | `z-image-turbo`, `chroma`, `wai-illu` run. `stable-diffusion-3.5-rev2`, `lustify-sdxl`, `lustify-v8` are refused by the tool ("isn't available") and the agent silently switches to another model, so they are not offered |
| two requests in one tool call, different seeds | two **identical** pictures (0 % of pixels differ) |
| one call per picture, each with its own seed | `chroma`: different pictures (84.8 %, 73.5 %); `z-image-turbo`, `wai-illu`: identical, the seed has no effect there |
| edit: reference as `input_image` with its bytes in the multipart request, never uploaded | works in one round trip, no `hydrate_content` (as for chat, §2b); `firered-image-edit` and `qwen-edit-uncensored` both honoured |
| edit `n=2` as two calls | two variants (12.2 %, 5.5 % of pixels differ) |
| time | 4-8 s per generation, 7-15 s per edit; `n` calls run in parallel |

So the proxy sends one agent call per requested image, in parallel, with a seed each when `n > 1`. `mask` is refused (the edit tool has no mask; describe the change in the prompt). `response_format: url` is answered with a data URL, since the proxy hosts no files. OpenAI model names (`dall-e-3`, `gpt-image-1`, …) map to the default model; any other unknown name is a 400.

## 6. Free-model catalogue

`src/lib/models.mjs` mirrors the web catalogue entries flagged `usesCredits: false`. The web app fetches that list from `GET /api/app/models` and `GET /api/v2/agents/configuration_options` with the same session; both are useful if you want to regenerate the list automatically (the proxy currently ships a static copy so it works offline and with a dead session).

## 7. Version pins

| Header / query | Value | Where |
| --- | --- | --- |
| `x-venice-middleface-version` | `0.1.1128` | config `middlefaceVersion` |
| Clerk FAPI query | `?__clerk_api_version=2026-05-12&_clerk_js_version=6.39.0` | config `clerkVersion` |
| `clerk-active-*` / `__client_uat` cookies | not used | - |

Both are overridable via environment variables, which is the first thing to try when Venice ships a web update and something starts failing with `400`s.
