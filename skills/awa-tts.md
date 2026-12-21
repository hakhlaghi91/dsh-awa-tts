---
name: awa-tts
description: تبدیل زیرنویس SRT به گفتار با سرویس محلی Awa TTS (Gemini TTS، چرخش کلیدها، لحن و احساسات، خروجی WAV/MP3)، ساخت زیرنویس خودکار از صدا (STT) و استایل ASS (هایلایت کلمه‌به‌کلمه، پس‌زمینه، فاصلهٔ سطر)، ویرایش ویدیو با درفت CapCut و رندر در مرورگر، و مدیریت سرور آن. Use when asked to turn subtitles into audio, dub or edit a video, generate or style captions (word highlight, background, line height), build a CapCut draft, preview a voice, tag emotions, or manage the Awa TTS server.
whenToUse: هر وقت کاربر خواست زیرنویس یا متن را به صدا تبدیل کند، ویدیویی را دوبله کند، از روی صدا زیرنویس بسازد یا استایل زیرنویس (هایلایت کلمه، فونت، پس‌زمینه، پدینگ، ارتفاع سطر) را عوض کند، صدا/مدل TTS را ببیند یا تست کند، یا سرور awa-tts را اجرا/تنظیم کند.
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

## ویرایش ویدیو (تب «ویرایش ویدیو»)

```bash
BASE=http://127.0.0.1:8899
ID=$(curl -s -X POST $BASE/api/video/projects -H 'content-type: application/json' \
  -d '{"name":"demo"}' | jq -r '.project.id')

# ورودی ویدیو: آپلود خام یا یوتیوب (با انتخاب کیفیت)
curl -s -X POST "$BASE/api/video/projects/$ID/media/video?filename=clip.mp4" \
  --data-binary @clip.mp4 -H 'content-type: video/mp4' > /dev/null
curl -s -X POST $BASE/api/video/youtube/formats -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/VIDEO_ID"}' | jq '.formats[:3]'

# زیرنویس: ذخیره یا ترجمه
curl -s -X POST $BASE/api/video/projects/$ID/subtitles -H 'content-type: application/json' \
  -d "{\"srt\": $(jq -Rs . fa.srt)}" > /dev/null

# ساخت درفت CapCut؛ originalVolume درصد صدای اصلی (۰ = قطع)
curl -s -X POST $BASE/api/video/projects/$ID/draft -H 'content-type: application/json' \
  -d '{"originalVolume":0.3}' | jq '.draft.path'
curl -s $BASE/api/video/projects/$ID/draft | jq '.segments.segments'
curl -s -X POST $BASE/api/video/projects/$ID/draft/command -H 'content-type: application/json' \
  -d '{"args":["speed","<segment-id>","1.25"]}' | jq
curl -s $BASE/api/video/enums/transitions | jq '.count'

# رندر: H.264 خام از WebCodecs را با صدای پروژه در MP4 ادغام کن
curl -s -X POST "$BASE/api/video/projects/$ID/render?fps=30" \
  --data-binary @encoded.h264 | jq '.render'
```

- رندر در مرورگر با WebCodecs انجام می‌شود و سرور فقط mux می‌کند (`-c:v copy`)، پس کدگذاری ویدیو روی سرور اتفاق نمی‌افتد.
- برای همهٔ امکانات ویرایشگر (متن، افکت، فید، کی‌فریم، استایل، خروجی‌ها، واگرد/دوباره) از «اکشن‌های مشترک» استفاده کن: `GET /api/video/actions` فهرست و پارامترها را می‌دهد و `POST /api/video/projects/{id}/action` با `{"action":"...", ...}` اجرا می‌کند. خروجی‌ها زیر `exports/` و از مسیر `GET /api/video/projects/{id}/files/{path}` دانلود می‌شوند.
- کوکی یوتیوب (برای خطای «Sign in to confirm…») در `data/video/cookies.txt` نگهداری می‌شود: `POST /api/video/youtube/cookies`.
- `draft` تکراری کار نمی‌کند: اگر ورودی‌ها تغییر نکرده باشند همان درفت با `reused: true` برمی‌گردد.

