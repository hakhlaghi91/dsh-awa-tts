# Awa MCP server

سرور MCP برای آوا: API محلی `http://127.0.0.1:8899` را به ابزارهای ایجنت تبدیل می‌کند
(گفتار، زیرنویس، ترجمه و ویرایشگر ویدیو). هیچ منطقی دوباره پیاده نشده - هر ابزار یک
فراخوانی HTTP است.

## اجرا

```sh
node mcp/server.js
```

متغیر محیطی `AWA_URL` آدرس سرور را تعیین می‌کند (پیش‌فرض `http://127.0.0.1:8899`).

## ثبت در DSH

در تنظیمات MCP پروفایل:

```json
{
  "mcpServers": {
    "awa": {
      "command": "node",
      "args": ["/root/projects/awa-tts/mcp/server.js"],
      "env": { "AWA_URL": "http://127.0.0.1:8899" }
    }
  }
}
```

## ابزارها

| دامنه | ابزارها |
|---|---|
| گفتار | `speech_create` · `speech_status` · `speech_list` · `speech_cancel` · `speech_download` · `voice_preview` · `models_list` · `providers_list` |
| زیرنویس | `subtitles_extract` · `subtitles_translate` · `srt_parse` · `srt_chunk` · `subtitles_stt_engines` · `subtitles_transcribe` · `subtitles_ass` · `subtitles_resegment` |
| ویدیو | `video_projects_list` · `video_project_create` · `video_project_get` · `video_project_delete` · `video_upload_media` · `video_save_subtitles` · `video_draft_build` · `video_draft_read` · `video_draft_command` · `video_actions_list` · `video_action` · `video_render_hardware` · `video_task_status` · `video_hw_encoder` |
| سیستم | `system_health` · `settings_get` · `settings_update` · `keys_status` · `openapi_spec` |

عملیات طولانی (گفتار، رندر) همیشه یک `jobId` یا `taskId` برمی‌گردانند و با ابزار
وضعیت پیگیری می‌شوند؛ هیچ ابزاری دقیقه‌ها بلاک نمی‌شود.

`subtitles_transcribe` و `subtitles_ass` همان گزینه‌های استایل رابط گرافیکی را می‌گیرند:
`style`، `fontSize`، `fontScale`، `padding` (حاشیهٔ کناری/عرض شکستن خط)، `lineHeight` (فاصلهٔ سطرها؛ در حالت پیش‌فرض روی همهٔ استایل‌ها)، `background` (`#RRGGBB`)، `backgroundOpacity` (۰ تا ۱)، `maxSeconds` و `maxChars` (۰ = غیرفعال). در `subtitles_ass` اگر محدودیت طول خط نفرستید، محدودیت خود استایل اعمال می‌شود. هایلایت کلمه در `highlight` از زمان واقعی کلمات STT استفاده می‌کند.

## منابع (resources)

- `awa://openapi` - مشخصات OpenAPI سرور
- `awa://agent-guide` - راهنمای ایجنت (`docs/AGENT_GUIDE.md`)

## آزمایش

```sh
node --test test/mcp.test.js
```
