# Agent guide: driving Awa TTS

This document is the complete operating manual for an agent that uses the
`awa-tts` service. Everything here is reachable through the JSON HTTP API; the
web console at `/` uses exactly the same endpoints.

- Base URL: `http://127.0.0.1:8899` by default (`AWA_URL` in the CLI).
- Contract: `GET /openapi.json`; capability index: `GET /api`.
- All request and response bodies are JSON objects, except the WAV download.
- Never send API keys anywhere except `POST /api/keys`. Keys are stored on the
  server at `data/keys.json` (mode `0600`) and are only ever returned masked.

## 1. Mental model

A **job** turns one SRT document into one WAV file:

1. The SRT is parsed into **cues** (start, end, text).
2. Cues are grouped into **chunks** sized for a single TTS request
   (`targetChunkSeconds`, `maxChunkChars`).
3. Each chunk is sent to Gemini TTS using the next healthy **key** from the
   key pool.
4. Generated audio is fitted into the chunk's subtitle span with WSOLA time
   stretching (pitch preserved), then placed on a single timeline at the
   chunk's start time.
5. The timeline is encoded as a 16-bit mono WAV.

Jobs are asynchronous. `POST /api/jobs` returns immediately; poll
`GET /api/jobs/{id}` until `status` is terminal.

## 2. Fast path (copy-paste)

```bash
BASE=http://127.0.0.1:8899

# 0. Is the service healthy and does it have keys?
curl -s $BASE/api/health | jq

# 1. Add a key (repeat for as many accounts as you have)
curl -s -X POST $BASE/api/keys -H 'content-type: application/json' \
  -d '{"key":"AIza...","label":"account 1"}' | jq

# 2. (optional) tune this run
curl -s -X PATCH $BASE/api/settings -H 'content-type: application/json' \
  -d '{"targetChunkSeconds":240,"voice":"Kore"}' | jq

# 3. Submit an SRT file and remember the job id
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

# 5. Inspect errors/logs, then download
curl -s $BASE/api/jobs/$JOB/errors | jq
curl -s $BASE/api/jobs/$JOB/logs | jq '.logs[-5:]'
curl -s -o out.wav $BASE/api/jobs/$JOB/audio
```

## 3. Conventions

- Success bodies contain `"ok": true`; failures contain
  `{"ok": false, "requestId": "...", "error": {"code", "message", "details"}}`.
- `requestId` is also returned in the `x-request-id` header. Include it when
  reporting a bug.
- HTTP status comes from the error code: `400` validation/SRT/keys,
  `404` unknown route/job/key, `409` job state conflicts, `429` quota,
  `502` Gemini failure, `503` provider unreachable, `504` timeout.
- Unknown settings are rejected with `error.details.allowed`.
- Do not retry a `POST` blindly after a network error: check
  `GET /api/jobs` first to see whether the job was created.

## 4. Endpoint reference

### Discovery

| Method | Path | Result |
|---|---|---|
| GET | `/` | Persian web console (HTML, for humans) |
| GET | `/api` | Endpoint list, conventions, version |
| GET | `/openapi.json` | OpenAPI 3.1 document |
| GET | `/api/health` | Uptime, queue, key counts, active provider |
| GET | `/api/providers` | Providers plus `models` (4), `voices` (30), `languages` (17), `tones` (7), `emotions` (26) and `textModels` |
| GET | `/api/models?refresh=1` | Live Gemini TTS/text model list (cached 1 hour, static fallback with `warning`) |

`GET /api/health` example:

```json
{
  "ok": true,
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 42,
  "jobs": { "total": 3, "running": 1, "queued": 0 },
  "keys": { "total": 2, "available": 2, "cooling": 0, "exhausted": 0 },
  "provider": "gemini"
}
```

### Settings

```bash
curl -s $BASE/api/settings | jq '.settings'
curl -s -X PATCH $BASE/api/settings -H 'content-type: application/json' \
  -d '{"model":"gemini-3.8-flash-tts","targetChunkSeconds":120}' | jq '.settings'
curl -s -X DELETE $BASE/api/settings | jq '.settings'   # reset to defaults
```

`PATCH` accepts any subset. Values are validated by type and range; the whole
patch is rejected if one field is invalid.

### API keys

