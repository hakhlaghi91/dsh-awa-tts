# Agent guide: driving Awa TTS

Complete operating manual for an agent that uses the `awa-tts` service. Every
capability described here is reachable through the JSON HTTP API; the web
console at `/` uses exactly the same endpoints.

- **Base URL:** `http://127.0.0.1:8899` by default (`AWA_URL` in the CLI).
- **Contract:** `GET /openapi.json`; capability index: `GET /api`.
- **Runtime:** Node.js ≥ 22, zero required services, state under `--data-dir`.
- All request/response bodies are JSON objects, except audio downloads and the
  voice-preview sample (binary WAV).
- API keys are stored on the server in `data/keys.json` (mode `0600`) and are
  only ever returned masked.

---

## 1. Mental model

A **job** turns one SRT document into one audio file:

1. **Parse** the SRT into ordered **cues** (`index`, `start`, `end`, `text`).
2. **Tag emotions** (optional): a Gemini text model reads the cues in batches
   and assigns one delivery emotion per cue. In `mock` mode a deterministic
   heuristic does the same locally.
3. **Chunk** consecutive cues into single TTS requests, bounded by
   `targetChunkSeconds`, `maxChunkChars` and emotion changes.
4. **Synthesize** each chunk with the next healthy API **key** and a
   `[delivery tags]` prefix.
5. **Fit** the generated audio into the chunk's subtitle span using WSOLA
   time stretching (pitch preserved); trim only what still does not fit.
6. **Assemble** all chunks on one timeline, mix overlaps, pad gaps, then encode
   WAV or MP3.

Jobs are asynchronous. `POST /api/jobs` returns immediately; poll
`GET /api/jobs/{id}` until `status` is terminal (`succeeded`, `failed`,
`cancelled`).

A **key** is a Gemini API key with independent health. A **chunk** is one TTS
request. A **style** is the comma-joined delivery directive for a chunk.

---

## 2. Fast path

```bash
BASE=http://127.0.0.1:8899

# 0. Health, keys and provider
curl -s $BASE/api/health | jq

# 1. Add one or more keys
curl -s -X POST $BASE/api/keys -H 'content-type: application/json' \
  -d '{"key":"AIza...","label":"account 1"}' | jq

# 2. Tune this run (optional)
curl -s -X PATCH $BASE/api/settings -H 'content-type: application/json' \
  -d '{"targetChunkSeconds":240,"voice":"Kore","tonePreset":"storyteller"}' | jq

# 3. Submit an SRT and capture the job id
JOB=$(jq -Rs '{srt: ., name: "my video"}' subtitles.srt \
  | curl -s -X POST $BASE/api/jobs -H 'content-type: application/json' \
      --data-binary @- | jq -r '.job.id')
echo "$JOB"

# 4. Poll until terminal
while :; do
  STATUS=$(curl -s $BASE/api/jobs/$JOB | jq -r '.job.status')
  echo "$STATUS"
  case "$STATUS" in succeeded|failed|cancelled) break;; esac
  sleep 2
done

# 5. Inspect and download
curl -s $BASE/api/jobs/$JOB/errors | jq
curl -s $BASE/api/jobs/$JOB/logs | jq '.logs[-5:]'
curl -s -o out.wav $BASE/api/jobs/$JOB/audio
```

---

## 3. Conventions and error model

Success bodies contain `"ok": true`. Failures return:

```json
{
  "ok": false,
  "requestId": "0f5c...",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Setting \"targetChunkSeconds\" is out of range.",
    "details": { "setting": "targetChunkSeconds", "min": 10, "max": 480, "received": 1 }
  }
}
```

- `requestId` is also in the `x-request-id` header. Include it in bug reports.
- HTTP status is derived from the code (see §10).
- `error.details` is free-form but always includes the offending field,
  allowed values, or the provider's message when known.
- Do not blindly retry a non-idempotent `POST` after a network error. Check
  `GET /api/jobs` first to see whether the job was created.
- Requests with bodies are limited to **20 MiB**.
- Unknown fields are ignored; unknown *settings* are rejected.

---

## 4. Endpoint reference

### 4.1 Discovery and static console

| Method | Path | Response |
|---|---|---|
| GET | `/` | Persian web console (HTML) |
| GET | `/assets/app.js`, `/assets/style.css`, `/assets/fonts/Vazirmatn.woff2` | Console assets |
| GET | `/api` | Endpoint index, conventions, version |
| GET | `/openapi.json` | `{ok, document}` with an OpenAPI 3.1 document |
| GET | `/api/health` | Uptime, queue, key counts, active provider |
| GET | `/api/providers` | Provider list and all static catalogs |
| GET | `/api/models?refresh=1` | Live Gemini TTS/text model discovery |

`GET /api/health`:

```json
{
  "ok": true,
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 42,
  "jobs": { "total": 3, "running": 1, "queued": 0 },
  "keys": { "total": 2, "available": 2, "cooling": 0, "exhausted": 0, "source": "store" },
  "provider": "gemini"
}
```

`GET /api/providers` returns:

- `providers`: `gemini` (remote, needs a key) and `mock` (local tone generator)
- `active`: `gemini` or `mock` according to the `mock` setting
- `models`: 4 TTS models (`gemini-3.8-flash-tts`,
  `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`,
  `gemini-2.5-flash-preview-tts`)
- `voices`: 30 prebuilt voices with `gender` (`f`/`m`) and Persian `mood`
- `languages`: 17 entries (`auto`, `fa`, `en`, …) with `speak` names
- `tones`: 7 reading-tone entries (`none` plus six presets)
- `emotions`: 26 tagger emotions with Persian labels
- `textModels`: default text models for emotion tagging
- `translateStyles`: `colloquial` and `formal` Persian
- `extractionMethods`: `auto`, `transcript`, `yt-dlp`

`GET /api/models` discovers the real model list with the configured keys,
caches it for one hour and falls back to the static catalog:

