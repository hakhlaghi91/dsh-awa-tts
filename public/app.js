/* Awa TTS web console: plain DOM, no framework, talks to the same JSON API. */
'use strict'

const state = {
  settings: null,
  defaults: null,
  keys: [],
  jobs: [],
  selectedJobId: null,
  selectedJob: null,
  health: null,
  catalog: null,
  activeTab: 'create',
  polling: false,
  detailSignature: null,
  dshProviders: null,
  extractedSrt: '',
  videoTitle: '',
  createdJobId: null,
}

const $ = (selector) => document.querySelector(selector)

const escapeHtml = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const formatDuration = (seconds) => {
  if (seconds === null || seconds === undefined) return '—'
  const total = Math.max(0, Math.round(Number(seconds)))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

const formatDate = (iso) => {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('fa-IR')
  } catch {
    return iso
  }
}

const shortId = (id) => (id ? id.slice(0, 12) : '—')

let toastTimer = null
function toast(message, kind = 'ok') {
  const node = $('#toast')
  node.textContent = message
  node.className = `toast ${kind}`
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => node.classList.add('hidden'), 5000)
}

function showError(error) {
  console.error(error)
  const code = error.code ? `${error.code}: ` : ''
  toast(`${code}${error.message}`, 'bad')
}

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    // non-JSON response
  }
  if (!response.ok || json?.ok === false) {
    const detail = json?.error ?? {
      code: `HTTP_${response.status}`,
      message: text.slice(0, 300) || response.statusText,
    }
    const error = new Error(detail.message)
    error.code = detail.code
    error.details = detail.details
    throw error
  }
  return json
}

/* ---------- tabs ---------- */

const tabLoaders = {
  subtitles: () => loadSubtitlesTab(),
  video: () => window.loadVideoTab?.(),
  jobs: () => loadJobs(),
  keys: () => loadKeys(),
  settings: () => loadSettings(),
}

function switchTab(name) {
  state.activeTab = name
  document.querySelectorAll('#tabs button').forEach((button) => {
    button.classList.toggle('active', button.dataset.tab === name)
  })
  document.querySelectorAll('.panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${name}`)
  })
  tabLoaders[name]?.().catch(showError)
}

document.querySelector('#tabs').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-tab]')
  if (button) switchTab(button.dataset.tab)
})

/* ---------- health ---------- */

async function refreshHealth() {
  const node = $('#health')
  try {
    const health = await api('GET', '/api/health')
    state.health = health
    const provider = health.provider === 'mock' ? 'Mock' : 'Gemini'
    node.textContent = `${provider} · صف ${health.jobs.queued} · کلید ${health.keys.available}/${health.keys.total}`
    node.className = 'pill ok'
  } catch (error) {
    node.textContent = 'سرور در دسترس نیست'
    node.className = 'pill bad'
  }
}

/* ---------- settings ---------- */

const SETTING_META = {
  model: { label: 'مدل TTS', hint: 'مثلاً gemini-3.8-flash-tts یا gemini-2.5-flash-preview-tts' },
  voice: { label: 'صدا (Voice)', hint: 'نام صدای پیش‌ساختهٔ Gemini مثل Kore، Puck، Charon' },
  stylePrompt: { label: 'پرامپت سبک/لحن', hint: 'دستور بازیگری که قبل از متن به مدل داده می‌شود', textarea: true },
  apiBase: { label: 'آدرس پایهٔ API', hint: 'برای پروکسی یا تست قابل تغییر است' },
  targetChunkSeconds: { label: 'هدف طول هر چانک (ثانیه)', hint: 'کوچک‌تر = هم‌ترازی دقیق‌تر، اما درخواست بیشتر', min: 10, max: 480 },
  maxChunkChars: { label: 'حداکثر کاراکتر هر چانک', hint: 'سقف سخت متن در هر درخواست', min: 200, max: 8000 },
  charsPerSecond: { label: 'سرعت خواندن (کاراکتر/ثانیه)', hint: 'برای تخمین مدت گفتار', min: 4, max: 40 },
  sampleRate: { label: 'نرخ نمونه‌برداری خروجی', hint: 'هرتز؛ ۲۴۰۰۰ پیش‌فرض', min: 8000, max: 48000 },
  maxTimeStretch: { label: 'حداکثر تغییر سرعت', hint: '۰.۲۵ یعنی تا ۲۵٪ بدون تغییر تن صدا', min: 0, max: 0.5, step: 0.05 },
  requestTimeoutSeconds: { label: 'مهلت هر درخواست (ثانیه)', hint: 'پس از آن درخواست لغو می‌شود', min: 10, max: 900 },
  retryPerKey: { label: 'تلاش مجدد به ازای هر کلید', hint: 'قبل از رفتن به کلید بعدی', min: 0, max: 5 },
  keyCooldownSeconds: { label: 'مهلت استراحت کلید (ثانیه)', hint: 'پس از خطای سهمیه', min: 0, max: 3600 },
  maxKeyFailures: { label: 'حد شکست کلید', hint: 'پس از این تعداد خطا کلید exhausted می‌شود', min: 1, max: 100 },
  concurrency: { label: 'هم‌زمانی کارها', hint: 'چند job همزمان پردازش شود', min: 1, max: 4 },
  mock: { label: 'حالت آزمایشی (mock)', hint: 'بدون تماس با Gemini، صدای مصنوعی تولید می‌شود' },
  keepJobAudio: { label: 'نگه‌داشتن فایل صوتی کارها' },
  logLimit: { label: 'حد لاگ هر کار', min: 100, max: 100000 },
}

