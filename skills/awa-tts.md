---
name: awa-tts
description: تبدیل زیرنویس SRT به گفتار با سرویس محلی Awa TTS (Gemini TTS، چرخش کلیدها، لحن و احساسات، خروجی WAV/MP3) و مدیریت سرور آن. Use when asked to turn subtitles into audio, dub a video, preview a voice, tag emotions, or manage the Awa TTS server.
whenToUse: هر وقت کاربر خواست زیرنویس یا متن را به صدا تبدیل کند، ویدیویی را دوبله کند، صدا/مدل TTS را ببیند یا تست کند، یا سرور awa-tts را اجرا/تنظیم کند.
---

# Awa TTS (آوا)

پروژه در `/root/projects/awa-tts` است. سرویس یک سرور Node با API JSON است (بدون وابستگی اجباری به DSH).

## اجرا

```bash
cd /root/projects/awa-tts
node bin/awa.js serve --port 8899 --data-dir data
```

پورت پیش‌فرض ۸۸۹۹ است (`AWA_URL`). رابط گرافیکی فارسی: `http://127.0.0.1:8899/`

## کارهای رایج

```bash
BASE=http://127.0.0.1:8899

# سلامت و کلیدها
curl -s $BASE/api/health | jq
curl -s -X POST $BASE/api/keys -H 'content-type: application/json' -d '{"key":"AIza..."}' | jq

# ساخت کار از SRT
jq -Rs '{srt: ., name: "demo"}' subs.srt \
  | curl -s -X POST $BASE/api/jobs -H 'content-type: application/json' --data-binary @- | jq

# وضعیت، خطاها و لاگ‌ها
curl -s $BASE/api/jobs/<id> | jq
curl -s $BASE/api/jobs/<id>/errors | jq
curl -s $BASE/api/jobs/<id>/logs | jq
curl -s -o out.wav $BASE/api/jobs/<id>/audio

# استخراج زیرنویس از یوتیوب (transcript API یا yt-dlp)
curl -s -X POST $BASE/api/subtitles/extract -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/VIDEO_ID","method":"auto"}' | jq

# ترجمهٔ زیرنویس به فارسی (خروجی همیشه یک فایل SRT است)
curl -s -X POST $BASE/api/translate -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . source.srt), \"method\": \"gemini\", \"style\": \"colloquial\"}" \
  | jq -r '.srt' > persian.srt

# پرووایدرها و مدل‌های تنظیم‌شده در DSH
curl -s $BASE/api/dsh/providers | jq
```

- پلاگین `dsh-awa-tts` ابزار `awa_server` را هم ثبت می‌کند: `status`، `start`، `stop`، `restart`، `logs`.
- روش ترجمه `dsh` هر پرووایدر DSH را می‌پذیرد؛ کلیدها توسط خود پلاگین از DSH منتقل می‌شوند و فقط نامشان لاگ می‌شود. Google از مسیر بومی Gemini با کلیدهای آوا کار می‌کند.
```

- تنظیمات را می‌توان در هر زمان با `PATCH /api/settings` عوض کرد: مدل، صدا، زبان، لحن (`tonePreset`)، `autoEmotion`، شدت احساسات، فرمت خروجی و …
- فهرست مدل‌ها، صداها، زبان‌ها، لحن‌ها و احساسات: `GET /api/providers`
- کشف مدل‌های واقعی کلید: `GET /api/models?refresh=1`
- بدون کلید API: `PATCH /api/settings {"mock": true}`

مرجع کامل: `/root/projects/awa-tts/docs/AGENT_GUIDE.md`
