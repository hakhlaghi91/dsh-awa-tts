---
name: youtube-dub-fa
description: "دوبله یا زیرنویس فارسی ویدیوهای یوتیوب با Awa؛ با مودال پرسش سریع چندگزینه‌ای (نوع خروجی، کیفیت، صدا، انیمیشن زیرنویس، روش رندر، توضیحات اضافی) و اجرای کامل استخراج زیرنویس، ترجمه، TTS، استایل ASS و رندر. Use when the user sends a YouTube link and asks for Persian subtitles, dubbing, or «دوبله کن با زیرنویس»."
whenToUse: "وقتی کاربر لینک یوتیوب یا ویدیوی آنلاین می‌فرستد و می‌خواهد فارسی زیرنویس شود، دوبله شود، یا دوبله با زیرنویس تحویل بگیرد."
---

# دوبله و زیرنویس فارسی یوتیوب با Awa

این اسکیل برای وقتی است که کاربر یک لینک یوتیوب (یا ویدیوی آنلاین) می‌فرستد و می‌گوید «این رو زیرنویس فارسی کن»، «دوبله کن با زیرنویس»، «دوبله فارسی» یا مشابه آن.

## ۰. قانون اول: اول مودال، بعد هیچ

به‌محض دریافت لینک و درخواست دوبله/زیرنویس:

1. **هیچ توضیحی نده و هیچ سؤالی در متن نپرس.**
2. همان لحظه `ask_user_question` را با **یک** فراخوانی و ۶ سؤال زیر صدا بزن. این همان مودال بومی DSH است.
3. سؤال‌ها را کوتاه و چندگزینه‌ای نگه دار؛ گزینهٔ پیشنهادی اول باشد.
4. بعد از پاسخ‌ها فقط یک خط خلاصهٔ انتخاب‌ها بنویس و بلافاصله شروع کن.
5. اگر کاربر گفت «خودت تصمیم بگیر» یا سؤال‌ها را رد کرد، پیش‌فرض‌های بخش ۱ را اعمال کن.

### فراخوانی دقیق مودال

```json
{
  "questions": [
    {
      "id": "mode",
      "header": "نوع خروجی",
      "question": "چه خروجی‌ای می‌خوای؟",
      "options": [
        { "label": "دوبله + زیرنویس (پیشنهادی)", "description": "صدای فارسی جای صدای اصلی + زیرنویس چسبیده به تصویر" },
        { "label": "فقط زیرنویس فارسی", "description": "صدای اصلی می‌مونه؛ فقط زیرنویس فارسی روی ویدیو" },
        { "label": "دوبله بدون زیرنویس", "description": "فقط صدای فارسی؛ بدون متن روی تصویر" }
      ]
    },
    {
      "id": "quality",
      "header": "کیفیت خروجی",
      "question": "کیفیت ویدیوی خروجی چقدر باشه؟",
      "options": [
        { "label": "1080p (پیشنهادی)", "description": "Full HD؛ تعادل کیفیت و سرعت" },
        { "label": "720p", "description": "سبک‌تر و سریع‌تر" },
        { "label": "480p", "description": "کوچک‌ترین حجم" },
        { "label": "همان کیفیت اصلی", "description": "بدون کوچک‌کردن؛ برای 4K ممکنه سنگین باشه" }
      ]
    },
    {
      "id": "voice",
      "header": "صدای دوبله",
      "question": "صدای دوبله چی باشه؟ (اگر فقط زیرنویس می‌خوای، این را رد کن)",
      "options": [
        { "label": "زن — Kore (پیشنهادی)", "description": "قاطع و مطمئن؛ مناسب خبری و آموزشی" },
        { "label": "زن — Sulafat", "description": "گرم و صمیمی؛ مناسب داستان و ولاگ" },
        { "label": "مرد — Charon", "description": "روایی و اطلاع‌رسان؛ مناسب مستند" },
        { "label": "مرد — Puck", "description": "پرانرژی و شاد؛ مناسب کلیپ" },
        { "label": "خودت انتخاب کن", "description": "بر اساس لحن ویدیو بهترین صدا انتخاب می‌شه" }
      ]
    },
    {
      "id": "style",
      "header": "انیمیشن زیرنویس",
      "question": "زیرنویس چه استایلی داشته باشه؟",
      "options": [
        { "label": "هایلایت کلمه‌به‌کلمه (پیشنهادی)", "description": "جملهٔ کامل + هایلایت کلمهٔ در حال گفتار؛ هماهنگ با دوبله" },
        { "label": "کاراوکه", "description": "کلمات با پیشرفت صدا رنگ می‌گیرن" },
        { "label": "کلمه‌به‌کلمه", "description": "هر لحظه فقط کلمهٔ در حال گفتار دیده می‌شه" },
        { "label": "کلاسیک / بدون انیمیشن", "description": "متن ساده با کادر مشکی، بدون افکت" },
        { "label": "تایپرایتر", "description": "متن حرف‌به‌حرف تایپ می‌شه" },
        { "label": "پاپ", "description": "کلمات با جهش کوتاه ظاهر می‌شن" }
      ]
    },
    {
      "id": "render",
      "header": "روش رندر",
      "question": "رندر با کدوم روش انجام بشه؟",
      "options": [
        { "label": "سخت‌افزاری — سریع (پیشنهادی)", "description": "اپ Awa HW Encoder روی اندروید؛ برای کلیپ ۸ ثانیه‌ای حدود ۵ ثانیه" },
        { "label": "داخلی WebView", "description": "بدون اپ؛ در مرورگر داخلی؛ کندتر و نیازمند باز بودن صفحه" },
        { "label": "خودکار", "description": "اگر انکودر در دسترس بود سخت‌افزاری، وگرنه WebView" }
      ]
    },
    {
      "id": "notes",
      "header": "توضیحات اضافی",
      "question": "توضیحات اضافی داری؟ (لحن، تلفظ خاص اسمها، بخش‌هایی که باید حذف شود، یا هر نکتهٔ دیگر — بنویس)",
      "options": [
        { "label": "ندارم", "description": "همین تنظیمات کافیه" },
        { "label": "لحن رسمی‌تر", "description": "ترجمه و دوبله رسمی‌تر باشد" },
        { "label": "لحن محاوره‌ای‌تر", "description": "ترجمه و دوبله صمیمی‌تر باشد" }
      ]
    }
  ]
}
```

