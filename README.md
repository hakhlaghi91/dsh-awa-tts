# Awa TTS Agent

**Agent-first SRT → speech pipeline.** Submit a SubRip subtitle file, let Gemini
TTS render it with rotating API keys, and get back one time-aligned WAV file.

خلاصهٔ فارسی: این پروژه فایل زیرنویس SRT را می‌گیرد، آن را به قطعات چنددقیقه‌ای
گروه‌بندی می‌کند، با کلیدهای API چرخشی به Gemini TTS می‌فرستد، سرعت قطعات را در
صورت لزوم بدون تغییر تن صدا اصلاح می‌کند و در نهایت یک فایل صوتی هم‌زمان‌شده با
زیرنویس می‌سازد. لحن و سبک خوانش (گوینده خبر، راوی داستان، مدرس و …) قابل انتخاب
است و یک مدل متنی می‌تواند برای هر خط زیرنویس احساس مناسب را خودش تشخیص دهد.
همهٔ تنظیمات، وضعیت کارها و خطاها از طریق یک API JSON قابل کنترل هستند.

## Why agent-first

- Every operation is a JSON HTTP endpoint; no HTML-only flow. `GET /api` is the
  capability index, `GET /openapi.json` the machine-readable contract.
- Stable error codes (`SRT_PARSE_ERROR`, `QUOTA_EXHAUSTED`, …) with structured
  `details`; every response carries a `requestId`.
- Asynchronous jobs with progress, per-job structured `errors`, searchable
  `logs`, cancellation and audio download.
- Everything configurable at runtime through `PATCH /api/settings`; every key
  manageable through `/api/keys`.
- A zero-dependency Node server; no database, no build step.

## Quick start

```bash
node bin/awa.js serve --port 8899 --data-dir data
```

Open **http://127.0.0.1:8899/** for the web console (humans), and
**http://127.0.0.1:8899/api** for the agent-facing JSON API. The full agent
manual is [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md).

Then, from another shell:

```bash
# A dry run without any API key
curl -s -X PATCH http://127.0.0.1:8899/api/settings \
  -H 'content-type: application/json' -d '{"mock": true}'

# Create a job from an SRT file
jq -Rs '{srt: ., name: "my video"}' subtitles.srt \
  | curl -s -X POST http://127.0.0.1:8899/api/jobs \
      -H 'content-type: application/json' --data-binary @- | jq

# Poll, read errors and logs, then download the WAV
curl -s http://127.0.0.1:8899/api/jobs/job_1a2b3c4d5e6f | jq '.job.status'
curl -s http://127.0.0.1:8899/api/jobs/job_1a2b3c4d5e6f/errors | jq
curl -s http://127.0.0.1:8899/api/jobs/job_1a2b3c4d5e6f/logs | jq
curl -s -o out.wav http://127.0.0.1:8899/api/jobs/job_1a2b3c4d5e6f/audio
```

Add real Gemini keys (any number):

```bash
curl -s -X POST http://127.0.0.1:8899/api/keys \
  -H 'content-type: application/json' -d '{"key":"AIza...","label":"account 1"}'
curl -s http://127.0.0.1:8899/api/keys | jq
```

## DSH plugin

`plugin/` is a DeepSeek Harness bundle (`dsh-awa-tts`) that supervises this server:

- starts it when the bundle is enabled and stops it when disabled,
- adds a settings card in **Plugins** with status, logs and start/stop/restart,
- registers the `awa_server` agent tool for every session,
- passes the provider keys configured in DSH to the server (names only are logged),
  so the "DSH model" translation method can use any provider in the profile.

Reinstall after deletion (the plugin resolves the server from its parent directory):

```bash
git clone https://github.com/leverpol9797/dsh-awa-tts.git
cd dsh-awa-tts
npm install
# then: Plugins > Add plugin > local directory > ./plugin
# or:   dsh plugin --profile web add ./plugin
```

The plugin reads `AWA_PROJECT_DIR`, `AWA_PORT`, `AWA_HOST` and `AWA_DATA_DIR`
when set, and otherwise uses the repository root, port 8899, 127.0.0.1 and
`<repo>/data`.

## Web console (for humans)

The server ships a small RTL Persian console at `/` with no build step:

- **تولید صوت** — upload or paste SRT, preview chunks, pick tone/voice/model,
  enable AI emotion tagging, create a job.
- **زیرنویس** — extract SRT from a YouTube URL (youtube-transcript-api or
  yt-dlp), translate it to colloquial/formal Persian with Gemini or the DSH
  model, download both SRTs, or send the result to the TTS form.
- **ویرایش ویدیو** (studio) — mobile-first editor with a preview stage,
  zoomable timeline (ruler, playhead, drag to shift, edge handles to trim),
  audio waveform, tool sheets and a segment inspector:
  - import a video (upload or YouTube with a quality picker and cookie box);
  - store, translate or extract subtitles;
  - generate captions from speech (STT) and style them: word-by-word highlight
    synced to word timings, exact font size, padding, background colour/opacity,
    row height, cue length limits;
  - generate the Awa dub and mix it with the original audio at any percentage;
  - add text, scene effects, colour filters, sound effects, fades and keyframes;
  - build the CapCut draft and edit it, with undo/redo history;
  - export ASS subtitles, an OTIO timeline or a zip of the draft, render a
    low-res proxy, and render the final MP4 in the browser with WebCodecs
    (burned-in Persian captions, custom font, soft-subtitle mux).
- **کارها** — live progress, structured errors, logs, detected emotions, audio
  player/download, cancel and delete.
- **کلیدها** — add/remove/reset Gemini keys with masked display and health.
- **تنظیمات** — every setting editable, with defaults and reset. Model (4 TTS
  models) and voice (30 Gemini voices, grouped by gender) are dropdowns.
- **راهنما** — quick start and API hints.

It is served by the same Node process, so there is nothing to deploy
separately. (GitHub Pages cannot host this project by itself: it needs the API
server. The console is plain HTML/CSS/JS and could be pointed at a remote API if
desired.)

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Persian web console (HTML) |
| GET | `/api` | Capability index and conventions |
| GET | `/openapi.json` | OpenAPI 3.1 contract |
| GET | `/api/health` | Server, job queue and key health |
| GET | `/api/providers` | Providers plus model, voice, language, tone and emotion catalogs |
| GET | `/api/models?refresh=1` | Discover TTS/text models from Gemini (cached 1h) |
| GET/PATCH/DELETE | `/api/settings` | Read, update any subset, reset |
| GET/POST | `/api/keys` | List masked keys / add one |
| DELETE | `/api/keys/{id}` | Remove a key |
| POST | `/api/keys/{id}/reset` | Clear cooldown/exhaustion |
| GET/POST | `/api/jobs` | List / create from `{srt, name?, settings?}` |
| GET/DELETE | `/api/jobs/{id}` | Detail / delete a finished job |
| GET | `/api/jobs/{id}/errors` | All structured errors |
| GET | `/api/jobs/{id}/logs` | Paged logs (`limit`, `offset`) |
| GET | `/api/jobs/{id}/audio` | Download the audio (WAV or MP3) |
| POST | `/api/jobs/{id}/cancel` | Cancel queued or running work |
| POST | `/api/srt/parse` | Parse SRT into cues (no job) |
| POST | `/api/srt/chunk` | Preview TTS chunks (no API call) |
| POST | `/api/style/analyze` | Let a text model pick an emotion per cue |
| POST | `/api/voice/preview` | Synthesize a short WAV voice sample |
| POST | `/api/subtitles/extract` | Extract SRT from a YouTube URL (transcript API or yt-dlp) |
| GET | `/api/subtitles/stt-engines` | Installed STT engines and every caption style |
| POST | `/api/subtitles/transcribe` | Transcribe project media or a URL to SRT + styled ASS (local STT engines, word timings) |
| POST | `/api/subtitles/ass` | Restyle SRT or project subtitles into ASS (font size, padding, row height, box colour/opacity, cue limits) |
| POST | `/api/subtitles/resegment` | Re-cut SRT or project subtitles at word boundaries |
| POST | `/api/translate` | Translate SRT to Persian, keeping cue timings |
| GET | `/api/dsh/providers` | Providers and models configured in the DSH profile |
| GET | `/api/video/system` | Toolchain (ffmpeg, ffprobe, yt-dlp, capcut-cli) and upload limits |
| GET/POST | `/api/video/projects` | List / create video projects |
| GET/DELETE | `/api/video/projects/{id}` | Read / delete one project |
| POST/GET | `/api/video/projects/{id}/media/{kind}` | Upload (raw body) / stream media with Range (`video`, `audio`, `subtitles`) |
| POST | `/api/video/projects/{id}/subtitles` | Store subtitle text |
| POST | `/api/video/youtube/formats` | Available download qualities for a YouTube URL |
| GET/POST/DELETE | `/api/video/youtube/cookies` | Status / store / remove the yt-dlp cookie file |
| POST | `/api/video/projects/{id}/youtube` | Download a YouTube video (quality id) as a task |
| GET | `/api/video/tasks/{id}` | Background task status and log |
| POST/GET | `/api/video/projects/{id}/draft` | Build or reuse the CapCut draft / read its timeline |
| POST | `/api/video/projects/{id}/draft/command` | Run one whitelisted capcut-cli command |
| GET | `/api/video/enums/{category}` | capcut-cli enum slugs (transitions, masks, fonts, ...) |
| GET | `/api/video/actions` | Named actions shared by the UI and agents |
| POST | `/api/video/projects/{id}/action` | Run one named action (add text/effect/filter/fade/keyframe, restyle, loudness, exports, preview, soft subtitles, undo/redo/history) |
| GET | `/api/video/projects/{id}/files/{path}` | Download a generated file (exports, zips, previews) |
| POST | `/api/video/projects/{id}/render` | Mux browser-encoded H.264 with the project audio |
| GET | `/api/video/projects/{id}/renders/{file}` | Download a rendered MP4 |