```json
{
  "ok": true,
  "models": [{ "id": "gemini-3.8-flash-tts", "label": "Gemini 3.8 Flash TTS", "hint": "..." }],
  "textModels": ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
  "source": "gemini",
  "fetchedAt": "2026-12-17T18:00:00.000Z",
  "cached": false,
  "warning": null
}
```

When discovery fails, `source` is `static` and `warning` explains why; this is
still HTTP 200 because the static catalog is a usable answer.

### 4.2 Settings

```bash
curl -s $BASE/api/settings | jq '.settings'
curl -s -X PATCH $BASE/api/settings -H 'content-type: application/json' \
  -d '{"model":"gemini-3.8-flash-tts","targetChunkSeconds":120}' | jq '.settings'
curl -s -X DELETE $BASE/api/settings | jq '.settings'   # reset to defaults
```

- `PATCH` accepts any subset and validates the whole patch before writing.
- `GET` returns `{settings, defaults}`.
- `DELETE` resets everything and returns the defaults.

### 4.3 API keys

```bash
# add (201)
curl -s -X POST $BASE/api/keys -H 'content-type: application/json' \
  -d '{"key":"AIza...","label":"main"}' | jq

# list (always masked)
curl -s $BASE/api/keys | jq '.keys[] | {id,label,masked,status:.state.status}'

# reset cooldown/exhaustion for one key
curl -s -X POST $BASE/api/keys/key_1a2b/reset | jq

# remove
curl -s -X DELETE $BASE/api/keys/key_1a2b | jq
```

- Duplicate values are rejected with `VALIDATION_ERROR`.
- The full key never appears in any response or log.
- If no key is stored and the server has `GEMINI_API_KEY`, that environment
  key is used as a single in-memory entry (`source: "GEMINI_API_KEY"` in
  health). It is never persisted.

### 4.4 Jobs

Create (`201`):

```bash
jq -Rs '{srt: ., name: "episode 1", settings: {targetChunkSeconds: 240}}' subs.srt \
  | curl -s -X POST $BASE/api/jobs -H 'content-type: application/json' \
      --data-binary @- | jq
```

```json
{
  "ok": true,
  "job": {
    "id": "job_1a2b3c4d5e6f",
    "name": "episode 1",
    "status": "queued",
    "provider": "gemini",
    "createdAt": "2026-12-17T18:00:00.000Z",
    "progress": { "stage": "queued", "chunksTotal": 2, "chunksDone": 0, "percent": 0 },
    "input": { "cueCount": 105, "durationSeconds": 266.973, "chunkCount": 2, "srtChars": 5123 },
    "result": null,
    "errorCount": 0,
    "lastError": null
  },
  "links": {
    "self": "/api/jobs/job_1a2b3c4d5e6f",
    "errors": "/api/jobs/job_1a2b3c4d5e6f/errors",
    "logs": "/api/jobs/job_1a2b3c4d5e6f/logs",
    "audio": "/api/jobs/job_1a2b3c4d5e6f/audio",
    "cancel": "/api/jobs/job_1a2b3c4d5e6f/cancel"
  }
}
```

Create body:

| Field | Type | Required | Meaning |
|---|---|---|---|
| `srt` | string | yes | SubRip document |
| `name` | string | no | Display name (≤120 chars) |
| `settings` | object | no | Per-job settings overrides |
| `emotionOverrides` | object | no | `{cueIndex: emotion}` manual delivery map |

| Method | Path | Notes |
|---|---|---|
| GET | `/api/jobs?status=&limit=&offset=` | Newest first; `limit` 1–200 (default 50) |
| GET | `/api/jobs/{id}` | Detail: settings, chunks, emotions, overrides, errors, last 100 logs |
| DELETE | `/api/jobs/{id}` | Finished jobs only; removes files |
| GET | `/api/jobs/{id}/errors` | `{jobId,status,total,errors}` |
| GET | `/api/jobs/{id}/logs?limit=&offset=` | Newest page first; `limit` 1–1000 (default 200) |
| GET | `/api/jobs/{id}/audio` | `audio/wav` or `audio/mpeg`; 409 until ready |
| POST | `/api/jobs/{id}/cancel` | Queued or running jobs; 409 when finished |

`GET /api/jobs/{id}` detail adds:

- `settings`: the effective snapshot (`model`, `voice`, `language`,
  `tonePreset`, `autoEmotion`, `outputFormat`, `mock`, `targetChunkSeconds`,
  `maxChunkChars`, `maxTimeStretch`, `sampleRate`)
- `chunks`: per-chunk `{index, start, end, durationSeconds, estimatedSeconds,
  cueCount, textChars, style, textPreview}`
- `emotions`: `[{index, emotion, note}]` when tagging ran
- `emotionOverrides`: the manual map
- `result.chunks`: per-chunk `{start, end, targetSeconds, generatedSeconds,
  stretchRatio, placedSeconds, trimmedSeconds, provider, keyId, style}`
- `result.fileName` is the job name as a safe file name (`My Video` →
  `My-Video.wav`), so downloads are named after the video.

### 4.5 SRT utilities (no job, no TTS cost)

```bash
# Parse
curl -s -X POST $BASE/api/srt/parse -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt)}" | jq '{cueCount,durationSeconds}'

# Preview chunking and styles
curl -s -X POST $BASE/api/srt/chunk -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt), \"settings\": {\"targetChunkSeconds\": 60}}" | jq
```

`/api/srt/parse` → `{ok, cueCount, durationSeconds, cues}`.
`/api/srt/chunk` → `{ok, cueCount, chunkCount, chunks}` (summaries only).

### 4.6 Style analysis

```bash
curl -s -X POST $BASE/api/style/analyze -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt)}" | jq '.emotions[:5]'
```

Accepts `srt` or `text` (one cue per line) and an optional `settings` override.
Returns `{ok, model, batchCount, emotions:[{index,start,end,textPreview,emotion,note}]}`.

- Uses the Gemini text model in `emotionModel` (batched by `emotionBatchSize`).
- In `mock` mode it returns the deterministic heuristic (`model: "heuristic"`)
  without any API call.