> اگر ابزار `ask_user_question` در دسترس نبود، همین سؤال‌ها را با `question` یا در یک پیام کوتاه بپرس؛ ولی اولویت با مودال است.

## ۱. پیش‌فرض‌ها

| سؤال | پیش‌فرض |
|---|---|
| نوع خروجی | دوبله + زیرنویس |
| کیفیت | 1080p |
| صدا | Kore (زن، قاطع)؛ «خودت انتخاب کن»: خبری/آموزشی → Kore، داستان/ولاگ → Sulafat، مستند/روایی → Charon، کلیپ/انگیزشی → Puck |
| استایل زیرنویس | highlight |
| روش رندر | سخت‌افزاری؛ اگر در دسترس نبود WebView |
| توضیحات اضافی | ندارم / خالی |

### اعمال «توضیحات اضافی»

- اگر کاربر «ندارم» را زد یا خالی گذاشت، هیچ تغییری نده.
- اگر لحن را عوض کرد (رسمی‌تر/محاوره‌ای‌تر)، `style` ترجمه را در `subtitles_translate` به `formal` یا `colloquial` تغییر بده و برای TTS از `tonePrompt`/`stylePrompt` استفاده کن.
- اگر تلفظ خاص اسم‌ها یا کلمات را نوشت، متن SRT فارسی را قبل از TTS ویرایش کن (مثلاً آوانویسی فارسی) تا همان‌طور خوانده شود.
- اگر گفت بخشی حذف شود، همان بازهٔ زمانی را از SRT و صدای دوبله حذف کن؛ اگر نیاز به برش تصویر بود، کوتاه تأیید بگیر.
- هر نکتهٔ دیگری را در ترجمه، متن TTS یا استایل زیرنویس اعمال کن؛ اگر مبهم بود فقط یک سؤال کوتاه بپرس.

## ۲. آماده‌سازی

- سرور Awa باید روی `http://127.0.0.1:8899` بالا باشد:
  `mcp__awa__system_health` را صدا بزن؛ اگر خطا داد، `awa_server` با `action: "start"` یا `"restart"`.
- `yt-dlp` و `ffmpeg` باید نصب باشند: `yt-dlp --version` و `ffmpeg -version`.
- توکن انکودر سخت‌افزاری در `/root/projects/awa-tts/data/hw-token` است (اگر نبود، از کاربر بپرس). آن را در چت چاپ نکن.
- مسیر پروژه: `/root/projects/awa-tts`؛ `BASE=http://127.0.0.1:8899`. همهٔ مسیرهای نسبی این سند از ریشهٔ `/root/projects/awa-tts` هستند؛ در هر فراخوانی bash یا `workdir` را همین بگذار یا مسیر مطلق بساز.