async function loadSettings() {
  const [response] = await Promise.all([
    api('GET', '/api/settings'),
    ensureCatalog(),
  ])
  state.settings = response.settings
  state.defaults = response.defaults
  renderSettings()
  refreshQuickSelects()
}

/* ---------- model/voice catalog ---------- */

async function ensureCatalog() {
  if (state.catalog) return state.catalog
  const response = await api('GET', '/api/providers')
  state.catalog = {
    models: response.models ?? [],
    voices: response.voices ?? [],
    languages: response.languages ?? [],
    tones: response.tones ?? [],
    emotions: response.emotions ?? [],
    textModels: response.textModels ?? [],
  }
  return state.catalog
}

function fillModelSelect(select, value) {
  select.innerHTML = (state.catalog?.models ?? [])
    .map(
      (model) =>
        `<option value="${escapeHtml(model.id)}" title="${escapeHtml(model.hint)}">${escapeHtml(model.label)}</option>`,
    )
    .join('')
  if (value) select.value = value
}

function fillVoiceSelect(select, value) {
  const voices = state.catalog?.voices ?? []
  const options = (list) =>
    list
      .map(
        (voice) =>
          `<option value="${escapeHtml(voice.id)}">${escapeHtml(voice.id)} · ${escapeHtml(voice.mood)}</option>`,
      )
      .join('')
  select.innerHTML = `
    <optgroup label="صدای زن">${options(voices.filter((voice) => voice.gender === 'f'))}</optgroup>
    <optgroup label="صدای مرد">${options(voices.filter((voice) => voice.gender === 'm'))}</optgroup>
  `
  if (value) select.value = value
}

function fillToneSelect(select, value) {
  select.innerHTML = (state.catalog?.tones ?? [])
    .map(
      (tone) =>
        `<option value="${escapeHtml(tone.id)}" title="${escapeHtml(tone.hint)}">${escapeHtml(tone.label)}</option>`,
    )
    .join('')
  if (value) select.value = value
}

function fillLanguageSelect(select, value) {
  select.innerHTML = (state.catalog?.languages ?? [])
    .map(
      (language) =>
        `<option value="${escapeHtml(language.id)}">${escapeHtml(language.label)}</option>`,
    )
    .join('')
  if (value) select.value = value
}