- This endpoint always tags; `autoEmotion` only affects jobs.

### 4.7 Voice preview

```bash
curl -s -X POST $BASE/api/voice/preview -H 'content-type: application/json' \
  -d '{"text":"سلام! این یک نمونه است.","settings":{"voice":"Kore"}}' \
  -o preview.wav
```

Returns inline `audio/wav`. `text` defaults to a short Persian sample and is
capped at 300 characters. This consumes TTS quota like a normal request; in
`mock` mode it returns the synthetic tone.

### 4.8 Subtitle extraction and translation

Extract SRT from a YouTube URL:

```bash
curl -s -X POST $BASE/api/subtitles/extract -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/VIDEO_ID","method":"auto","language":"ar"}' | jq
```

```json
{
  "ok": true,
  "method": "youtube-transcript-api",
  "videoId": "x9heroXARm4",
  "title": "عنوان ویدیو",
  "language": "Arabic (auto-generated)",
  "languageCode": "ar",
  "generated": true,
  "available": [{ "language": "Arabic (auto-generated)", "code": "ar", "generated": true }],
  "warning": null,
  "cueCount": 3,
  "durationSeconds": 26.8,
  "srt": "1\n00:00:00,000 --> 00:00:10,240\n..."
}
```

- `url` is required: a full YouTube URL, Shorts URL, youtu.be link or an
  11-character video id.
- `method`: `auto` (default), `transcript`, or `yt-dlp`.
- `language`: preferred subtitle language; omit or `auto` to keep the video's
  original language.
- Needs a Python interpreter with `youtube-transcript-api` and `yt-dlp`
  (`pythonBin`; auto-detected from the Persian-dubbing venv when present).
- `auto` tries the transcript API first, then yt-dlp, and reports the fallback
  in `warning` / `fallbackFrom`.
- Overlapping auto-captions are merged into sequential cues capped at about
  12 s / 300 characters, so the result is safe for TTS.
- `title` comes from YouTube's public oEmbed endpoint (best effort, may be
  null) and is what the console uses for downloaded file names.

Translate an SRT to Persian while keeping every cue timestamp:

```bash
curl -s -X POST $BASE/api/translate -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . source.srt), \"method\": \"gemini\", \"style\": \"colloquial\"}" \
  | jq -r '.srt' > persian.srt
```

```json
{
  "ok": true,
  "method": "gemini",
  "model": "gemini-3.5-flash-lite",
  "style": "colloquial",
  "batchCount": 1,
  "cueCount": 3,
  "srt": "1\n00:00:00,000 --> 00:00:10,240\n..."
}
```

- `method: "gemini"` uses the rotating project keys and `translateModel`.
- `method: "dsh"` uses an OpenAI-compatible endpoint (`dshModelBaseUrl`)
  with `model` (or `dshModelName`) and the key from the environment variable
  named by `dshApiKeyEnv`. Loopback endpoints (127.0.0.1/localhost) may omit
  the key. `GET /api/models?source=dsh` lists the model ids that endpoint serves.
- `style`: `colloquial` (default) or `formal`.
- `model` overrides the selected model for this call.
- Invalid or incomplete model output fails with `TRANSLATION_ERROR`; missing
  cue indexes are listed in `details.missing`.

### 4.9 Video projects (editor tab)

A video project ties one uploaded video, one audio track and one subtitle file
to a CapCut draft. Media lives under `data/video/<id>/`; the console tab
"ویرایش ویدیو" is a thin UI over these endpoints.

```bash
BASE=http://127.0.0.1:8899

# toolchain check (ffmpeg, ffprobe, yt-dlp, capcut-cli)
curl -s $BASE/api/video/system | jq '.tools'

# create a project, then upload media straight from disk
ID=$(curl -s -X POST $BASE/api/video/projects -H 'content-type: application/json' \
  -d '{"name":"demo"}' | jq -r '.project.id')
curl -s -X POST "$BASE/api/video/projects/$ID/media/video?filename=clip.mp4" \
  --data-binary @clip.mp4 -H 'content-type: video/mp4' | jq '.project.media.video'
curl -s -X POST "$BASE/api/video/projects/$ID/media/subtitles?filename=fa.srt" \
  --data-binary @fa.srt -H 'content-type: text/plain' > /dev/null

# YouTube: list qualities, then import one as a background task
curl -s -X POST $BASE/api/video/youtube/formats -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/VIDEO_ID"}' | jq '.title, .formats[:3]'
curl -s -X POST $BASE/api/video/projects/$ID/youtube \
  -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/VIDEO_ID","formatId":"137"}' | jq '.task'
curl -s $BASE/api/video/tasks/<taskId> | jq '.task.status, .task.log[-3:]'

# YouTube cookies (only when YouTube asks to "confirm you are not a bot")
curl -s $BASE/api/video/youtube/cookies | jq
curl -s -X POST $BASE/api/video/youtube/cookies -H 'content-type: application/json' \
  --data-binary "$(jq -Rs '{text: .}' cookies.txt)" | jq

# build the CapCut draft (video + audio + SRT); originalVolume 0..1
# controls the original video audio while the Awa dub stays on its own track
curl -s -X POST $BASE/api/video/projects/$ID/draft \
  -H 'content-type: application/json' -d '{"originalVolume":0.3}' | jq '.draft.path'

# read the timeline, or run one whitelisted capcut-cli command on it
curl -s $BASE/api/video/projects/$ID/draft | jq '.segments.segments'
curl -s -X POST $BASE/api/video/projects/$ID/draft/command \
  -H 'content-type: application/json' -d '{"args":["speed","<segment-id>","1.25"]}' | jq
curl -s $BASE/api/video/enums/transitions | jq '.count'

# mux the browser-encoded H.264 with the project audio
curl -s -X POST "$BASE/api/video/projects/$ID/render?fps=30" \
  --data-binary @browser-encoded.h264 | jq '.render'
```

