import { AwaError } from './errors.js'
import { TextGenerator } from './textModel.js'
import { LANGUAGES } from './catalog.js'

/** Ready-made reading styles, mirroring the reference voice tool. */
export const TONE_PRESETS = Object.freeze([
  { id: 'none', label: 'بدون لحن خاص', hint: 'فقط متن خوانده می‌شود', tags: '' },
  {
    id: 'news',
    label: 'گوینده خبر',
    hint: 'رسمی، واضح و مطمئن',
    tags: 'news anchor',
  },
  {
    id: 'storyteller',
    label: 'راوی داستان',
    hint: 'آرام با مکث‌های طبیعی',
    tags: 'storyteller tone',
  },
  {
    id: 'teacher',
    label: 'مدرس آموزشی',
    hint: 'شمرده و صبور',
    tags: 'instructional',
  },
  {
    id: 'friendly',
    label: 'صمیمی و دوستانه',
    hint: 'گرم و روزمره',
    tags: 'conversational',
  },
  {
    id: 'advertisement',
    label: 'پرانرژی تبلیغاتی',
    hint: 'مثل تریلر یا آگهی',
    tags: 'excited, energetic',
  },
  {
    id: 'meditation',
    label: 'مدیتیشن و آرامش',
    hint: 'کند و نجواگونه',
    tags: 'calm, whispers',
  },
])

export const TONE_PRESET_IDS = TONE_PRESETS.map((preset) => preset.id)

/** Emotions the AI tagger may choose, with Persian display labels. */
export const EMOTIONS = Object.freeze(
  [
    ['neutral', 'خنثی'],
    ['excited', 'هیجان‌زده'],
    ['cheerful', 'شاد'],
    ['happy', 'خوشحال'],
    ['sad', 'غمگین'],
    ['somber', 'دلتنگ و کدر'],
    ['angry', 'عصبانی'],
    ['calm', 'آرام'],
    ['scared', 'ترسیده'],
    ['anxious', 'مضطرب'],
    ['amazed', 'شگفت‌زده'],
    ['curious', 'کنجکاو'],
    ['serious', 'جدی'],
    ['sarcastic', 'کنایه‌آمیز'],
    ['tired', 'خسته'],
    ['crying', 'گریان'],
    ['trembling', 'لرزان'],
    ['whispers', 'نجوا'],
    ['shouting', 'فریاد'],
    ['chuckle', 'خندهٔ کوتاه'],
    ['laughs', 'خنده'],
    ['sigh', 'آه'],
    ['gasp', 'نفس‌بریده'],
    ['slowly', 'آهسته'],
    ['fast-paced', 'سریع'],
    ['dramatic', 'دراماتیک'],
  ].map(([id, label]) => ({ id, label })),
)

export const EMOTION_IDS = new Set(EMOTIONS.map((emotion) => emotion.id))

/**
 * Compose the delivery instruction for one chunk: custom tone (or preset),
 * the manual style prompt and the AI-selected emotion.
 */
export function buildStylePrompt(settings, emotion) {
  const preset = TONE_PRESETS.find((item) => item.id === settings.tonePreset)
  const tags = []
  const custom = settings.tonePrompt?.trim()
  if (custom) tags.push(custom)
  else if (preset?.tags) tags.push(preset.tags)
  if (settings.stylePrompt?.trim()) tags.push(settings.stylePrompt.trim())
  const language = LANGUAGES.find((item) => item.id === settings.language)
  if (language?.speak) tags.push(language.speak)
  if (emotion && emotion !== 'neutral') tags.push(emotion)
  // Bracket-ready directive text; the TTS provider wraps it in [...].
  return tags.join(', ')
}

/**
 * Validate a caller-provided {cueIndex: emotion} map against parsed cues.
 * Manual choices win over AI tags.
 */
export function normalizeEmotionOverrides(value, cues) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new AwaError('VALIDATION_ERROR', 'emotionOverrides must be an object.', {
      field: 'emotionOverrides',
      example: { 3: 'excited' },
    })
  }
  const indexes = new Set(cues.map((cue) => cue.index))
  const overrides = {}
  for (const [rawIndex, emotion] of Object.entries(value)) {
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || !indexes.has(index)) {
      throw new AwaError(
        'VALIDATION_ERROR',
        `emotionOverrides refers to cue "${rawIndex}", which does not exist.`,
        { index: rawIndex, cueCount: cues.length },
      )
    }
    if (!EMOTION_IDS.has(emotion)) {
      throw new AwaError(
        'VALIDATION_ERROR',
        `Unknown emotion "${emotion}".`,
        { index, allowed: [...EMOTION_IDS] },
      )
    }
    overrides[index] = emotion
  }
  return overrides
}

/** Count emotions for compact job logs. */
export function countEmotions(emotions) {
  const counts = {}
  for (const row of emotions) counts[row.emotion] = (counts[row.emotion] ?? 0) + 1
  return counts
}

/** Deterministic offline emotion guess used in mock mode and tests. */
export function heuristicEmotion(text) {
  const value = String(text ?? '')
  if (/[!！]/.test(value)) return 'excited'
  if (/[?？؟]/.test(value)) return 'curious'
  if (/😂|🤣|خنده|می‌خند|قهقهه/.test(value)) return 'laughs'
  if (/غم|غمگین|دلم|تنها|مرحوم|خدا رحمت|اشک/.test(value)) return 'sad'
  if (/عصبانی|خشم|داد بزن|فریاد/.test(value)) return 'angry'
  if (/ترس|هشدار|خطر|وحشت/.test(value)) return 'scared'
  if (/آرام|مدیتیشن|نفس عمیق|آروم/.test(value)) return 'calm'
  if (/عزیز|دوستت|صمیمی|خوش/.test(value)) return 'cheerful'
  if (/\.\.\.|…/.test(value)) return 'slowly'
  const letters = value.replace(/[^A-Za-z]/g, '')
  if (letters.length > 12 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6) {
    return 'shouting'
  }
  if ([...value].length > 140) return 'slowly'
  return 'neutral'
}