function fillTextModelSelect(select, value) {
  const models = state.catalog?.textModels ?? []
  const options = [...new Set([...(value ? [value] : []), ...models])]
  select.innerHTML = options
    .map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`)
    .join('')
  if (value) select.value = value
}

function refreshQuickSelects() {
  if (!state.settings || !state.catalog) return
  fillModelSelect($('#quickModel'), state.settings.model)
  fillVoiceSelect($('#quickVoice'), state.settings.voice)
  fillLanguageSelect($('#quickLanguage'), state.settings.language)
  fillToneSelect($('#quickTone'), state.settings.tonePreset)
  $('#quickFormat').value = state.settings.outputFormat
  $('#quickIntensity').value = state.settings.emotionIntensity
  $('#quickAutoEmotion').checked = Boolean(state.settings.autoEmotion)
  $('#quickIntensity').disabled = !state.settings.autoEmotion
}

function renderSettings() {
  const form = $('#settingsForm')
  form.innerHTML = ''
  for (const [name, value] of Object.entries(state.settings)) {
    const meta = SETTING_META[name] ?? {}
    const wrapper = document.createElement('div')
    wrapper.className = 'setting'
    const label = document.createElement('label')
    label.textContent = meta.label ?? name
    label.htmlFor = `setting-${name}`
    wrapper.append(label)

    let input
    if (typeof value === 'boolean') {
      input = document.createElement('input')
      input.type = 'checkbox'
      input.checked = value
    } else if (typeof value === 'number') {
      input = document.createElement('input')
      input.type = 'number'
      input.value = value
      if (meta.min !== undefined) input.min = meta.min
      if (meta.max !== undefined) input.max = meta.max
      input.step = meta.step ?? (Number.isInteger(value) ? 1 : 'any')
    } else if (name === 'model') {
      input = document.createElement('select')
      fillModelSelect(input, value)
    } else if (name === 'voice') {
      input = document.createElement('select')
      fillVoiceSelect(input, value)
    } else if (name === 'tonePreset') {
      input = document.createElement('select')
      fillToneSelect(input, value)
    } else if (name === 'language') {
      input = document.createElement('select')
      fillLanguageSelect(input, value)
    } else if (name === 'emotionModel') {
      input = document.createElement('select')
      fillTextModelSelect(input, value)
    } else if (name === 'outputFormat') {
      input = document.createElement('select')
      input.innerHTML =
        '<option value="wav">WAV (بدون افت کیفیت)</option><option value="mp3">MP3 (حجم کم)</option>'
      input.value = value
    } else if (meta.textarea) {
      input = document.createElement('textarea')
      input.rows = 3
      input.value = value
      input.classList.add('rtl')
    } else {
      input = document.createElement('input')
      input.type = 'text'
      input.value = value
    }
    input.id = `setting-${name}`
    input.dataset.setting = name
    input.dataset.kind = typeof value
    wrapper.append(input)
    if (meta.hint) {
      const hint = document.createElement('div')
      hint.className = 'hint'
      hint.textContent = meta.hint
      wrapper.append(hint)
    }
    wrapper.insertAdjacentHTML(
      'beforeend',
      `<div class="default">پیش‌فرض: ${escapeHtml(JSON.stringify(state.defaults?.[name]))}</div>`,
    )
    form.append(wrapper)
  }
}

function collectSettings() {
  const patch = {}
  document.querySelectorAll('#settingsForm [data-setting]').forEach((input) => {
    const name = input.dataset.setting
    if (input.dataset.kind === 'boolean') patch[name] = input.checked
    else if (input.dataset.kind === 'number') patch[name] = Number(input.value)
    else patch[name] = input.value
  })
  return patch
}

$('#saveSettings').addEventListener('click', async () => {
  try {
    const response = await api('PATCH', '/api/settings', collectSettings())
    state.settings = response.settings
    $('#settingsStatus').textContent = 'ذخیره شد.'
    toast('تنظیمات ذخیره شد', 'ok')
    refreshQuickSelects()
    refreshHealth()
  } catch (error) {
    $('#settingsStatus').textContent = error.message
    showError(error)
  }
})

$('#resetSettings').addEventListener('click', async () => {
  try {
    const response = await api('DELETE', '/api/settings')
    state.settings = response.settings
    renderSettings()
    $('#settingsStatus').textContent = 'به پیش‌فرض بازگشت.'
    toast('تنظیمات به پیش‌فرض برگشت', 'ok')
    refreshQuickSelects()
    refreshHealth()
  } catch (error) {
    showError(error)
  }
})

/* ---------- keys ---------- */

async function loadKeys() {
  const response = await api('GET', '/api/keys')
  state.keys = response.keys
  renderKeys()
}

function renderKeys() {
  const list = $('#keyList')
  if (state.keys.length === 0) {
    list.innerHTML = '<p class="muted">هنوز کلیدی اضافه نشده است. برای درای‌ران می‌توانید <code>mock</code> را در تنظیمات روشن کنید.</p>'
    return
  }
  list.innerHTML = state.keys
    .map(
      (key) => `
      <div class="list-item">
        <div class="title">
          <span><code>${escapeHtml(key.masked)}</code> ${key.label ? `· ${escapeHtml(key.label)}` : ''}</span>
          <span class="badge ${escapeHtml(key.state.status)}">${escapeHtml(key.state.status)}</span>
        </div>
        <div class="sub">
          خطاها: ${Number(key.state.failures) || 0}
          ${key.state.cooldownUntil ? ` · استراحت تا: ${escapeHtml(formatDate(new Date(key.state.cooldownUntil).toISOString()))}` : ''}
          ${key.state.lastError ? ` · آخرین خطا: ${escapeHtml(key.state.lastError.status ?? '')} ${escapeHtml((key.state.lastError.message ?? '').slice(0, 80))}` : ''}
        </div>
        <div class="actions">
          <button class="btn small ghost" data-key-action="reset" data-id="${escapeHtml(key.id)}">ریست</button>
          <button class="btn small danger" data-key-action="remove" data-id="${escapeHtml(key.id)}">حذف</button>
        </div>
      </div>`,
    )
    .join('')
}

$('#keyList').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-key-action]')
  if (!button) return
  try {
    if (button.dataset.keyAction === 'remove') {
      await api('DELETE', `/api/keys/${encodeURIComponent(button.dataset.id)}`)
      toast('کلید حذف شد', 'ok')
    } else {
      await api('POST', `/api/keys/${encodeURIComponent(button.dataset.id)}/reset`)
      toast('کلید ریست شد', 'ok')
    }
    await loadKeys()
    refreshHealth()
  } catch (error) {
    showError(error)
  }
})

$('#addKey').addEventListener('click', async () => {
  const key = $('#keyValue').value.trim()
  if (!key) {
    toast('مقدار کلید را وارد کنید', 'bad')
    return
  }
  try {
    await api('POST', '/api/keys', { key, label: $('#keyLabel').value.trim() || undefined })
    $('#keyValue').value = ''
    $('#keyLabel').value = ''
    toast('کلید اضافه شد', 'ok')
    await loadKeys()
    refreshHealth()
  } catch (error) {
    showError(error)
  }
})

/* ---------- create job ---------- */

$('#srtFile').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  $('#srtText').value = await file.text()
  if (!$('#jobName').value) $('#jobName').value = file.name.replace(/\.(srt|txt)$/i, '')
  state.videoTitle = file.name.replace(/\.(srt|txt)$/i, '')
})

$('#overrideChunk').addEventListener('change', (event) => {
  $('#chunkSeconds').disabled = !event.target.checked
})

$('#quickAutoEmotion').addEventListener('change', (event) => {
  $('#quickIntensity').disabled = !event.target.checked
})

const jobSettingsOverride = () => {
  const overrides = {}
  if ($('#overrideChunk').checked) {
    overrides.targetChunkSeconds = Number($('#chunkSeconds').value)
  }
  if ($('#quickModel').value) overrides.model = $('#quickModel').value
  if ($('#quickVoice').value) overrides.voice = $('#quickVoice').value
  if ($('#quickLanguage').value) overrides.language = $('#quickLanguage').value
  if ($('#quickFormat').value) overrides.outputFormat = $('#quickFormat').value
  if ($('#quickTone').value) overrides.tonePreset = $('#quickTone').value
  if ($('#quickTonePrompt').value.trim()) overrides.tonePrompt = $('#quickTonePrompt').value.trim()
  overrides.autoEmotion = $('#quickAutoEmotion').checked
  overrides.emotionIntensity = Number($('#quickIntensity').value) || 3
  return overrides
}

const emotionOptions = (selected) =>
  (state.catalog?.emotions ?? [])
    .map(
      (emotion) =>
        `<option value="${escapeHtml(emotion.id)}" ${emotion.id === selected ? 'selected' : ''}>${escapeHtml(emotion.label)} (${escapeHtml(emotion.id)})</option>`,
    )
    .join('')

const renderEmotionRows = (rows) => {
  $('#emotionRows').innerHTML = rows
    .map(
      (row) => `
      <div class="emotion-row">
        <span class="muted">#${row.index}</span>
        <span class="txt" title="${escapeHtml(row.textPreview)}">${escapeHtml(row.textPreview)}</span>
        <select data-cue-index="${row.index}">${emotionOptions(row.emotion)}</select>
      </div>`,
    )
    .join('')
  $('#emotionEditor').classList.remove('hidden')
}

const emotionOverridesFromEditor = () => {
  if ($('#emotionEditor').classList.contains('hidden')) return undefined
  const overrides = {}
  document.querySelectorAll('#emotionRows select[data-cue-index]').forEach((select) => {
    overrides[select.dataset.cueIndex] = select.value
  })
  return Object.keys(overrides).length ? overrides : undefined
}

$('#previewEmotions').addEventListener('click', async () => {
  const srt = $('#srtText').value
  if (!srt.trim()) {
    toast('اول یک فایل SRT بده یا متنش را بچسبان', 'bad')
    return
  }
  try {
    const response = await api('POST', '/api/style/analyze', {
      srt,
      settings: jobSettingsOverride(),
    })
    renderEmotionRows(response.emotions)
    toast(`احساسات ${response.emotions.length} خط آماده شد (مدل: ${response.model})`, 'ok')
  } catch (error) {
    showError(error)
  }
})

$('#clearEmotions').addEventListener('click', () => {
  $('#emotionEditor').classList.add('hidden')
  $('#emotionRows').innerHTML = ''
})

$('#previewVoice').addEventListener('click', async () => {
  try {
    const response = await fetch('/api/voice/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          voice: $('#quickVoice').value,
          model: $('#quickModel').value,
        },
      }),
    })
    if (!response.ok) {
      const failure = await response.json()
      const error = new Error(failure.error?.message ?? 'پیش‌نمایش صدا ناموفق بود')
      error.code = failure.error?.code
      throw error
    }
    const url = URL.createObjectURL(await response.blob())
    const audio = new Audio(url)
    audio.addEventListener('ended', () => URL.revokeObjectURL(url), { once: true })
    await audio.play()
    toast('در حال پخش نمونهٔ صدا…', 'ok')
  } catch (error) {
    showError(error)
  }
})

$('#refreshModels').addEventListener('click', async () => {
  try {
    const response = await api('GET', '/api/models?refresh=1')
    state.catalog.models = response.models
    state.catalog.textModels = response.textModels
    fillModelSelect($('#quickModel'), $('#quickModel').value)
    const settingsSelect = document.querySelector('#setting-model')
    if (settingsSelect) fillModelSelect(settingsSelect, settingsSelect.value)
    toast(
      response.warning
        ? `مدل‌ها به‌روز شد (${response.source}): ${response.warning}`
        : `مدل‌ها به‌روز شد: ${response.models.length} مدل TTS`,
      response.warning ? 'bad' : 'ok',
    )
  } catch (error) {
    showError(error)
  }
})

$('#previewChunks').addEventListener('click', async () => {
  const srt = $('#srtText').value
  if (!srt.trim()) {
    toast('اول یک فایل SRT بده یا متنش را بچسبان', 'bad')
    return
  }
  try {
    const response = await api('POST', '/api/srt/chunk', {
      srt,
      settings: jobSettingsOverride(),
    })
    const preview = $('#chunkPreview')
    preview.classList.remove('hidden')
    preview.textContent = JSON.stringify(
      { chunkCount: response.chunkCount, chunks: response.chunks },
      null,
      2,
    )
  } catch (error) {
    showError(error)
  }
})

async function waitForCreatedJob(jobId) {
  const deadline = Date.now() + 45 * 60 * 1000
  for (;;) {
    const response = await api('GET', `/api/jobs/${jobId}`)
    const job = response.job
    const progress = job.progress ?? {}
    const percent = Number(progress.percent)
    $('#createStatus').textContent = `در حال تولید… ${job.status}${Number.isFinite(percent) ? ` · ${Math.round(percent)}٪` : ''}${progress.stage ? ` · ${progress.stage}` : ''}`
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) return job
    if (Date.now() > deadline) throw new Error('زمان تولید صدا به پایان رسید')
    await new Promise((resolve) => setTimeout(resolve, 2500))
  }
}

$('#downloadCreatedAudio').addEventListener('click', () => {
  if (!state.createdJobId) return
  const link = document.createElement('a')
  link.href = `/api/jobs/${state.createdJobId}/audio`
  link.download = ''
  document.body.append(link)
  link.click()
  link.remove()
})

$('#sendCreatedAudioToVideo').addEventListener('click', async () => {
  if (!state.createdJobId) return
  try {
    const blob = await fetch(`/api/jobs/${state.createdJobId}/audio`).then((response) => {
      if (!response.ok) throw new Error(`دریافت صدا ناموفق بود (HTTP ${response.status})`)
      return response.blob()
    })
    await window.attachAudioToVideoEditor?.(blob, 'dub.wav')
  } catch (error) {
    showError(error)
  }
})

$('#createJob').addEventListener('click', async () => {
  const srt = $('#srtText').value
  if (!srt.trim()) {
    toast('اول یک فایل SRT بده یا متنش را بچسبان', 'bad')
    return
  }
  const button = $('#createJob')
  button.disabled = true
  $('#createStatus').textContent = 'در حال ساخت…'
  try {
    const response = await api('POST', '/api/jobs', {
      srt,
      name: $('#jobName').value.trim() || undefined,
      settings: jobSettingsOverride(),
      emotionOverrides: emotionOverridesFromEditor(),
    })
    const jobId = response.job.id
    state.createdJobId = jobId
    const finished = await waitForCreatedJob(jobId)
    if (finished.status !== 'succeeded') {
      throw new Error(finished.error?.message ?? `کار ${finished.status} شد`)
    }
    $('#createStatus').textContent = `صدا آماده شد · ${formatDuration(finished.result?.durationSeconds)}`
    const player = $('#createAudio')
    player.src = `/api/jobs/${jobId}/audio?t=${Date.now()}`
    $('#createResult').classList.remove('hidden')
    toast(`صدا ${shortId(jobId)} آماده شد`, 'ok')
    await loadJobs()
  } catch (error) {
    $('#createStatus').textContent = ''
    showError(error)
  } finally {
    button.disabled = false
  }
})

/* ---------- jobs ---------- */

async function loadJobs() {
  const response = await api('GET', '/api/jobs?limit=50')
  state.jobs = response.jobs
  renderJobs()
}

function renderJobs() {
  const list = $('#jobList')
  if (state.jobs.length === 0) {
    list.innerHTML = '<p class="muted">هنوز کاری ساخته نشده است.</p>'
    return
  }
  list.innerHTML = state.jobs
    .map(
      (job) => `
      <div class="list-item ${job.id === state.selectedJobId ? 'selected' : ''}" data-job-id="${escapeHtml(job.id)}">
        <div class="title">
          <span>${escapeHtml(job.name)}</span>
          <span class="badge ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
        </div>
        <div class="sub">
          ${escapeHtml(shortId(job.id))} · ${job.progress.chunksDone}/${job.progress.chunksTotal} چانک
          ${job.result ? ` · ${formatDuration(job.result.durationSeconds)}` : ''}
          ${job.errorCount ? ` · ${job.errorCount} خطا` : ''}
        </div>
      </div>`,
    )
    .join('')
}

$('#jobList').addEventListener('click', (event) => {
  const item = event.target.closest('[data-job-id]')
  if (item) selectJob(item.dataset.jobId).catch(showError)
})

async function selectJob(id) {
  state.selectedJobId = id
  state.detailSignature = null
  renderJobs()
  await loadJobDetail(true)
}

async function loadJobDetail(force = false) {
  if (!state.selectedJobId) return
  const response = await api('GET', `/api/jobs/${encodeURIComponent(state.selectedJobId)}`)
  state.selectedJob = response.job
  renderJobDetail(response.job, force)
}

function renderJobDetail(job, force = false) {
  const signature = [
    job.status,
    job.progress?.chunksDone,
    job.progress?.percent,
    job.errors?.length,
    job.logs?.length,
    job.result?.bytes,
  ].join('|')
  // Re-rendering would recreate the <audio> element and stop playback.
  if (!force && signature === state.detailSignature) return
  state.detailSignature = signature
  const container = $('#jobDetail')
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(job.status)
  const errors = job.errors ?? []
  const logs = (job.logs ?? []).slice(-15)
  container.innerHTML = `
    <div class="row space">
      <div>
        <h2>${escapeHtml(job.name)}</h2>
        <div class="muted small"><code>${escapeHtml(job.id)}</code> · ${escapeHtml(job.provider)}</div>
      </div>
      <span class="badge ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
    </div>
    <div class="progress"><div style="width:${Number(job.progress?.percent) || 0}%"></div></div>
    <div class="muted small">
      مرحله: ${escapeHtml(job.progress?.stage ?? '—')} ·
      ${Number(job.progress?.chunksDone) || 0}/${Number(job.progress?.chunksTotal) || 0} چانک ·
      ${Number(job.progress?.percent) || 0}٪
    </div>
    <div class="meta">
      <div class="meta-item"><b>زمان ساخت</b>${escapeHtml(formatDate(job.createdAt))}</div>
      <div class="meta-item"><b>شروع</b>${escapeHtml(formatDate(job.startedAt))}</div>
      <div class="meta-item"><b>پایان</b>${escapeHtml(formatDate(job.finishedAt))}</div>
      <div class="meta-item"><b>مدت خروجی</b>${job.result ? formatDuration(job.result.durationSeconds) : '—'}</div>
      <div class="meta-item"><b>حجم</b>${job.result ? `${Math.round(job.result.bytes / 1024)} KB` : '—'}</div>
      <div class="meta-item"><b>خطاها</b>${errors.length}</div>
    </div>
    ${errors
      .map(
        (error) => `
      <div class="error-box">
        <code>${escapeHtml(error.code)}</code> ${escapeHtml(error.message)}
        ${error.details && Object.keys(error.details).length ? `<pre class="code">${escapeHtml(JSON.stringify(error.details, null, 2))}</pre>` : ''}
      </div>`,
      )
      .join('')}
    ${
      job.result && job.result.keptOnDisk !== false
        ? `<h3>صوت نهایی</h3>
           <audio controls preload="none" src="/api/jobs/${encodeURIComponent(job.id)}/audio"></audio>
           <div class="actions">
             <a class="btn small" download href="/api/jobs/${encodeURIComponent(job.id)}/audio">دانلود ${escapeHtml((job.result.fileName || 'output.wav').split('.').pop().toUpperCase())}</a>
           </div>`
        : ''
    }
    <div class="actions">
      ${!terminal ? `<button class="btn small ghost" data-job-action="cancel" data-id="${escapeHtml(job.id)}">لغو کار</button>` : ''}
      ${terminal ? `<button class="btn small danger" data-job-action="delete" data-id="${escapeHtml(job.id)}">حذف کار</button>` : ''}
      <button class="btn small ghost" data-job-action="refresh" data-id="${escapeHtml(job.id)}">به‌روزرسانی</button>
    </div>
    ${
      job.emotions?.length
        ? `<details>
             <summary class="muted small">احساسات تشخیص‌داده‌شده (${job.emotions.length})</summary>
             <div class="emotion-list">${job.emotions
               .map(
                 (row) =>
                   `<span class="badge">#${row.index} ${escapeHtml(row.emotion)}</span>`,
               )
               .join('')}</div>
           </details>`
        : ''
    }
    <details ${logs.length ? '' : 'hidden'}>
      <summary class="muted small">لاگ‌های اخیر (${logs.length})</summary>
      <pre class="code">${escapeHtml(logs.map((entry) => `${entry.at}  ${entry.level.toUpperCase()}  ${entry.message}${entry.data ? `  ${JSON.stringify(entry.data)}` : ''}`).join('\n'))}</pre>
    </details>
  `
}