- Media uploads are streamed to disk (`?filename=` picks the extension); the
  cap is 4 GB per file. Files are probed with ffprobe and rejected before they
  replace stored media, so a broken upload never destroys a working track.
- `GET .../media/{video|audio|subtitles}` serves the file with Range support, so
  the browser can seek it.
- `draft` is idempotent: it returns the existing draft with `reused: true` when
  the inputs did not change, and rebuilds otherwise (any manual timeline edits
  are then lost).
- `draft/command` is restricted to a whitelist of capcut-cli commands
  (`segments`, `speed`, `volume`, `trim`, `shift`, `text-style`, `text-anim`,
  `transition`, `mask`, `duplicate`, `remove`, ...).

Named actions are the shared contract between the studio UI and agents:
`GET /api/video/actions` lists them with their parameters, and
`POST /api/video/projects/{id}/action` runs one.

```bash
# what can be done, and with which parameters
curl -s $BASE/api/video/actions | jq '.actions[] | {name, params, mutates}'

# add a caption at 2s for 3s, then undo and redo it
curl -s -X POST $BASE/api/video/projects/$ID/action -H 'content-type: application/json' \
  -d '{"action":"add-text","start":2,"duration":3,"text":"سلام"}' | jq '.result.segment_id'
curl -s -X POST $BASE/api/video/projects/$ID/action -H 'content-type: application/json' \
  -d '{"action":"undo"}' | jq '.result'
curl -s -X POST $BASE/api/video/projects/$ID/action -H 'content-type: application/json' \
  -d '{"action":"redo"}' | jq '.result'

# exports land under exports/ and download from the files route
curl -s -X POST $BASE/api/video/projects/$ID/action -H 'content-type: application/json' \
  -d '{"action":"zip-draft"}' | jq '.result'
curl -s -o draft.zip "$BASE/api/video/projects/$ID/files/exports/draft.zip"
```

| Action | Purpose |
|---|---|
| `add-text` | caption at `start` for `duration` |
| `add-effect` / `add-filter` / `add-sfx` | catalog effects by slug |
| `add-sticker` | sticker by resource id |
| `audio-fade` | fade in/out one audio segment |
| `keyframe` | keyframe a property of one segment |
| `restyle` | copy one text style onto every caption |
| `loudness` | measure and apply loudness normalisation |
| `export-ass` / `export-timeline` | styled ASS, OpenTimelineIO handoff |
| `zip-draft` | zip the whole draft folder |
| `preview` | low-res ffmpeg proxy of the draft |
| `soft-subtitles` | mux the SRT into the newest render as a soft track |
| `extract-subtitles` | fetch subtitles from a YouTube URL |
| `undo` / `redo` / `history` | draft history (40 states per project) |

Every mutating action is snapshotted, so the studio's undo button and an agent
call undo the same change. History lives in `data/video/<id>/history/`.
- `render` accepts raw Annex-B H.264 (what WebCodecs produces) and muxes it
  with the project audio using `-c:v copy`, so no video re-encoding happens on
  the server.
- YouTube downloads need a JS runtime for the player challenge (yt-dlp uses
  Node) and often cookies; both are handled, but stale cookies fail again.
- Subtitle extraction accepts `ytdlpBinary` and `ytdlpExtraArgs` settings, so
  the same current yt-dlp (with cookies) can be used for captions:
  `{"ytdlpBinary":"yt-dlp","ytdlpExtraArgs":["--cookies","<file>"]}`.

---

## 5. Settings reference

All settings are mutable at runtime through `PATCH /api/settings`.

| Name | Type | Default | Range / values | Effect |
|---|---|---|---|---|
| `model` | string | `gemini-3.8-flash-tts` | non-empty | TTS model |
| `voice` | string | `Kore` | non-empty | Prebuilt voice (30 in the catalog) |
| `language` | enum | `auto` | auto/fa/en/ar/tr/de/fr/es/ru/it/hi/ur/az/zh/ja/ko/ps | Explicit language tag |
| `tonePreset` | enum | `none` | none/news/storyteller/teacher/friendly/advertisement/meditation | Reading tone |
| `tonePrompt` | string | `""` | ≤ 2000 | Custom tone; overrides the preset |
| `stylePrompt` | string | `""` | ≤ 2000 | Extra low-level delivery tags |
| `autoEmotion` | boolean | `false` | — | Tag every cue with an emotion |
| `emotionModel` | string | `gemini-3.5-flash-lite` | non-empty | Text model for tagging |
| `emotionBatchSize` | integer | `120` | 20–400 | Cues per tagging request |
| `emotionIntensity` | integer | `3` | 1–5 | Tagger expressiveness |
| `minStyleChunkSeconds` | number | `5` | 0–60 | Shortest style-driven chunk |
| `pythonBin` | string | `""` | path | Python with youtube-transcript-api and yt-dlp; auto-detected when empty |
| `subtitleLanguage` | string | `auto` | code or comma list | Preferred source subtitle language |
| `extractionTimeoutSeconds` | integer | `120` | 10–600 | Timeout for one extraction command |
| `translateModel` | string | `gemini-3.5-flash-lite` | non-empty | Gemini text model for translation |
| `translateStyle` | enum | `colloquial` | colloquial/formal | Persian translation voice |
| `translateBatchChars` | integer | `2500` | 500–8000 | Characters per translation request |
| `dshModelBaseUrl` | string | `https://api.subq.ai/v1` | URL or empty | Endpoint for the "DSH model" translation method |
| `dshModelName` | string | `subq-savant-1.4` | non-empty | Model id for that endpoint |
| `dshApiKeyEnv` | string | `SUBQ_API_KEY` | non-empty | Environment variable holding its key |
| `dshConfigPath` | string | `""` | path | Explicit DSH profile patch; auto-detected otherwise |
| `apiBase` | URL | Gemini v1beta | http(s) | REST base for proxies/tests |
| `targetChunkSeconds` | number | `240` | 10–480 | Soft chunk length |
| `maxChunkChars` | integer | `6000` | 200–8000 | Hard text cap per request |
| `charsPerSecond` | number | `13` | 4–40 | Reading-rate estimate |
| `sampleRate` | integer | `24000` | 8000–48000 | Output/timeline rate |
| `maxTimeStretch` | number | `0.25` | 0–0.5 | Max speed change (pitch preserved) |
| `requestTimeoutSeconds` | number | `300` | 10–900 | Per-request timeout |
| `retryPerKey` | integer | `1` | 0–5 | Attempts per key before rotating |
| `keyCooldownSeconds` | number | `60` | 0–3600 | Cooldown after a quota error |
| `maxKeyFailures` | integer | `3` | 1–100 | Failures before a key is exhausted |
| `concurrency` | integer | `1` | 1–4 | Jobs processed in parallel |
| `mock` | boolean | `false` | — | Local tone provider, no API calls |
| `keepJobAudio` | boolean | `true` | — | Keep output files on disk |
| `outputFormat` | enum | `wav` | wav/mp3 | Final container |
| `mp3Bitrate` | integer | `64` | 32–160 | MP3 bitrate (kbps) |
| `logLimit` | integer | `2000` | 100–100000 | Log rows retained per job |