/**
 * Parse the tagger's JSON into one row per expected cue index.
 * Unknown emotions degrade to neutral instead of failing the whole batch.
 */
export function parseTaggerOutput(raw, expectedIndexes) {
  const text = String(raw ?? '')
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) {
    throw new AwaError('EMOTION_TAGGER_ERROR', 'The tagger did not return JSON.', {
      preview: text.slice(0, 200),
    })
  }
  let parsed
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new AwaError('EMOTION_TAGGER_ERROR', 'The tagger JSON is malformed.', {
      preview: text.slice(0, 200),
    })
  }
  const rows = Array.isArray(parsed) ? parsed : parsed.cues
  if (!Array.isArray(rows)) {
    throw new AwaError(
      'EMOTION_TAGGER_ERROR',
      'The tagger JSON has no "cues" array.',
      { keys: Object.keys(parsed).slice(0, 10) },
    )
  }
  const byIndex = new Map()
  for (const row of rows) {
    const index = Number(row?.index ?? row?.id ?? row?.cue)
    if (!expectedIndexes.has(index) || byIndex.has(index)) continue
    const emotion = EMOTION_IDS.has(row?.emotion) ? row.emotion : 'neutral'
    byIndex.set(index, {
      emotion,
      note: typeof row?.note === 'string' ? row.note.slice(0, 200) : null,
    })
  }
  return [...expectedIndexes]
    .sort((a, b) => a - b)
    .map((index) => ({
      index,
      ...(byIndex.get(index) ?? { emotion: 'neutral', note: null }),
    }))
}

const DENSITY_RULES = {
  1: 'Sparse: mostly neutral; change emotion only at strong mood shifts.',
  2: 'Light: change emotion only between clearly different moods.',
  3: 'Balanced: one emotion per cue; change at natural mood shifts.',
  4: 'Expressive: react to subtler shifts and vary emotion more often.',
  5: 'Very expressive: maximum variation; even small shifts get their own emotion.',
}

function buildTaggerPrompt(cues, allowedEmotions, intensity = 3) {
  const lines = cues.map(
    (cue) =>
      `${cue.index}. ${cue.text.replace(/\s+/g, ' ').slice(0, 400)}`,
  )
  return [
    'You are a voice-over director choosing the delivery for subtitle cues of one video.',
    'For EACH cue choose exactly ONE emotion from this list:',
    allowedEmotions.join(', '),
    '',
    'Rules:',
    '- Use neutral for plain information.',
    '- Follow the meaning and punctuation of the cue, in any language.',
    '- Keep the same emotion across consecutive cues with the same mood; change only when the mood changes.',
    '- "note" is optional: a very short hint (max 8 words) for an unusual delivery.',
    '- Return every cue index exactly once, in order.',
    `- DENSITY LEVEL ${intensity}/5 — ${DENSITY_RULES[intensity] ?? DENSITY_RULES[3]}`,
    '',
    'Return strict JSON only, with no markdown or explanation:',
    '{"cues":[{"index":1,"emotion":"curious","note":null}]}',
    '',
    'CUES:',
    ...lines,
  ].join('\n')
}

/**
 * Tag cues with emotions. In mock mode a deterministic heuristic is used;
 * otherwise a Gemini text model reads the cues in batches.
 *
 * @returns {Promise<{emotions: Array<{index:number,emotion:string,note:string|null}>, model:string|null, batchCount:number, usage:object|null}>}
 */
export async function tagCuesWithAi({
  cues,
  settings,
  keyPool,
  fetchImpl,
  signal,
  onProgress,
}) {
  if (cues.length === 0) {
    return { emotions: [], model: null, batchCount: 0, usage: null }
  }
  if (settings.mock) {
    const emotions = cues.map((cue) => ({
      index: cue.index,
      emotion: heuristicEmotion(cue.text),
      note: null,
    }))
    onProgress?.({ batch: 1, batchCount: 1, model: 'heuristic' })
    return { emotions, model: 'heuristic', batchCount: 1, usage: null }
  }
  const allowedEmotions = [...EMOTION_IDS]
  const batchSize = Math.max(1, settings.emotionBatchSize ?? 120)
  const generator = new TextGenerator({ keyPool, fetchImpl })
  const emotions = []
  let model = null
  let usage = null
  let batchCount = 0
  for (let offset = 0; offset < cues.length; offset += batchSize) {
    const batch = cues.slice(offset, offset + batchSize)
    batchCount += 1
    onProgress?.({ batch: batchCount, batchCount: Math.ceil(cues.length / batchSize), model })
    const result = await generator.generate({
      prompt: buildTaggerPrompt(batch, allowedEmotions, settings.emotionIntensity),
      settings,
      signal,
    })
    model = result.model
    usage = result.usage
    emotions.push(
      ...parseTaggerOutput(
        result.text,
        new Set(batch.map((cue) => cue.index)),
      ),
    )
  }
  return { emotions, model, batchCount, usage }
}