$('#jobDetail').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-job-action]')
  if (!button) return
  const id = button.dataset.id
  try {
    if (button.dataset.jobAction === 'cancel') {
      await api('POST', `/api/jobs/${encodeURIComponent(id)}/cancel`)
      toast('درخواست لغو ارسال شد', 'ok')
    } else if (button.dataset.jobAction === 'delete') {
      await api('DELETE', `/api/jobs/${encodeURIComponent(id)}`)
      toast('کار حذف شد', 'ok')
      state.selectedJobId = null
      state.selectedJob = null
      state.detailSignature = null
      $('#jobDetail').innerHTML = '<p class="muted">یک کار را از فهرست انتخاب کنید.</p>'
      await loadJobs()
      return
    }
    await loadJobs()
    await loadJobDetail(true)
  } catch (error) {
    showError(error)
  }
})

$('#refreshJobs').addEventListener('click', () => loadJobs().catch(showError))

/* ---------- subtitles: extraction and translation ---------- */

const fileBaseName = () => {
  const title = state.videoTitle?.trim() || 'source'
  const slug = title
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '-')
    .slice(0, 80)
  return slug || 'source'
}

const downloadText = (fileName, text) => {  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const refreshTranslateModelOptions = () => {
  if (!state.settings) return
  const select = $('#translateModel')
  if ($('#translateMethod').value !== 'dsh') {
    fillTextModelSelect(select, state.settings.translateModel)
    return
  }
  const providers = (state.dshProviders?.providers ?? []).filter(
    (provider) => provider.baseUrl || provider.transport === 'gemini-native',
  )
  if (providers.length === 0) {
    const model = state.settings.dshModelName ?? 'subq-savant-1.4'
    select.innerHTML = `<option value="${escapeHtml(`openai-compatible||${model}`)}">${escapeHtml(model)}</option>`
    return
  }
  const optionFor = (provider, model) => {
    const transport =
      provider.transport === 'gemini-native'
        ? 'gemini-native'
        : provider.baseUrl
          ? 'openai-compatible'
          : 'native'
    const value = [transport, provider.baseUrl ?? '', model].join('|')
    return `<option value="${escapeHtml(value)}">${escapeHtml(model)}</option>`
  }
  const labelFor = (provider) => {
    const parts = [provider.id]
    if (provider.baseUrl) parts.push(provider.baseUrl)
    if (provider.transport === 'gemini-native') parts.push('Gemini API · کلیدهای آوا')
    else if (provider.apiKeyEnv) parts.push(`کلید: ${provider.apiKeyEnv}`)
    return parts.join(' · ')
  }
  select.innerHTML = providers
    .map(
      (provider) => `
        <optgroup label="${escapeHtml(labelFor(provider))}">
          ${provider.models.map((model) => optionFor(provider, model)).join('')}
        </optgroup>`,
    )
    .join('')
  const wantedModel = state.settings.dshModelName
  const wanted = [...select.options].find((option) => {
    const [transport, baseUrl, model] = option.value.split('|')
    return (
      model === wantedModel &&
      (transport === 'gemini-native' || baseUrl === state.settings.dshModelBaseUrl)
    )
  })
  if (wanted) select.value = wanted.value
}

async function loadDshProviders({ notify = false } = {}) {
  const response = await api('GET', '/api/dsh/providers')
  state.dshProviders = response
  refreshTranslateModelOptions()
  if (notify) {
    const modelCount = (response.providers ?? []).reduce(
      (total, provider) => total + provider.models.length,
      0,
    )
    toast(
      response.warning
        ? response.warning
        : `${response.providers.length} پرووایدر و ${modelCount} مدل از DSH بارگذاری شد`,
      response.warning ? 'bad' : 'ok',
    )
  }
  return response
}

async function loadSubtitlesTab() {
  if (!state.settings) await loadSettings()
  else await ensureCatalog()
  fillLanguageSelect($('#ytLanguage'), 'auto')
  $('#translateStyle').value = state.settings.translateStyle ?? 'colloquial'
  $('#translateBatchChars').value = state.settings.translateBatchChars ?? 2500
  refreshTranslateModelOptions()
  if (!state.dshProviders) loadDshProviders().catch(() => {})
}

$('#translateFile').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  $('#sourceSrt').value = await file.text()
  $('#persianSrt').value = ''
  $('#downloadPersianSrt').disabled = true
  $('#translateSourceStatus').textContent = `منبع ترجمه: فایل ${file.name}`
  if (!state.videoTitle) state.videoTitle = file.name.replace(/\.(srt|txt)$/i, '')
})