```bash
# add (201)
curl -s -X POST $BASE/api/keys -H 'content-type: application/json' \
  -d '{"key":"AIza...","label":"main"}' | jq

# list (masked only)
curl -s $BASE/api/keys | jq '.keys[] | {id,label,masked,status:.state.status}'

# reset a cooled-down/exhausted key
curl -s -X POST $BASE/api/keys/key_1a2b/reset | jq

# remove
curl -s -X DELETE $BASE/api/keys/key_1a2b | jq
```

Keys can also come from `GEMINI_API_KEY` in the server environment when the
store is empty.

### Jobs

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
    "progress": { "stage": "queued", "chunksTotal": 2, "chunksDone": 0, "percent": 0 },
    "input": { "cueCount": 105, "durationSeconds": 266.973, "chunkCount": 2 },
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

`settings` inside the create body overrides global settings for this job only.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/jobs?status=&limit=&offset=` | Newest first, `limit` ≤ 200 |
| GET | `/api/jobs/{id}` | Summary + settings + chunks + errors + last 100 logs |
| DELETE | `/api/jobs/{id}` | Finished jobs only; removes files |
| GET | `/api/jobs/{id}/errors` | Structured per-job errors |
| GET | `/api/jobs/{id}/logs?limit=&offset=` | Paged from newest backwards |
| GET | `/api/jobs/{id}/audio` | `audio/wav` download; `409 JOB_NOT_READY` if unfinished or `keepJobAudio=false` |
| POST | `/api/jobs/{id}/cancel` | Queued or running jobs |

### SRT utilities (no job, no API cost)

```bash
curl -s -X POST $BASE/api/srt/parse -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt)}" | jq '{cueCount,durationSeconds}'