- تنظیمات را می‌توان در هر زمان با `PATCH /api/settings` عوض کرد: مدل، صدا، زبان، لحن (`tonePreset`)، `autoEmotion`، شدت احساسات، فرمت خروجی و …
- فهرست مدل‌ها، صداها، زبان‌ها، لحن‌ها و احساسات: `GET /api/providers`
- کشف مدل‌های واقعی کلید: `GET /api/models?refresh=1`
- بدون کلید API: `PATCH /api/settings {"mock": true}`

## زیرنویس خودکار و استایل ASS

```bash
BASE=http://127.0.0.1:8899
ID=...

# استایل زیرنویس پروژه (هایلایت کلمه‌به‌کلمه)
curl -s -X POST $BASE/api/subtitles/ass -H 'content-type: application/json' \
  -d "{\"projectId\":\"$ID\",\"style\":\"highlight\",\"fontSize\":80,\"padding\":40,\"lineHeight\":1.6,\"background\":\"#000000\",\"backgroundOpacity\":0.6}" | jq -r '.ass'

# رونویسی صدا به زیرنویس + ساخت ASS (بدون ذخیره)
curl -s -X POST $BASE/api/subtitles/transcribe -H 'content-type: application/json' \
  -d "{\"projectId\":\"$ID\",\"engine\":\"vosk-fa\",\"style\":\"highlight\",\"maxSeconds\":6,\"maxChars\":84,\"save\":false}" \
  | jq '{cues, seconds, engine, srt, ass}'

# برش دوبارهٔ خطوط بلند
curl -s -X POST $BASE/api/subtitles/resegment -H 'content-type: application/json' \
  -d "{\"projectId\":\"$ID\",\"maxSeconds\":6,\"maxChars\":84}" | jq '{cues, srt}'
```

- گزینه‌ها: `style` (`classic`, `highlight`, `words`, `karaoke`, `bounce`, `zoom`, `rainbow`, `typewriter`, `pop`, `fade`, `slide`, `shake`, `box`, `flash`, `subtle`)، `fontSize` (پیکسل؛ خالی = خودکار)، `padding` (حاشیهٔ کناری؛ عرض قابل استفاده برای شکستن خط)، `lineHeight` (ضریب فاصلهٔ سطرها، پیش‌فرض ۱.۳۵)، `background` (`#RRGGBB`)، `backgroundOpacity` (۰ تا ۱)، `maxSeconds`/`maxChars` (۰ = غیرفعال).
- `lineHeight` روی همهٔ استایل‌ها در حالت پیش‌فرض `logical` اعمال می‌شود: استایل‌های کلمه‌به‌کلمه هر کلمه را در یک رویداد جدا و جای‌گذاری‌شده می‌کشند، پس ترتیب راست‌به‌چپ هم حفظ می‌شود. فقط در `bidi: "visual"` (برای پخش‌کننده‌های بدون bidi) استایل‌های کلمه‌ای به یک دیالوگ ساده برمی‌گردند و ارتفاع سطر اعمال نمی‌شود.
- `slide` و `box` از پایین صفحه بالا می‌آیند (نزدیک حاشیهٔ پایین)، مثل بقیهٔ زیرنویس‌ها.
- هایلایت کلمه در STT از زمان واقعی کلمات موتور استفاده می‌کند؛ اگر موتور زمان کلمه نداده باشد (SRT دستی/ترجمه) تخمینی بر اساس طول کلمه است.
- در `/api/subtitles/ass` اگر `maxSeconds`/`maxChars` را نفرستی، محدودیت خود استایل اعمال می‌شود؛ برای حفظ دقیق خطوط فعلی `0` بفرست.
- ابزارهای MCP: `subtitles_ass`، `subtitles_transcribe`، `subtitles_resegment`، `subtitles_stt_engines`.

مرجع کامل: `/root/projects/awa-tts/docs/AGENT_GUIDE.md`