$('#useExtractedSrt').addEventListener('click', () => {
  if (!state.extractedSrt) {
    toast('هنوز زیرنویسی استخراج نشده است', 'bad')
    return
  }
  $('#sourceSrt').value = state.extractedSrt
  const lines = state.extractedSrt.trim().split(/\n\n/).length
  $('#translateSourceStatus').textContent = `منبع ترجمه: SRT استخراج‌شده (${lines} خط)`
  toast('زیرنویس استخراج‌شده انتخاب شد', 'ok')
})

const loadSttEngines = async () => {
  if (loadSttEngines.done) return
  try {
    const response = await api('GET', '/api/subtitles/stt-engines')
    const select = $('#sttEngine')
    select.innerHTML = ''
    for (const engine of response.engines) {
      const option = document.createElement('option')
      option.value = engine.id
      option.textContent = `${engine.label}${engine.available ? '' : ' (نصب نیست)'}`
      option.disabled = !engine.available
      select.append(option)
    }
    loadSttEngines.done = true
  } catch (error) {
    showError(error)
  }
}

$('#ytMethod').addEventListener('change', (event) => {
  const stt = event.target.value === 'stt'
  $('#sttEngineField').classList.toggle('hidden', !stt)
  if (stt) loadSttEngines()
})

$('#extractSrt').addEventListener('click', async () => {
  const url = $('#ytUrl').value.trim()
  if (!url) {
    toast('لینک ویدیو را وارد کنید', 'bad')
    return
  }
  const button = $('#extractSrt')
  button.disabled = true
  $('#extractStatus').textContent = 'در حال استخراج…'
  try {
    const method = $('#ytMethod').value
    // STT runs on the downloaded audio instead of fetching existing subtitles.
    const response =
      method === 'stt'
        ? await api('POST', '/api/subtitles/transcribe', {
            url,
            engine: $('#sttEngine').value || 'vosk-en',
            style: 'classic',
          })
        : await api('POST', '/api/subtitles/extract', {
            url,
            method,
            language: $('#ytLanguage').value === 'auto' ? undefined : $('#ytLanguage').value,
          })
    if (method === 'stt') {
      response.method = `STT · ${response.engine}`
      response.cueCount = response.cues
    }
    $('#sourceSrt').value = response.srt
    state.extractedSrt = response.srt
    state.videoTitle = response.title || ''
    if (response.title && !$('#jobName').value.trim()) $('#jobName').value = response.title
    $('#downloadSourceSrt').disabled = false
    $('#translateSourceStatus').textContent = `منبع ترجمه: SRT استخراج‌شده (${response.cueCount} خط، ${response.method})`
    $('#extractStatus').textContent = `${response.cueCount} خط · ${response.method}${response.language ? ' · ' + response.language : ''}${response.warning ? ' · ' + response.warning : ''}`
    toast('زیرنویس استخراج شد', 'ok')
  } catch (error) {
    $('#extractStatus').textContent = ''
    showError(error)
  } finally {
    button.disabled = false
  }
})