Success bodies contain `ok: true`; failures return
`{ok: false, requestId, error: {code, message, details}}` with an HTTP status
mapped from the code.

## Settings

All fields are mutable at runtime; unknown names or out-of-range values are
rejected with the allowed names in `error.details`.

| Setting | Default | Meaning |
|---|---|---|
| `model` | `gemini-3.8-flash-tts` | Gemini TTS model |
| `voice` | `Kore` | Prebuilt voice name |
| `tonePreset` | `none` | Reading tone: `none`, `news`, `storyteller`, `teacher`, `friendly`, `advertisement`, `meditation` |
| `tonePrompt` | `""` | Custom tone instruction; overrides the preset |
| `stylePrompt` | `""` | Low-level extra style instruction |
| `autoEmotion` | `false` | Let a text model choose an emotion per cue |
| `emotionModel` | `gemini-3.5-flash-lite` | Text model used for tagging |
| `emotionBatchSize` | `120` | Cues per tagging request |
| `emotionIntensity` | `3` | Tagger expressiveness, 1 (sparse) to 5 (dense) |
| `language` | `auto` | Explicit spoken language (fa, en, ar, tr, …) |
| `outputFormat` | `wav` | Final container: `wav` or `mp3` |
| `mp3Bitrate` | `64` | MP3 bitrate in kbps (32–160) |
| `minStyleChunkSeconds` | `5` | Do not start a style-driven chunk shorter than this |
| `pythonBin` | `""` | Python with youtube-transcript-api and yt-dlp (auto-detected when empty) |
| `subtitleLanguage` | `auto` | Preferred source subtitle language |
| `extractionTimeoutSeconds` | `120` | Timeout for one extraction command |
| `translateModel` | `gemini-3.5-flash-lite` | Gemini text model for SRT translation |
| `translateStyle` | `colloquial` | `colloquial` or `formal` Persian |
| `translateBatchChars` | `2500` | Characters grouped per translation request |
| `dshModelBaseUrl` | `https://api.subq.ai/v1` | OpenAI-compatible endpoint for the "DSH model" method |
| `dshModelName` | `subq-savant-1.4` | Model id for that endpoint |
| `dshApiKeyEnv` | `SUBQ_API_KEY` | Environment variable holding its key |
| `dshConfigPath` | `""` | Explicit DSH profile patch path (auto-detected from `DSH_PROFILE_DIR`/`DSH_HOME`) |
| `apiBase` | Gemini v1beta URL | REST base (proxies, tests) |
| `targetChunkSeconds` | `240` | Soft target spoken length of one request |
| `maxChunkChars` | `6000` | Hard character cap per request |
| `charsPerSecond` | `13` | Reading rate used for estimates |
| `sampleRate` | `24000` | Output/timeline rate |
| `maxTimeStretch` | `0.25` | Max speed change without pitch shift |
| `requestTimeoutSeconds` | `300` | Per-request timeout |
| `retryPerKey` | `1` | Attempts per key before rotating |
| `keyCooldownSeconds` | `60` | Cooldown for a rate-limited key |
| `maxKeyFailures` | `3` | Failures before a key is marked exhausted |
| `concurrency` | `1` | Jobs processed in parallel |
| `mock` | `false` | Use the local tone provider |
| `keepJobAudio` | `true` | Keep generated WAV files |
| `logLimit` | `2000` | Retained log rows per job |