### Choosing `targetChunkSeconds`

Gemini bills per request and audio token, not per subtitle line. Grouping
matters:

| Target | Requests for a 10-min video | Sync quality |
|---|---|---|
| 30 s | ~20 | Very tight per line |
| 120 s | ~5 | Good |
| 240 s | ~3 | Boundary-accurate; some drift inside a chunk |

With `autoEmotion`, each emotion change also starts a new chunk, so request
count grows. Raise `minStyleChunkSeconds` or lower `emotionIntensity` to
reduce it.

---

## 6. Job lifecycle and pipeline

```
queued → running → succeeded
   │         │
   │         ├→ failed
   │         └→ cancelled
   └→ cancelled (cancel before start)
```

Progress stages: `queued`, `preparing`, `tagging`, `synthesizing`,
`assembling`, `done`, `failed`, `cancelled`.

Poll every 1–3 seconds. `progress.percent` is 0–100;
`progress.chunksDone/chunksTotal` is the reliable measure while running.

Cancellation is cooperative: `POST /cancel` aborts the in-flight Gemini
request and the job ends as `cancelled`. A finished job returns
`JOB_NOT_RUNNING` (409).

### Per-chunk fitting

For a chunk with subtitle span `[start, end]` and `target = end - start`:

- Generated audio **longer** than `target`: WSOLA compresses it by
  `target / generated`, clamped to `1 - maxTimeStretch`. Pitch is preserved.
- Still longer after the clamp: the tail is trimmed and an `AUDIO_TRIMMED`
  job error is recorded (the job can still succeed).
- **Shorter**: placed at `start`; the gap stays silent.
- Overlaps are mixed on a float timeline (no integer overflow).
- The output covers the last subtitle end, so trailing video stays silent.
- Final encode: 16-bit mono WAV, or MP3 at `mp3Bitrate`.

Alignment is exact at chunk boundaries. Inside a chunk, individual lines may
drift by 1–2 seconds depending on speech rate. Use a smaller
`targetChunkSeconds` for per-line accuracy.

---

## 7. Key rotation and quota

Keys are used round-robin while healthy.

| Event | Effect |
|---|---|
| Success | Key stays `available`; failures reset; `lastUsedAt` updated |
| `429`, or `400/403` with quota wording | Key becomes `cooling` for `max(retry-after, keyCooldownSeconds)`; the same chunk retries on the next key |
| `401`, or auth-flavored `403`/`400` | Key becomes `exhausted` until reset |
| `maxKeyFailures` failures | Key becomes `exhausted` |
| No usable key | Chunk fails with `QUOTA_EXHAUSTED` including `retryAfterSeconds` and per-key state |

The job does not fail while another key can serve the request. Inspect state
with `GET /api/keys` or `GET /api/health`.

Recovery from `QUOTA_EXHAUSTED`:

1. Wait `error.details.retryAfterSeconds`.
2. Add another key: `POST /api/keys`.
3. Reset a cooled/exhausted key: `POST /api/keys/{id}/reset`.
4. For a dry run only: `{"mock": true}`.

---

## 8. Tone and emotion

### Delivery directives

Per chunk, the style is composed from:

1. `tonePrompt` if non-empty, else the `tonePreset` tag
2. `stylePrompt`
3. the language name (`language` ≠ `auto`)
4. the cue emotion (if not `neutral`)

They are joined with commas and sent as a leading bracketed directive:
`[storyteller tone, Persian (Farsi), curious] <transcript>`.

**Important:** Gemini TTS treats `[...]` as a delivery note. Plain-text
instructions placed before the transcript are read aloud (verified live: an
11.5 s response for a 1.2 s sentence). Keep custom tone text short and inside
the bracket.

### Tagger

- AI mode: one text-model request per `emotionBatchSize` cues, asking for
  strict JSON with one emotion per cue index. `emotionIntensity` controls how
  often the emotion changes (1 = sparse, 5 = very expressive).
- `mock` mode: deterministic heuristic from punctuation and wording.
- Unknown/missing emotions become `neutral`; the batch still succeeds.
- If tagging fails, the job continues with the base tone and records
  `EMOTION_TAGGING_FAILED`. It does not fail the job.
- `emotionOverrides` are applied after tagging and win over AI choices.

Applying emotions changes chunk boundaries: a new chunk starts where the
emotion changes (once the current chunk reaches `minStyleChunkSeconds`).

---

## 9. CLI

The CLI is an HTTP client for a running server.

```bash
awa serve --port 8899 --host 127.0.0.1 --data-dir data
awa health
awa settings get
awa settings set targetChunkSeconds=120 mock=false
awa settings reset
awa keys list
awa keys add AIza... --label main
awa keys reset key_1a2b
awa keys remove key_1a2b
awa jobs list
awa jobs create --file subs.srt --wait --name "episode 1" --setting targetChunkSeconds=120
awa jobs get <id>
awa jobs errors <id>
awa jobs logs <id>
awa jobs cancel <id>
awa jobs audio <id> --out out.wav
awa jobs delete <id>
awa srt parse --file subs.srt
awa srt chunk --file subs.srt --setting targetChunkSeconds=60
```