## ۳. فرمت، پروژه و دانلود ویدیو

```bash
BASE=http://127.0.0.1:8899
URL='https://youtu.be/VIDEO_ID'

# عنوان، مدت و فرمت‌ها
curl -s -X POST "$BASE/api/video/youtube/formats" \
  -H 'content-type: application/json' \
  -d "{\"url\":\"$URL\"}" \
  | jq '{title, duration, formats: [.formats[] | {id, height, fps, ext, hasAudio}]}'
```

انتخاب فرمت بر اساس کیفیت:

- `1080p`: بالاترین `height <= 1080`؛ اگر نبود، بالاترین موجود.
- `720p`: بالاترین `height <= 720`.
- `480p`: بالاترین `height <= 480`.
- `همان کیفیت اصلی`: بالاترین `height` (`.formats[0]` چون نزولی مرتب است).

```text
mcp__awa__video_project_create({ "name": "<عنوان ویدیو>" })
```

شناسهٔ پروژه را از `.project.id` بردار (`ID`).

```bash
# دانلود ویدیو + زیرنویس خودکار
curl -s -X POST "$BASE/api/video/projects/$ID/youtube" \
  -H 'content-type: application/json' \
  -d "{\"url\":\"$URL\",\"formatId\":\"$FMT\"}"
```

پاسخ یک `task` می‌دهد. با `mcp__awa__video_task_status({taskId})` هر ۳ ثانیه تا `status === "done"` صبر کن. اگر `failed` شد، چند خط آخر `task.log` را برای کاربر خلاصه کن.

سپس:

```text
mcp__awa__video_project_get({ "projectId": "ID" })
```

عرض/ارتفاع/مدت و `media.subtitles` را از همین‌جا بردار.

## ۴. زیرنویس فارسی

1. اگر پروژه از قبل زیرنویس دارد (`project.media.subtitles`)، آن را بگیر:
   `curl -s "$BASE/api/video/projects/$ID/media/subtitles" -o /tmp/opencode/source-$ID.srt`
2. اگر متن فارسی است (نسبت حروف فارسی/عربی بالا)، همان را نگه دار و ترجمه نکن.
3. اگر زیرنویس نیست:
   - `mcp__awa__subtitles_extract({url, method: "auto", language: "en"})`
   - اگر جواب نداد: `mcp__awa__subtitles_transcribe({projectId, engine: "faster-whisper", language: "en", style: "classic", save: false})`
   - برای ویدیوی فارسی‌زبان از `whisper-fa` یا `vosk-fa` استفاده کن.
4. ترجمه به فارسی:
   ```js
   mcp__awa__subtitles_translate({
     srt: sourceSrt,
     target: "fa",
     settings: { method: "gemini", style: "colloquial" }
   })
   ```
   خروجی `.srt` را بردار.
5. ذخیره در پروژه:
   ```js
   mcp__awa__video_save_subtitles({ projectId: ID, srt: persianSrt })
   ```

> برای دوبله، ترجمهٔ محاوره‌ای (`colloquial`) بهتر با TTS می‌نشیند. برای ویدیوی رسمی می‌توانی `style` را عوض کنی، ولی سؤال اضافه نپرس.

## ۵. صدا

### حالت دوبله (`dub` یا `dub_subs`)

```js
mcp__awa__speech_create({
  srt: persianSrt,
  name: "<عنوان>",
  settings: {
    voice: "Kore",              // از پاسخ کاربر
    language: "fa",
    model: "gemini-3.8-flash-tts",
    tonePreset: "none",
    autoEmotion: false,
    outputFormat: "wav"
  }
})
```

- با `mcp__awa__speech_status({jobId})` هر ۳ ثانیه تا `status === "succeeded"` صبر کن.
- اگر `failed` شد: `curl -s "$BASE/api/jobs/$JOB/errors"` را بخوان و علت (کلید/سهمیه/متن) را بگو.
- دانلود:
  `mcp__awa__speech_download({ jobId, path: "/tmp/opencode/dub-$ID.wav" })`
- آپلود به پروژه:
  `mcp__awa__video_upload_media({ projectId: ID, kind: "audio", path: "/tmp/opencode/dub-$ID.wav", filename: "dub.wav" })`

