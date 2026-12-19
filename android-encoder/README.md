# Awa HW Encoder

اپ اندرویدی کوچک که انکود H.264/H.265 را با **MediaCodec سخت‌افزاری** انجام می‌دهد و
از طریق یک سوکت لوکال (127.0.0.1) به ویرایشگر آوا در Debian/PRoot سرویس می‌دهد.

- بدون داِم دائمی: سرور فقط تا وقتی Activity باز است اجرا می‌شود.
- بدون Root.
- فقط انکود ویدیو؛ تدوین، زیرنویس، افکت و صدا همه در Debian می‌مانند.

## ساخت

APK با GitHub Actions ساخته می‌شود (`.github/workflows/android.yml`) و به‌عنوان
artifact در صفحهٔ همان اجرا قابل دانلود است.

## نصب

```sh
adb install -r app-debug.apk
```

یا فایل APK را روی گوشی باز کن و نصب را بپذیر.

## پروتکل (نسخه ۱)

کلاینت (ویرایشگر در Debian) به `127.0.0.1:8930` وصل می‌شود. هر پیام از سمت کلاینت:

```
[4 byte big-endian length][payload]
```

- payloadی که با `{` شروع شود = پیام کنترلی JSON
- در غیر این صورت = یک فریم خام **YUV420 planar (Y، سپس U، سپس V)** با اندازه‌ای که
  در `start` اعلام شده (`width * height * 3 / 2`)

پیام‌های کنترلی:

```json
{"cmd":"hello","token":"<توکن نمایش‌داده‌شده در اپ>"}
{"cmd":"list"}
{"cmd":"start","codec":"h264|hevc","encoder":"optional-codec-name","width":854,"height":480,"fps":30,"bitrate":1500000,"keyframe":2}
{"cmd":"end"}
{"cmd":"abort"}
```

پاسخ‌های سرور NDJSON هستند (`hello`, `started`, `progress`, `file`, `done`, ...).
بعد از `end`، سرور یک پیام `{"event":"file","bytes":N}` و سپس خود بایت‌های MP4 و در
آخر `{"event":"done"}` می‌فرستد. فایل MP4 فقط ویدیو دارد؛ صدا در Debian با
FFmpeg اضافه می‌شود.