- `AWA_URL` or `--url` selects the server.
- Every command prints JSON; non-2xx responses exit non-zero.
- `jobs create --wait` polls until the job is terminal.

---

## 10. Error catalog

### HTTP-level codes

| Code | HTTP | Meaning | Recovery |
|---|---|---|---|
| `VALIDATION_ERROR` | 400 | Bad field, unknown setting, bad range, oversized body, key conflict | Read `details`; fix the request |
| `INVALID_JSON` | 400 | Body is not a JSON object | Send valid JSON |
| `SRT_PARSE_ERROR` | 400 | Bad timestamp, empty cue/document | Check `details.block` / `details.line` |
| `NO_API_KEYS` | 400 | No key configured and not mock | Add a key or set `mock=true` |
| `NOT_FOUND` | 404 | Unknown route, job, key or missing audio file | Check the id/path |
| `JOB_NOT_READY` | 409 | Audio requested before completion or with `keepJobAudio=false` | Poll progress; rerun with audio kept |
| `JOB_NOT_RUNNING` | 409 | Cancel on a finished job | Nothing to cancel |
| `JOB_CANCELLED` | 409 | The job was cancelled | Expected |
| `QUOTA_EXHAUSTED` | 429 | Every key cooling/exhausted | Wait, add keys, reset keys |
| `GEMINI_HTTP_ERROR` | 502 | Gemini rejected the request (model/voice/format) | Read `details.status` / `details.message` |
| `EMOTION_TAGGER_ERROR` | 502 | Tagger output was not usable JSON | Retry, change `emotionModel`, disable `autoEmotion` |
| `YOUTUBE_EXTRACTION_FAILED` | 502 | Subtitle command failed or recovered no text | Read `details.stderr`; check the URL and Python packages |
| `PYTHON_NOT_FOUND` | 503 | The Python interpreter does not exist | Set `pythonBin` |
| `EXTRACTION_TIMEOUT` | 504 | Extraction exceeded its timeout | Raise `extractionTimeoutSeconds` |
| `TRANSLATION_ERROR` | 502 | The model returned malformed or incomplete translation JSON | Retry or change the model |
| `DSH_MODEL_NOT_CONFIGURED` | 400 | Base URL empty or key env var unset | Set `dshModelBaseUrl` / export the key |
| `DSH_MODEL_ERROR` | 502 | The DSH-model endpoint failed | Read `details.status` / `details.message` |
| `PROVIDER_UNAVAILABLE` | 503 | Network/5xx/high demand from Gemini | Retry later |
| `REQUEST_TIMEOUT` | 504 | No answer within `requestTimeoutSeconds` | Raise the timeout or retry |
| `INTERNAL_ERROR` | 500 | Unexpected server bug | Report with `requestId` |

### Job-level error records

These appear in `GET /api/jobs/{id}/errors` and may coexist with
`status: succeeded`:

| Code | Meaning | Action |
|---|---|---|
| `AUDIO_TRIMMED` | A chunk stayed longer than its span after max stretch; the tail was cut | Lower `targetChunkSeconds`, raise `maxTimeStretch`, or shorten text |
| `EMOTION_TAGGING_FAILED` | Tagging failed; base tone used | Check keys/`emotionModel`; rerun |
| `EMOTION_TAGGER_ERROR` | The text model returned unusable JSON | Retry or change model |
| `SERVER_RESTARTED` | The process stopped while the job was running | Resubmit |
| Provider codes | `QUOTA_EXHAUSTED`, `GEMINI_HTTP_ERROR`, `PROVIDER_UNAVAILABLE`, `REQUEST_TIMEOUT`, … | Same recovery as above |

---

## 11. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Connection refused on `:8899` | Server not running | `awa serve --port 8899 --data-dir data` |
| Browser cannot open the console | Server bound to loopback only | Use `--host 0.0.0.0` on trusted networks, then the device IP |
| `404` on `/` | Old build without `public/` | Update the checkout |
| Job fails with `NO_API_KEYS` | No key and not mock | Add a key or enable mock |
| `QUOTA_EXHAUSTED` on every chunk | All keys cooling/exhausted | Wait, add keys, reset keys |
| `GEMINI_HTTP_ERROR` 400 | Wrong model/voice, or a directive the model rejects | Read `details.message`; refresh models |
| `GEMINI_HTTP_ERROR` 404 | Model retired for this key | `GET /api/models?refresh=1` and pick a listed model |
| `PROVIDER_UNAVAILABLE` | Gemini outage/high demand | Retry later |
| `REQUEST_TIMEOUT` | Long chunk or slow network | Raise `requestTimeoutSeconds` or lower `targetChunkSeconds` |
| Audio sounds garbled/noisy | Unsupported audio MIME from provider | Supported: `audio/wav`, `audio/L16`, `audio/pcm`; report the MIME |
| `AUDIO_TRIMMED` errors | Dense text in a short span | Lower `targetChunkSeconds`, raise `maxTimeStretch` |
| Tone seems read aloud | Custom instruction is too long or outside brackets | Keep it short; the provider wraps it as `[...]` |
| Emotion chunks too short | Every style change starts a request | Raise `minStyleChunkSeconds` or lower `emotionIntensity` |
| `EMOTION_TAGGING_FAILED` | Text model unavailable or bad JSON | Check `emotionModel` and keys; disable `autoEmotion` |
| `emotionOverrides` rejected | Cue index missing or emotion unknown | `details` lists the cue count and allowed emotions |
| Job stuck in `running` after restart | Process died | It is marked `failed` with `SERVER_RESTARTED` on next boot |
| Audio endpoint 409 after success | `keepJobAudio=false` | Enable it and rerun |
| Output shorter than the video | The last subtitle ends early | Expected: output covers the last cue |
| Duplicate key rejected | Same key added twice | Use the existing entry or reset it |
| MP3 output unavailable | `@breezystack/lamejs` not installed | `npm install` in the project |
| YouTube returns 403 | This IP is rate-limited/blocked by YouTube | Retry later, use another network, or configure a proxy; `yt-dlp` may still work |
| `PYTHON_NOT_FOUND` | No interpreter or wrong `pythonBin` | Point it at a venv with youtube-transcript-api and yt-dlp |
| Extraction returns no cues | Video has no captions in that language | Try `language: "auto"`, another code, or `method: "yt-dlp"` |
| `EXTRACTION_TIMEOUT` | Slow network or huge subtitle list | Raise `extractionTimeoutSeconds` |
| Translation `missing` cues | Model skipped indexes in a large batch | Lower `translateBatchChars` and retry |
| `DSH_MODEL_NOT_CONFIGURED` | Endpoint URL empty or key env unset | Set both, or use `method: "gemini"` |
| Console tab list overflows on a phone | Old build | Update; tabs scroll horizontally in current CSS |