curl -s -X POST $BASE/api/srt/chunk -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt), \"settings\": {\"targetChunkSeconds\": 60}}" | jq
```

Use `/api/srt/chunk` before a real run to predict request count and quota use.

Preview AI emotion tags (uses one text-model request per batch; in mock mode it is a local heuristic):

```bash
curl -s -X POST $BASE/api/style/analyze -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . subs.srt)}" | jq '.emotions[:5]'
```

The request accepts `srt` or `text` (one cue per line) and an optional `settings` override object. The response keeps cue order and adds `emotion`, `note` and `textPreview`.

## 5. Settings reference

| Name | Type | Default | Range | Effect |
|---|---|---|---|---|
| `model` | string | `gemini-3.8-flash-tts` | non-empty | TTS model; known ids come from `GET /api/providers` |
| `voice` | string | `Kore` | non-empty | Prebuilt voice name; 30 known voices come from `GET /api/providers` |
| `tonePreset` | enum | `none` | none/news/storyteller/teacher/friendly/advertisement/meditation | Reading tone; see `tones` in `GET /api/providers` |
| `tonePrompt` | string | `""` | ≤ 2000 | Custom tone; overrides the preset |
| `stylePrompt` | string | `""` | ≤ 2000 | Low-level extra style instruction |
| `autoEmotion` | boolean | `false` | — | Let a text model assign an emotion per cue |
| `emotionModel` | string | `gemini-3.5-flash-lite` | non-empty | Text model used for tagging |
| `emotionBatchSize` | integer | `120` | 20–400 | Cues per tagging request |
| `emotionIntensity` | integer | `3` | 1–5 | How often the tagger changes emotion |
| `language` | enum | `auto` | auto/fa/en/ar/tr/de/fr/es/ru/it/hi/ur/az/zh/ja/ko/ps | Explicit spoken language |
| `outputFormat` | enum | `wav` | wav/mp3 | Final audio container |
| `mp3Bitrate` | integer | `64` | 32–160 | MP3 bitrate (kbps) |
| `minStyleChunkSeconds` | number | `5` | 0–60 | Shortest style-driven chunk |
| `apiBase` | URL | Gemini v1beta | http(s) | REST base (proxy/test) |
| `targetChunkSeconds` | number | `240` | 10–480 | Soft chunk length; lower = tighter sync, more requests |
| `maxChunkChars` | integer | `6000` | 200–8000 | Hard text cap per request |
| `charsPerSecond` | number | `13` | 4–40 | Reading-rate estimate for chunking |
| `sampleRate` | integer | `24000` | 8000–48000 | Output/timeline rate |
| `maxTimeStretch` | number | `0.25` | 0–0.5 | Max speed change (pitch preserved) |
| `requestTimeoutSeconds` | number | `300` | 10–900 | Per Gemini request |
| `retryPerKey` | integer | `1` | 0–5 | Attempts per key before rotating |
| `keyCooldownSeconds` | number | `60` | 0–3600 | Cooldown after a quota error |
| `maxKeyFailures` | integer | `3` | 1–100 | Failures before a key is exhausted |
| `concurrency` | integer | `1` | 1–4 | Jobs processed in parallel |
| `mock` | boolean | `false` | — | Local tone provider, no Gemini calls |
| `keepJobAudio` | boolean | `true` | — | Keep WAV files on disk |
| `logLimit` | integer | `2000` | 100–100000 | Retained log rows per job |

### Choosing `targetChunkSeconds`

Gemini bills per request and per audio token, not per subtitle line. Grouping
cues into one request is what makes a day of quota useful:

| Target | Requests for a 10-min video | Sync quality |
|---|---|---|
| 30 s | ~20 | Very tight per line |
| 120 s | ~5 | Good |
| 240 s | ~3 | Boundary-accurate; some drift inside a chunk |

A 4-minute chunk was verified live with Gemini 3.8 TTS and produced a single
240 s audio response.

## 6. Error catalog and recovery

| Code | HTTP | Meaning | Recovery |
|---|---|---|---|
| `VALIDATION_ERROR` | 400 | Bad field, unknown setting, bad range, oversized body | Read `details`; fix the request |
| `INVALID_JSON` | 400 | Body is not a JSON object | Send valid JSON |
| `SRT_PARSE_ERROR` | 400 | Bad timestamp, empty cue, empty document | Check `details.block`/`details.line` |
| `NO_API_KEYS` | 400 | No key configured and not mock | Add a key or set `mock=true` |
| `NOT_FOUND` | 404 | Unknown route, job or key | Check the id/path |
| `JOB_NOT_READY` | 409 | Audio requested before completion | Poll `progress`, retry |
| `JOB_NOT_RUNNING` | 409 | Cancel on a finished job | Nothing to cancel |
| `JOB_CANCELLED` | 409 | The job was cancelled | Expected |
| `QUOTA_EXHAUSTED` | 429 | Every key cooling/exhausted | Wait `retryAfterSeconds`, add keys, or reset keys |
| `GEMINI_HTTP_ERROR` | 502 | Gemini rejected the request (model/voice/format) | Read `details.status`/`details.message` |
| `EMOTION_TAGGER_ERROR` | 502 | The tagger output was not valid JSON | Retry, switch `emotionModel`, or disable `autoEmotion` |
| `PROVIDER_UNAVAILABLE` | 503 | Network/5xx from Gemini | Retry later |
| `REQUEST_TIMEOUT` | 504 | No answer within the timeout | Raise `requestTimeoutSeconds` or retry |
| `INTERNAL_ERROR` | 500 | Unexpected server bug | Report with `requestId` |

Per-job error records can also carry:

| Code | Meaning |
|---|---|
| `AUDIO_TRIMMED` | A chunk stayed longer than its span even after max stretch; its tail was cut. Lower `targetChunkSeconds` or raise `maxTimeStretch`. |
| `SERVER_RESTARTED` | The process stopped while the job was running. |
| `EMOTION_TAGGING_FAILED` | AI emotion tagging failed; the job continued with the base tone only. |
| `EMOTION_TAGGER_ERROR` | The text model returned unusable JSON for emotion tags. |

## 7. Job lifecycle

```
queued → running → succeeded
   │         │
   │         ├→ failed
   │         └→ cancelled
   └→ cancelled (cancel before start)