## How a job runs

1. **Parse** the SRT (BOM, CRLF, dot/comma milliseconds, multiline cues).
2. **Tag emotions** (optional, `autoEmotion`): a Gemini text model reads the
   cues in batches and assigns one delivery emotion to each. In `mock` mode a
   deterministic heuristic is used instead. A tagging failure is recorded but
   does not fail the job.
3. **Chunk** consecutive cues until `targetChunkSeconds` (estimated) or
   `maxChunkChars` would be exceeded; with emotion tagging, a chunk also ends
   where the emotion changes (after `minStyleChunkSeconds`). One 4-minute chunk
   saves API quota compared with one request per subtitle line.
4. **Synthesize** each chunk with the next healthy key and its composed style
   (tone preset or custom prompt + emotion). A `429`/quota response cools that
   key down and the same chunk is retried with the next key; auth failures
   exhaust a key until it is reset.
5. **Fit** the generated audio into the chunk's subtitle span. If it is longer
   than the span, WSOLA time-stretching shortens it (up to `maxTimeStretch`)
   without changing pitch. Only audio that still does not fit is trimmed, and
   that is recorded as an `AUDIO_TRIMMED` error.
6. **Assemble** every chunk on one timeline at its own cue start, mix overlaps,
   pad gaps with silence, keep trailing subtitle time silent, then encode WAV
   or MP3.

## Tone and emotion

- `language` adds the language name to the delivery directive; `auto` lets the model detect it.
- `emotionIntensity` (1–5) controls how often the tagger changes emotion.
- Per-job `emotionOverrides` (`{cueIndex: emotion}`) win over AI tags; the console exposes them as editable rows after "پیش‌نمایش احساسات".
- `tonePreset` selects one of the six reading styles (`news`, `storyteller`,
  `teacher`, `friendly`, `advertisement`, `meditation`) or `none`.
- `tonePrompt` overrides the preset with free text; `stylePrompt` is appended as
  a low-level instruction.
- `autoEmotion: true` runs a Gemini text model over the cues and assigns one of
  26 emotions to each. The chunker then starts a new TTS request where the
  emotion changes, so each chunk is performed with the matching delivery.
- `POST /api/style/analyze` previews the tags for an SRT (or plain text lines)
  without creating a job.
- In `mock` mode tagging uses a deterministic heuristic, so the whole flow works
  offline.

## Subtitle extraction and translation

```bash
# Extract SRT from a YouTube URL (auto: transcript API, then yt-dlp)
curl -s -X POST $BASE/api/subtitles/extract -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/VIDEO_ID","method":"auto"}' | jq '{method,cueCount,language,srt}'

# Translate it to colloquial Persian, keeping cue timings
curl -s -X POST $BASE/api/translate -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . source.srt), \"method\": \"gemini\", \"style\": \"colloquial\"}" \
  | jq -r '.srt' > persian.srt
```

- Extraction needs Python with `youtube-transcript-api` and `yt-dlp`
  (`pythonBin`; auto-detected from the Persian-dubbing venv when present).
- `method: "auto"` falls back to yt-dlp and reports the fallback in `warning`.
- Translation methods: `gemini` (the project's rotating keys, model from
  `translateModel`) or `dsh` (an OpenAI-compatible endpoint configured by
  `dshModelBaseUrl`, `dshModelName` and the key in `dshApiKeyEnv`; a
  loopback endpoint needs no key). `GET /api/models?source=dsh` lists its models.
- The output SRT keeps every source cue index and timestamp; only the text is
  translated.
