# Awa TTS server

Runs the local [Awa TTS](../README.md) service as a supervised child of DeepSeek
Harness, so every session on this machine can use it while the plugin is
enabled. The plugin lives in `plugin/` beside the server, so a fresh clone is
self-contained.

## What it does

- Starts `node <project>/bin/awa.js serve` when the bundle is enabled and stops
  it when the bundle is disabled or DSH exits.
- Serves the settings card at `/awa/api` for the row's configuration page in
  **Plugins**.
- Resolves the provider API keys referenced by the DSH profile through the Host's
  credentials service and passes them to the server process, so the "DSH model"
  translation method can use any configured provider. Only key *names* are logged.
  Override the list with `AWA_DSH_KEY_NAMES` (comma-separated environment names).
- Registers the `awa_server` agent tool with `status`, `start`, `stop`,
  `restart` and `logs` actions, so agents can manage it too.
- Detects a server that was started outside the plugin and reports it as
  `external` without ever stopping it.

## Defaults

| Value | Default | Override |
|---|---|---|
| Project directory | `/root/projects/awa-tts` | `AWA_PROJECT_DIR` |
| Port | `8899` | `AWA_PORT` |
| Host | `127.0.0.1` | `AWA_HOST` |
| Data directory | `<project>/data` | `AWA_DATA_DIR` |

## Using it

1. Enable the bundle in **Plugins**.
2. Open its row configuration to see status, port, pid, key/job counts and the
   recent server log; use **Start**, **Stop**, **Restart** or **Refresh**.
3. Any session can then call `http://127.0.0.1:8899/api` (see
   `docs/AGENT_GUIDE.md` in the Awa project) or use the `awa_server` tool.

## The web console

The supervised server also serves the Persian console at `http://127.0.0.1:8899/`.
Besides the TTS tabs (تولید صوت، زیرنویس، کارها، کلیدها، تنظیمات، راهنما) it has a
mobile-first **ویرایش ویدیو** studio that drives the video project API:

- preview stage with transport, playhead and a zoomable timeline (ruler,
  drag to shift, edge handles to trim, audio waveform);
- media panel: video upload or YouTube import (quality picker plus a cookie box
  for the bot check);
- text panel: store/translate/extract subtitles and add captions at the playhead;
- effects panel: scene effects, colour filters and sound effects from the
  capcut-cli catalog;
- audio panel: generate the Awa dub, mix the original audio at any percentage,
  offset the dub and normalise loudness;
- export panel: build the CapCut draft, export ASS/OTIO/zip, render a proxy and
  render the final MP4 in the browser with WebCodecs (burned-in captions,
  custom font, soft-subtitle mux);
- history panel: undo/redo over the draft snapshots.

Every one of those operations is also a named action for agents
(`GET /api/video/actions`, `POST /api/video/projects/{id}/action`), so the UI and
an agent share one contract.

## Limitations

- The plugin only supervises the server process; it does not install Awa or
  its npm dependencies.
- If another process already listens on the port, the plugin reports the
  server as external and leaves it alone.
- API keys for Gemini are managed by the Awa server itself
  (`POST /api/keys`), not by this plugin.