```

Progress stages: `queued`, `preparing`, `tagging`, `synthesizing`,
`assembling`, `done`, `failed`, `cancelled`. Poll every 1–3 seconds; `progress.percent` is 0–100 and
`progress.chunksDone/chunksTotal` is the reliable measure.

Cancellation is cooperative: `POST /cancel` aborts the in-flight Gemini request
and the job ends as `cancelled`.

## 8. Key rotation semantics

- Keys are used round-robin while healthy.
- `429` (or a quota-flavored `403`): the key cools down for
  `max(retry-after, keyCooldownSeconds)` and the same chunk is retried on the
  next key. The job does not fail.
- `401`/invalid-key `403`: the key is `exhausted` until `POST /api/keys/{id}/reset`.
- After `maxKeyFailures` failures any key becomes `exhausted`.
- If no key is usable the chunk fails with `QUOTA_EXHAUSTED` and
  `details.retryAfterSeconds` / `details.keys`.
- Health counts are at `GET /api/health`; full masked state at `GET /api/keys`.

## 9. Timing and audio assembly

For each chunk with subtitle span `[start, end]`:

- `target = end - start`.
- If generated audio is longer than `target`, WSOLA compresses it by
  `target / generated` (clamped to `1 - maxTimeStretch`); pitch is preserved.
- Anything still longer than `target` is trimmed and recorded as
  `AUDIO_TRIMMED`.
- If it is shorter, it is placed at `start` and the gap stays silent.
- Overlapping chunks are mixed on a float timeline (no integer overflow).
- Output covers the last subtitle end, so trailing video is silent.
- Output is 16-bit mono WAV at `sampleRate`.

Alignment is exact at chunk boundaries. Inside a chunk, individual lines may
drift by a second or two depending on speech rate; use a smaller
`targetChunkSeconds` if per-line accuracy matters.

## 10. CLI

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

`AWA_URL` overrides the server address. Every command prints JSON.

## 11. Mock mode for tests

```bash
curl -s -X PATCH $BASE/api/settings -H 'content-type: application/json' -d '{"mock":true}'
```

The mock provider returns a deterministic speech-like tone whose duration
matches the character estimate, so the full pipeline (chunking, stretching,
assembly, WAV) runs without keys or network. Turn it off before real use.

## 12. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Job failed with `NO_API_KEYS` | No key and not mock | Add a key or enable mock |
| `QUOTA_EXHAUSTED` on every chunk | All keys cooling | Wait, add keys, or reset keys |
| `GEMINI_HTTP_ERROR` 400 | Wrong model/voice for the key | Check `details.message`; use `gemini-3.8-flash-tts` |
| Audio is garbled/noisy | Unsupported audio MIME from provider | Supported: `audio/wav`, `audio/L16`, `audio/pcm` |
| Output shorter than expected | Last subtitle ends early | Expected: output covers subtitle end |
| Audio endpoint `409` after success | `keepJobAudio=false` | Enable it and rerun |
| `AUDIO_TRIMMED` errors | Chunks too dense for their span | Lower `targetChunkSeconds`, raise `maxTimeStretch` |
| `EMOTION_TAGGING_FAILED` | Text model unavailable or bad JSON | Check `emotionModel`, keys, or set `autoEmotion=false` |
| Emotion chunks feel too short | Every style change starts a request | Raise `minStyleChunkSeconds` or lower emotion variety in the tagger prompt |
| Job stuck in `running` after restart | Process died | It is marked `failed` with `SERVER_RESTARTED` on next boot |
| `404` on `/` | Old build without the UI | Update to a version that ships `public/` |

## 13. Security and data handling

- The server binds `127.0.0.1` by default; do not expose it publicly without
  putting authentication in front.
- API keys are stored as plain text in `data/keys.json` with mode `0600`
  (not encrypted). Protect the data directory.
- Job records and WAVs live under `data/jobs/<id>/`; delete jobs you no longer
  need (`DELETE /api/jobs/{id}`).
- SRT text is sent to Gemini for synthesis. Do not submit subtitles containing
  secrets you would not send to the model provider.
- Response bodies never include full keys; logs show masks only.

## 14. Minimal Node client

```js
const BASE = 'http://127.0.0.1:8899'
const srt = await (await import('node:fs/promises')).readFile('subs.srt', 'utf8')
const created = await fetch(`${BASE}/api/jobs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ srt, name: 'node client' }),
}).then((r) => r.json())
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
  await new Promise((resolve) => setTimeout(resolve, 1500))
}
const wav = Buffer.from(await fetch(`${BASE}/api/jobs/${id}/audio`).then((r) => r.arrayBuffer()))
await (await import('node:fs/promises')).writeFile('out.wav', wav)
```