$('#downloadSourceSrt').addEventListener('click', () => {
  downloadText(`${fileBaseName()}.srt`, $('#sourceSrt').value)
})

$('#translateMethod').addEventListener('change', () => {
  refreshTranslateModelOptions()
  if ($('#translateMethod').value === 'dsh' && !state.dshProviders) {
    loadDshProviders().catch(showError)
  }
})

$('#loadModels').addEventListener('click', async () => {
  try {
    if ($('#translateMethod').value === 'dsh') {
      await loadDshProviders({ notify: true })
      return
    }
    const response = await api('GET', '/api/models?refresh=1')
    state.catalog.textModels = response.textModels
    refreshTranslateModelOptions()
    toast(
      response.warning
        ? `مدل‌ها به‌روز شد (${response.source}): ${response.warning}`
        : `${response.textModels.length} مدل متنی آماده است`,
      response.warning ? 'bad' : 'ok',
    )
  } catch (error) {
    showError(error)
  }
})

$('#translateSrt').addEventListener('click', async () => {
  const srt = $('#sourceSrt').value
  if (!srt.trim()) {
    toast('اول زیرنویس را استخراج یا وارد کنید', 'bad')
    return
  }
  const button = $('#translateSrt')
  button.disabled = true
  $('#translateStatus').textContent = 'در حال ترجمه…'
  try {
    const selectedMethod = $('#translateMethod').value
    const selected = $('#translateModel').value
    let method = selectedMethod
    let model = selected || undefined
    const settingsOverride = {
      translateBatchChars:
        Number($('#translateBatchChars').value) ||
        state.settings?.translateBatchChars,
    }
    if (selectedMethod === 'dsh' && selected.includes('|')) {
      const [transport, baseUrl, ...modelParts] = selected.split('|')
      model = modelParts.join('|')
      if (transport === 'gemini-native') {
        // Google models speak the native Gemini API; Awa's key pool serves them.
        method = 'gemini'
      } else if (transport === 'openai-compatible' && baseUrl) {
        settingsOverride.dshModelBaseUrl = baseUrl
      }
    }
    const response = await api('POST', '/api/translate', {
      srt,
      method,
      model,
      style: $('#translateStyle').value,
      settings: settingsOverride,
    })
    $('#persianSrt').value = response.srt
    $('#downloadPersianSrt').disabled = false
    $('#translateStatus').textContent = `${response.cueCount} خط · ${response.model} · ${response.batchCount} درخواست`
    toast('ترجمه آماده شد', 'ok')
  } catch (error) {
    $('#translateStatus').textContent = ''
    showError(error)
  } finally {
    button.disabled = false
  }
})