### حالت فقط زیرنویس (`subs`)

صدای اصلی باید در پروژه بماند، وگرنه خروجی بی‌صدا می‌شود:

```bash
VIDEO_FILE=$(python3 -c "import json;print(json.load(open('/root/projects/awa-tts/data/video/$ID/project.json'))['media']['video']['file'])")
ffmpeg -y -i "/root/projects/awa-tts/data/video/$ID/media/$VIDEO_FILE" -vn -c:a aac -b:a 192k "/tmp/opencode/orig-$ID.m4a"
```

```js
mcp__awa__video_upload_media({ projectId: ID, kind: "audio", path: "/tmp/opencode/orig-$ID.m4a", filename: "original.m4a" })
```

### حالت دوبله بدون زیرنویس (`dub`)

همان مسیر دوبله؛ فقط در رندر `burnSubtitles: false` بده.

### زیرنویس خودکار از صدای دوبله (اختیاری)

اگر کاربر خواست زیرنویس از روی **صدای دوبله** ساخته شود:

1. `POST /api/subtitles/transcribe` اول `media.video` را برمی‌دارد، نه `media.audio`. یک پروژهٔ موقت بساز، فایل دوبله را فقط به‌عنوان `audio` آپلود کن و همان‌جا transcribe کن.
2. برای هایلایت با زمان واقعی کلمات از `vosk-fa` استفاده کن (سریع و دارای word timing). خروجی `whisper-fa`/`faster-whisper` روی فایل‌های بلند را حتماً چک کن؛ ممکن است خالی یا ناقص باشد.
3. با `save: true` و `style: "highlight"`، فایل‌های `subtitles.srt` و `subtitles.ass` در پروژهٔ موقت ساخته می‌شوند. `subtitles.ass` را در پروژهٔ اصلی کپی کن؛ **دوباره با `/api/subtitles/ass` از SRT نساز**، چون زمان کلمات از دست می‌رود.
4. برای بزرگ‌تر کردن فونت، همان‌جا در ترنسکرایب `fontSize` را بده (مثلاً ۴۰ برای ویدیوی ۴۸۰×۸۵۴؛ پیش‌فرض خودکار حدود ۲۶ است).
5. اگر متن STT خطا داشت ولی متن دقیق دوبله را داری، می‌توانی کلمات متن دقیق را با word timing های STT همتراز کنی و همان را در `cue.words` بگذاری؛ تایم‌ها باید از صدای واقعی بیایند.

## ۶. استایل ASS

```js
mcp__awa__subtitles_ass({
  projectId: ID,
  srt: persianSrt,
  style: "highlight",       // از پاسخ کاربر
  width: VIDEO_WIDTH,
  height: VIDEO_HEIGHT,
  fontSize: 0,              // خودکار
  padding: 40,
  lineHeight: 1.35,
  background: "#000000",
  backgroundOpacity: 0.6,
  bidi: "logical"
})
```

این کار `media/subtitles.ass` را می‌سازد؛ رندر سخت‌افزاری همان را می‌سوزاند.

نقشهٔ گزینه‌ها به استایل:

| گزینه | style |
|---|---|
| هایلایت کلمه‌به‌کلمه | `highlight` |
| کاراوکه | `karaoke` |
| کلمه‌به‌کلمه | `words` |
| کلاسیک / بدون انیمیشن | `classic` |
| تایپرایتر | `typewriter` |
| پاپ | `pop` |

## ۷. رندر

### الف) سخت‌افزاری (پیشنهادی)

```js
mcp__awa__video_hw_encoder()   // آیا اپ announce کرده؟
```

- اگر `available` بود، توکن را از پاسخ بردار.
- وگرنه `TOKEN=$(cat /root/projects/awa-tts/data/hw-token)`.
- اگر هیچ‌کدام نبود، از کاربر توکن را بخواه یا به WebView برو.
- برای «همان کیفیت اصلی»، کوچک‌ترین `quality` مجاز (480/720/1080/1440/2160) که از ارتفاع منبع کمتر نباشد را بده؛ چون scale فقط کوچک می‌کند، بزرگ‌تر از منبع بی‌خطر است.

```js
mcp__awa__video_render_hardware({
  projectId: ID,
  token: TOKEN,
  quality: 1080,            // از پاسخ کاربر
  codec: "h264",
  fps: 30,
  input: "file",
  burnSubtitles: true       // برای حالت dub بدون زیرنویس: false
})
```