- `GET /api/dsh/providers` lists every provider configured in the DSH profile,
  including Google's native models (served through the Gemini path).

## CLI

The CLI talks to a running server (`AWA_URL`, default `http://127.0.0.1:8899`).

```bash
awa serve --port 8899 --data-dir data
awa health
awa settings get
awa settings set mock=true targetChunkSeconds=120
awa keys add AIza... --label main
awa jobs create --file subtitles.srt --wait --name "episode 1"
awa jobs errors job_1a2b3c4d5e6f
awa jobs audio job_1a2b3c4d5e6f --out episode1.wav
awa srt chunk --file subtitles.srt
```

## Architecture

```
bin/awa.js        CLI (serve + HTTP client commands)
public/           web console (index.html, app.js, video.js, style.css)
docs/             agent guide
src/server.js     zero-dependency JSON HTTP API + static console
src/settings.js   settings schema/validation + key storage
src/keys.js       key rotation and health
src/gemini.js     Gemini TTS provider (generateContent, AUDIO)
src/geminiTransport.js  Gemini JSON transport + key rotation
src/textModel.js  small Gemini text model for emotion tagging
src/style.js      tone presets, emotions, tagger prompt/parser
src/catalog.js    TTS model and voice catalogs
src/mp3.js        MP3 encoding (lamejs)
src/modelDiscovery.js  live Gemini model list with cache/fallback
src/youtube.js    YouTube subtitle extraction (transcript API + yt-dlp)
src/translate.js  SRT translation (Gemini or OpenAI-compatible endpoint)
src/mock.js       deterministic offline provider
src/srt.js        SubRip parser/serializer
src/chunker.js    cue grouping and duration estimates
src/audio.js      WAV codec, resampling, WSOLA, mixing timeline
src/jobs.js       queue, pipeline, errors, logs, persistence
src/video.js      video projects: media upload/probe, YouTube import, CapCut draft, render mux
src/openapi.js    API contract
```

Runtime state lives under `--data-dir` (`settings.json`, `keys.json`,
`jobs/<id>/`). API keys are stored `0600` and only ever returned masked.

## Limitations

- Alignment is exact at chunk boundaries; inside a chunk, speech can drift
  slightly from each individual subtitle line. Lower `targetChunkSeconds` for
  tighter per-line sync at the cost of more API requests.
- WAV output only. Convert to MP3 with `ffmpeg` if needed.
- Gemini TTS returns audio for the whole prompt; per-cue splitting would need a
  separate request per cue (quota-expensive).
- `mock` mode is a tone generator, not real speech.
- Tone and emotion are delivered as bracketed inline directives at the start of
  each chunk (Gemini treats `[..]` as a delivery note, not text). `generateContent`
  rejects the newer `speech_metadata.style` field (HTTP 400), so there is no
  per-word style metadata; style changes are applied per chunk.
- Emotion tagging costs one text-model request per `emotionBatchSize` cues and one
  extra TTS request per style change. Disable `autoEmotion` or raise
  `minStyleChunkSeconds` to save quota.
- The video editor renders in the browser, not on the server: WebCodecs encodes
  H.264 from a canvas and the server only muxes it with the audio
  (`-c:v copy`). Browsers without WebCodecs fall back to nothing, and the
  in-browser pass is best-effort: playback capture can present too few frames,
  in which case the exact per-frame seek pass runs instead (slower).
- Burned-in captions require re-encoding the whole video. Soft subtitle tracks
  in the MP4 are not written by the mux step yet.
- YouTube needs a JS runtime for the player challenge (yt-dlp uses Node here)
  and often a `cookies.txt`; both are handled, but stale cookies fail again.
- CapCut drafts made here are desktop-format drafts. They open in the desktop
  editor; the Android app has no draft import, so media must be imported there.
- Demucs-style vocal/music separation is not included; capcut-cli has no source
  separation command.

## Tests

```bash
node --test test/
```

Covers SRT parsing, chunking, key rotation/error mapping, WSOLA pitch
preservation, WAV round-trip, timeline mixing, the full HTTP API against the
mock provider, and the video project API (media upload with Range streaming,
CapCut draft building, the original-audio volume, H.264 muxing and YouTube
cookie storage).