$('#downloadPersianSrt').addEventListener('click', () => {
  downloadText(`${fileBaseName()}.fa.srt`, $('#persianSrt').value)
})

$('#sendToVideo').addEventListener('click', async () => {
  const srt = $('#persianSrt').value.trim() || $('#sourceSrt').value.trim()
  if (!srt) {
    toast('اول زیرنویس را بساز یا بارگذاری کن', 'bad')
    return
  }
  try {
    await window.sendSrtToVideoEditor?.(srt)
  } catch (error) {
    showError(error)
  }
})

$('#sendToTts').addEventListener('click', () => {
  const srt = $('#persianSrt').value
  if (!srt.trim()) {
    toast('اول ترجمه را بسازید', 'bad')
    return
  }
  $('#srtText').value = srt
  if (state.videoTitle && !$('#jobName').value.trim()) $('#jobName').value = state.videoTitle
  switchTab('create')
  toast('زیرنویس فارسی به فرم تولید صوت منتقل شد', 'ok')
})

/* ---------- polling ---------- */

setInterval(async () => {
  if (document.hidden || state.polling) return
  state.polling = true
  try {
    refreshHealth()
    if (state.activeTab === 'jobs') {
      await loadJobs()
      if (state.selectedJobId) await loadJobDetail()
    }
  } catch (error) {
    // transient polling failures stay quiet
  } finally {
    state.polling = false
  }
}, 3000)

refreshHealth()
loadSettings().catch(() => {})