---

## 12. Quota planning

Rough cost of one job (requests, not tokens):

```
ttsRequests ≈ ceil(totalSpeechSeconds / targetChunkSeconds)
            + number of emotion changes (when autoEmotion)
tagRequests ≈ ceil(cueCount / emotionBatchSize)   (when autoEmotion)
```

Example: a 10-minute video (600 s), 240 s chunks, no emotions → ~3 TTS
requests. With emotions changing every ~20 s and `minStyleChunkSeconds: 0` →
up to 30 TTS requests. Prefer 120–240 s chunks with moderate emotion changes.

`GET /api/health` reports key counts; `POST /api/style/analyze` and
`POST /api/srt/chunk` let you estimate before spending TTS quota.

---

## 13. Security and data handling

- The server binds `127.0.0.1` by default. Do not expose it publicly without
  authentication in front; the API can spend your Gemini quota.
- CORS is open (`*`) for local tooling. Bind carefully.
- API keys are stored as **plain text** in `data/keys.json` with mode `0600`
  (not encrypted). Protect the data directory.
- `GEMINI_API_KEY` from the environment is used in memory only.
- Job records, input SRT and audio live under `data/jobs/<id>/`. Delete jobs
  you no longer need.
- SRT text is sent to Gemini for synthesis and tagging. Do not submit secrets
  you would not send to the model provider.
- Responses never include full keys; logs show masks only.

---

## 14. Recipes

### Poll a job with backoff (Node)

```js
const BASE = 'http://127.0.0.1:8899'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const created = await fetch(`${BASE}/api/jobs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ srt: await (await import('node:fs/promises')).readFile('subs.srt', 'utf8') }),
}).then((response) => response.json())
const id = created.job.id
for (;;) {
  const { job } = await fetch(`${BASE}/api/jobs/${id}`).then((r) => r.json())
  if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
    if (job.status !== 'succeeded') {
      const errors = await fetch(`${BASE}/api/jobs/${id}/errors`).then((r) => r.json())
      throw new Error(JSON.stringify(errors.errors))
    }
    break
  }
  await sleep(1500)
}
const audio = Buffer.from(await fetch(`${BASE}/api/jobs/${id}/audio`).then((r) => r.arrayBuffer()))
await (await import('node:fs/promises')).writeFile('out.wav', audio)
```

### Preview emotions, then override one cue

```bash
# Tag
curl -s -X POST $BASE/api/style/analyze -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt)}" | jq '.emotions[2]'

# Create with a manual override for cue 3
jq -Rs '{srt: ., emotionOverrides: {"3": "excited"}}' subs.srt \
  | curl -s -X POST $BASE/api/jobs -H 'content-type: application/json' \
      --data-binary @- | jq '.job.id'
```

### Add several keys and check health

```bash
for KEY in "$K1" "$K2" "$K3"; do
  curl -s -X POST $BASE/api/keys -H 'content-type: application/json' \
    -d "{\"key\":\"$KEY\"}" > /dev/null