با `mcp__awa__video_task_status({taskId})` هر ۲ ثانیه تا `done` صبر کن. خروجی در `task.result` است: `file`، `bytes`، `duration`، `url`.

### ب) داخلی WebView

1. `browser_open` با آدرس:
   `http://127.0.0.1:8899/?tab=video&quality=1080&codec=h264&autorender=1`
2. با `browser_wait` شرط `load` را صبر کن؛ با `browser_observe` مطمئن شو پروژهٔ درست انتخاب شده است. اگر نه، از سلکتور پروژه در تب ویدیو انتخابش کن.
3. اگر رندر خودکار شروع نشد، دکمهٔ «رندر و ساخت MP4» را با `browser_locate` + `browser_click` بزن.
4. تا ظاهر شدن یک `render-*.mp4` جدید در `GET /api/video/projects/$ID` هر ۵ ثانیه چک کن (حداکثر ۵ دقیقه).

> اگر WebView مخفی/در پس‌زمینه باشد، مسیر «کدگذاری دقیق» فعال می‌شود و برای کلیپ ۸ ثانیه‌ای حدود ۹۰ ثانیه طول می‌کشد. این را به کاربر بگو و در صورت امکان WebView را در پیش‌زمینه بیاور.

### ج) آخرین راه‌حل: ffmpeg

اگر هر دو روش رندر در دسترس نبودند:

```bash
ffmpeg -y -i "$VIDEO_PATH" -i "$AUDIO_PATH" \
  -vf "ass=/root/projects/awa-tts/data/video/$ID/media/subtitles.ass" \
  -map 0:v:0 -map 1:a:0 \
  -c:v libx264 -preset veryfast -crf 20 \
  -c:a aac -b:a 192k -shortest \
  "/root/projects/awa-tts/data/video/$ID/render-ffmpeg.mp4"
```

## ۸. تحویل

- مسیر فایل رندر: `/root/projects/awa-tts/data/video/$ID/<render.file>`
- لینک: `$BASE/api/video/projects/$ID/renders/<render.file>`
- زیرنویس فارسی: `/root/projects/awa-tts/data/video/$ID/media/subtitles.srt`
- برای دسترسی راحت‌تر، یک کپی در `/root/projects/youtube-dubs/` بگذار:
  ```bash
  mkdir -p /root/projects/youtube-dubs
  cp "/root/projects/awa-tts/data/video/$ID/<render.file>" "/root/projects/youtube-dubs/<عنوان-امن>.mp4"
  cp "/root/projects/awa-tts/data/video/$ID/media/subtitles.srt" "/root/projects/youtube-dubs/<عنوان-امن>.srt"
  ```

در پایان فقط این‌ها را بگو: مدت ویدیو، کیفیت خروجی، صدا، استایل زیرنویس، زمان رندر، مسیر فایل و حجم. اگر خطایی بود، علت و راه‌حل کوتاه.

## ۹. خطاهای رایج

| خطا | کار |
|---|---|
| `YOUTUBE_AUTH_REQUIRED` یا «Sign in to confirm» | از کاربر فایل cookies را بخواه و در `POST /api/video/youtube/cookies` آپلود کن؛ خودت دور نزن. |
| زیرنویس خودکار نبود | `subtitles_extract` سپس `subtitles_transcribe`؛ اگر موتور STT نصب نبود، `subtitles_stt_engines` را چک کن و گزارش بده. |
| TTS شکست خورد | `/api/jobs/:id/errors` را بخوان؛ اگر سهمیه/کلید است، شفاف بگو. |
| اپ انکودر در دسترس نیست | از کاربر بخواه اپ را باز کند؛ یا WebView/ffmpeg. |
| ویدیو خیلی بلند است | قبل از شروع بگو زمان ترجمه/TTS طولانی می‌شود؛ بعد ادامه بده. |
| خروجی بی‌صدا شد | در حالت فقط زیرنویس، صدای اصلی را آپلود کن (بخش ۵). |

## ۱۰. قواعد پاسخ

- فقط فارسی جواب بده؛ اصطلاحات فنی را کوتاه و روشن نگه دار.
- سؤال‌های مودال را دوباره در متن تکرار نکن.
- تا وقتی `task.status` یا `job.status` تأیید نشده، «تمام شد» نگو.
- فایل نهایی را با مسیر و لینک بده؛ اگر کاربر خواست، نسخهٔ کوتاه‌تر یا استایل دیگر بساز.
