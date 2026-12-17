/**
 * Static catalogs for the UI and for agents that want valid choices.
 *
 * The server does not reject other model or voice names: Gemini adds new ones
 * and cloned voices use ids such as `voice_...`. These are the known choices.
 */
export const TTS_MODELS = Object.freeze([
  {
    id: 'gemini-3.8-flash-tts',
    label: 'Gemini 3.8 Flash TTS',
    hint: 'جدیدترین نسل؛ کیفیت بازیگری و وفاداری صدا بالاتر، سهمیهٔ روزانه محدود',
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    label: 'Gemini 3.8 Flash-Lite TTS',
    hint: 'سریع و کم‌هزینه؛ مناسب تولید حجیم',
  },
  {
    id: 'gemini-3.1-flash-tts-preview',
    label: 'Gemini 3.1 Flash TTS',
    hint: 'نسل قبلی؛ پیش‌نمایش',
  },
  {
    id: 'gemini-2.5-flash-preview-tts',
    label: 'Gemini 2.5 Flash TTS',
    hint: 'قدیمی‌تر؛ خروجی PCM خام',
  },
])

/** The 30 prebuilt Gemini TTS voices with gender and mood hints. */
export const VOICES = Object.freeze(
  [
    ['Zephyr', 'f', 'روشن و شاداب'],
    ['Kore', 'f', 'قاطع و مطمئن'],
    ['Leda', 'f', 'جوان و سرحال'],
    ['Aoede', 'f', 'سبک و روان'],
    ['Callirrhoe', 'f', 'بی‌تکلف و راحت'],
    ['Autonoe', 'f', 'روشن و پرانرژی'],
    ['Despina', 'f', 'نرم و لطیف'],
    ['Erinome', 'f', 'شفاف و واضح'],
    ['Laomedeia', 'f', 'پرشور و شاد'],
    ['Achernar', 'f', 'ملایم و آرام'],
    ['Vindemiatrix', 'f', 'مهربان و آرام'],
    ['Gacrux', 'f', 'پخته و رسا'],
    ['Pulcherrima', 'f', 'جسور و صریح'],
    ['Sulafat', 'f', 'گرم و صمیمی'],
    ['Puck', 'm', 'پرانرژی و شاد'],
    ['Charon', 'm', 'روایی و اطلاع‌رسان'],
    ['Fenrir', 'm', 'هیجانی و پرشور'],
    ['Orus', 'm', 'قاطع و رسا'],
    ['Enceladus', 'm', 'نفسی و زمزمه‌وار'],
    ['Iapetus', 'm', 'شفاف و واضح'],
    ['Umbriel', 'm', 'آرام و بی‌تکلف'],
    ['Algieba', 'm', 'نرم و روان'],
    ['Algenib', 'm', 'بم و خشن'],
    ['Rasalgethi', 'm', 'توضیحی و روایی'],
    ['Alnilam', 'm', 'قاطع و جدی'],
    ['Schedar', 'm', 'متعادل و یکدست'],
    ['Achird', 'm', 'دوستانه و صمیمی'],
    ['Zubenelgenubi', 'm', 'خودمانی و روزمره'],
    ['Sadachbia', 'm', 'سرزنده و بانشاط'],
    ['Sadaltager', 'm', 'متخصص و دانا'],
  ].map(([id, gender, mood]) => ({ id, gender, mood })),
)

export const MODEL_IDS = TTS_MODELS.map((model) => model.id)
export const VOICE_IDS = VOICES.map((voice) => voice.id)

/** Languages offered to the TTS model as an explicit instruction. */
export const LANGUAGES = Object.freeze([
  { id: 'auto', label: 'تشخیص خودکار', speak: null },
  { id: 'fa', label: 'فارسی', speak: 'Persian (Farsi)' },
  { id: 'en', label: 'انگلیسی', speak: 'English' },
  { id: 'ar', label: 'عربی', speak: 'Arabic' },
  { id: 'tr', label: 'ترکی استانبولی', speak: 'Turkish' },
  { id: 'de', label: 'آلمانی', speak: 'German' },
  { id: 'fr', label: 'فرانسوی', speak: 'French' },
  { id: 'es', label: 'اسپانیایی', speak: 'Spanish' },
  { id: 'ru', label: 'روسی', speak: 'Russian' },
  { id: 'it', label: 'ایتالیایی', speak: 'Italian' },
  { id: 'hi', label: 'هندی', speak: 'Hindi' },
  { id: 'ur', label: 'اردو', speak: 'Urdu' },
  { id: 'az', label: 'ترکی آذربایجانی', speak: 'Azerbaijani' },
  { id: 'zh', label: 'چینی (ماندارین)', speak: 'Mandarin Chinese' },
  { id: 'ja', label: 'ژاپنی', speak: 'Japanese' },
  { id: 'ko', label: 'کره‌ای', speak: 'Korean' },
  { id: 'ps', label: 'پشتو', speak: 'Pashto' },
])

export const LANGUAGE_IDS = LANGUAGES.map((language) => language.id)