done
curl -s $BASE/api/health | jq '.keys'
```

---

## 15. Limits and known limitations

- Alignment is exact at chunk boundaries; inside a chunk, per-line drift is
  possible.
- One style per chunk: emotion changes split requests, so fine-grained acting
  costs quota.
- `generateContent` rejects `speech_metadata.style` (HTTP 400); delivery is
  therefore expressed with bracketed inline directives.
- WAV/MP3 only; no other containers.
- `mock` is a tone generator, not real speech.
- Voice **cloning/design** (custom `voice_...` ids) is not implemented. The
  server accepts any voice string, so a cloned voice id can still be passed by
  an agent that obtained one elsewhere.
- The console has no authentication; it inherits the server's network
  exposure.
- No streaming: a job finishes chunk by chunk, and audio is available only
  after assembly.

---

## 16. Development and verification

```bash
node --test test/           # full suite
node bin/awa.js serve --port 8899 --data-dir data
```

The suite covers SRT parsing, chunking (including style splits), key rotation
and error classification, WSOLA pitch preservation, WAV (mono/stereo) and MP3
encoding, model discovery, style tagging/parsing, manual overrides and the full
HTTP API against the mock provider.

For a safe end-to-end run without keys:

```bash
curl -s -X PATCH $BASE/api/settings -H 'content-type: application/json' -d '{"mock":true}'
```

## Speech to text and caption styles

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/subtitles/stt-engines` | Installed STT engines (with language) and every caption style |
| POST | `/api/subtitles/transcribe` | Transcribe a project's media or a video URL and build SRT + ASS: `{ projectId \| url, engine, language?, style?, save?, ...style options }` returns `srt`, `ass`, `cues`, `seconds`, `engine`, `style`, `saved` |
| POST | `/api/subtitles/ass` | Restyle SRT (or a project's subtitles) into ASS: `{ projectId?, srt?, style, ...style options }` returns `ass`, `cues`, `style` |
| POST | `/api/subtitles/resegment` | Re-cut SRT or a project's subtitles at word boundaries: `{ projectId?, srt?, maxSeconds?, maxChars? }` returns `srt`, `cues` |

Engines: `vosk-fa` (fastest), `vosk-en`, `faster-whisper` (multilingual, auto language) and `whisper-fa` (Persian fine-tune, most accurate). Engines run locally and return word timings. The `highlight` style turns each spoken word yellow at its real `word.start`/`word.end`, so it follows the audio. When a cue has no word timings (hand-written or translated SRT), word timing is estimated in proportion to word length.

Style options shared by `/api/subtitles/transcribe` and `/api/subtitles/ass`:

| Field | Default | Meaning |
| --- | --- | --- |
| `style` | `classic` | Caption animation id (list below) |
| `width`, `height` | 1080, 1920 | ASS script size |
| `fontSize` | auto | Exact caption size in pixels; auto is `round(min(width, height) * fontScale)` |
| `fontScale` | 0.055 | Size fraction used when `fontSize` is omitted |
| `padding` | 40 | Side margin in pixels (`MarginL`/`MarginR`); narrows the usable wrap width. It is not the box inner padding |
| `lineHeight` | 1.35 | Row pitch as a multiple of the font size; `0` falls back to 1.35 |
| `background` | none | Box colour as `#RRGGBB`; setting it switches to an opaque box (`BorderStyle 3`) |
| `backgroundOpacity` | 0.6 | Box opacity from 0 to 1; written as alpha in the ASS colour |
| `maxSeconds`, `maxChars` | see below | Longest cue in seconds / characters; `0` disables that limit |

Cue cutting rules:

- `/api/subtitles/transcribe` and `/api/subtitles/resegment` default to `maxSeconds: 6`, `maxChars: 84`; `0` disables one limit.
- `/api/subtitles/ass` uses the caller's values when either `maxSeconds` or `maxChars` is sent (the missing one counts as `0`); when both are omitted it cuts with the style's own limits (`highlight`: 28 chars / 3 s, `classic`: 32 / 3, `pop`: 24 / 2.5, `flash`: 16 / 1, ...). Send `0` for both to keep the cues exactly as given.
- Word timings from STT are preserved when a cue is split.

`lineHeight` is honoured by every style in the default `logical` mode: plain styles (`classic`, `fade`, `slide`, `shake`, `box`) place their wrapped rows manually, `typewriter` re-centres each revealed prefix, and every word-by-word style (`highlight`, `pop`, `flash`, `subtle`, `bounce`, `zoom`, `rainbow`, `words`, `karaoke`) is drawn as one positioned event per word. That also keeps RTL word order correct: libass never sees a multi-word run with per-word styling to reorder. With `bidi: "visual"` (only for players that do not apply bidi) the word styles fall back to one dialogue with plain libass wrapping, so `lineHeight` is not applied there.

Caption styles: `classic`, `highlight`, `words`, `karaoke`, `bounce`, `zoom`, `rainbow`, `typewriter`, `pop`, `fade`, `slide`, `shake`, `box`, `flash`, `subtle`.

What each one does:

| Style | Behaviour |
| --- | --- |
| `classic` | Static white text with a black outline, bottom-centred |
| `highlight` | Each spoken word turns yellow at its own word time |
| `words` | Words appear one by one as they are spoken and stay |
| `karaoke` | Each word fills from white to yellow over its own duration |
| `bounce` | The current word scales up a little and settles back |
| `zoom` | The current word zooms up more strongly and settles back |
| `rainbow` | Every word gets its own colour, static |
| `typewriter` | The spoken text is written word by word, re-centred as it grows |
| `pop` | The current word turns green and pops |
| `fade` | The whole caption fades in and out |
| `slide` | The caption rises from below the bottom margin |
| `shake` | The caption shakes briefly on entry |
| `box` | Opaque coloured box behind the text, rising on entry |
| `flash` | The current word turns yellow and bounces briefly |
| `subtle` | The current word is bright, upcoming words are dimmed |

```bash
# Style a project's subtitles: 80px, red box at 60%, 1.6 row pitch
curl -s -X POST $BASE/api/subtitles/ass -H 'content-type: application/json' \
  -d '{"projectId":"vid_...","style":"highlight","fontSize":80,"padding":40,"lineHeight":1.6,"background":"#FF0000","backgroundOpacity":0.6}' | jq -r '.ass'

# Transcribe and style in one call without saving yet
curl -s -X POST $BASE/api/subtitles/transcribe -H 'content-type: application/json' \
  -d '{"projectId":"vid_...","engine":"vosk-fa","style":"highlight","maxSeconds":6,"maxChars":84,"save":false}' | jq '{cues, seconds, engine, srt, ass}'
```

## Compressing a render

`POST /api/video/projects/{id}/compress` with `{ file?, codec: "av1" | "vp9", crf? }` starts a background task (poll `/api/video/tasks/{id}`) that re-encodes a render and adds the smaller file to the project's renders.

## Hardware render

`POST /api/video/projects/{id}/render-hardware` with `{ token?, quality?, codec?, bitrate?, fps?, input?: "file" | "frames", burnSubtitles? }` encodes with the Android MediaCodec app when it is reachable. The app announces its token to `POST /api/video/hw-encoder/announce`; `GET /api/video/hw-encoder` says whether one is known. `input: "file"` (default) sends the rendered file once and lets the app decode and encode locally; `input: "frames"` streams raw frames.

The same features are exposed over MCP (`awa` server in `mcp/`): `subtitles_transcribe`, `subtitles_ass`, `subtitles_resegment`, `subtitles_stt_engines`, `video_compress`, `video_render_hardware`, `video_task_status`. The subtitle tools accept the same style options (`fontSize`, `fontScale`, `padding`, `lineHeight`, `background`, `backgroundOpacity`, `maxSeconds`, `maxChars`, `bidi`).
