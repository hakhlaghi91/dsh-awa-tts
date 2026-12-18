/* Video editor tab: imports media, builds the CapCut draft and renders in-browser. */
'use strict'

const videoState = {
  projectId: null,
  project: null,
  projects: [],
  cues: [],
  srt: '',
  segments: [],
  selectedSegmentId: null,
  enums: { transitions: null, masks: null, 'text-intros': null },
  captionFont: null,
  renderAbort: false,
  rendering: false,
  taskTimer: null,
}

const $v = (selector) => document.querySelector(selector)

const vSet = (selector, text) => {
  const node = $v(selector)
  if (node) node.textContent = text
}

const vShow = (selector, visible) => {
  $v(selector)?.classList.toggle('hidden', !visible)
}

const vSetProgress = (selector, ratio) => {
  const bar = $v(selector)
  if (!bar) return
  bar.classList.toggle('hidden', !(ratio > 0))
  const fill = bar.querySelector('div')
  if (fill) fill.style.width = `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`
}

const formatClock = (seconds) => {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const formatSize = (bytes) => {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/* ---------- SRT ---------- */

const parseTimestamp = (value) => {
  const match = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(String(value))
  if (!match) return 0
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000
}

function parseSrt(text) {
  const cues = []
  const blocks = String(text ?? '')
    .replace(/\r/g, '')
    .split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim())
    const timeIndex = lines.findIndex((line) => line.includes('-->'))
    if (timeIndex === -1) continue
    const [startRaw, endRaw] = lines[timeIndex].split('-->')
    const body = lines
      .slice(timeIndex + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim()
    if (!body) continue
    cues.push({ start: parseTimestamp(startRaw), end: parseTimestamp(endRaw), text: body })
  }
  return cues
}

const cueAt = (time) => videoState.cues.find((cue) => time >= cue.start && time <= cue.end) ?? null

/* ---------- upload with progress ---------- */

function uploadFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total)
    }
    xhr.onload = () => {
      let json = null
      try {
        json = JSON.parse(xhr.responseText)
      } catch {
        // keep null
      }
      if (xhr.status >= 200 && xhr.status < 300 && json?.ok !== false) {
        resolve(json)
      } else {
        reject(new Error(json?.error?.message ?? `HTTP ${xhr.status}`))
      }
    }
    xhr.onerror = () => reject(new Error('شبکه خطا داد'))
    xhr.send(file)
  })
}

/* ---------- projects ---------- */

async function checkVideoTools() {
  try {
    const response = await api('GET', '/api/video/system')
    const tools = response.tools
    const missing = Object.entries(tools)
      .filter(([, value]) => !value.available)
      .map(([name]) => name)
    vSet(
      '#videoToolsPill',
      missing.length ? `ناقص: ${missing.join(', ')}` : 'همهٔ ابزارها آماده',
    )
    $v('#videoToolsPill').className = `pill ${missing.length ? 'bad' : 'ok'}`
  } catch (error) {
    vSet('#videoToolsPill', 'ابزارها در دسترس نیست')
  }
}

async function refreshProjects(selectId) {
  const response = await api('GET', '/api/video/projects')
  videoState.projects = response.projects ?? []
  const select = $v('#videoProjectSelect')
  select.innerHTML = videoState.projects
    .map(
      (project) =>
        `<option value="${escapeHtml(project.id)}">${escapeHtml(project.name)} · ${escapeHtml(project.id)}</option>`,
    )
    .join('')
  if (!videoState.projects.length) {
    select.innerHTML = '<option value="">بدون پروژه</option>'
    videoState.projectId = null
    videoState.project = null
    renderProject()
    return
  }
  const target = selectId ?? videoState.projectId ?? videoState.projects[0].id
  select.value = videoState.projects.some((project) => project.id === target)
    ? target
    : videoState.projects[0].id
  await selectProject(select.value)
}

async function selectProject(id) {
  if (!id) return
  const response = await api('GET', `/api/video/projects/${id}`)
  videoState.projectId = id
  videoState.project = response.project
  renderProject()
}

function renderProject() {
  const project = videoState.project
  const preview = $v('#videoPreview')
  const audio = $v('#audioPreview')
  if (!project) {
    preview.removeAttribute('src')
    audio.removeAttribute('src')
    vSet('#previewMeta', 'هنوز پروژه‌ای انتخاب نشده است.')
    $v('#timelineList').innerHTML = '<p class="muted small">درختی برای نمایش نیست.</p>'
    return
  }
  if (project.media?.video) {
    preview.src = project.media.video.url
    preview.classList.remove('hidden')
  } else {
    preview.removeAttribute('src')
    preview.load()
  }
  if (project.media?.audio) {
    audio.src = project.media.audio.url
    audio.classList.remove('hidden')
  } else {
    audio.removeAttribute('src')
  }
  const video = project.media?.video
  const meta = []
  if (video) {
    meta.push(`ویدیو: ${video.width ?? '?'}×${video.height ?? '?'} · ${formatClock(video.duration)}`)
    meta.push(formatSize(video.bytes))
  }
  if (project.media?.audio) meta.push(`صدا: ${formatSize(project.media.audio.bytes)}`)
  if (project.media?.subtitles) meta.push(`زیرنویس: ${formatSize(project.media.subtitles.bytes)}`)
  vSet('#previewMeta', meta.join(' · ') || 'هنوز رسانه‌ای وارد نشده است.')
  renderTimeline(videoState.segments)
}

/* ---------- media ---------- */

async function uploadMedia(kind, file, { progress, status } = {}) {
  if (!videoState.projectId) throw new Error('اول یک پروژه بسازید')
  vSetProgress(progress, 0.01)
  const url = `/api/video/projects/${videoState.projectId}/media/${kind}?filename=${encodeURIComponent(file.name)}`
  const response = await uploadFile(url, file, (ratio) => vSetProgress(progress, ratio))
  vSetProgress(progress, 1)
  setTimeout(() => vSetProgress(progress, 0), 800)
  videoState.project = response.project
  renderProject()
  if (status) vSet(status, `${file.name} ذخیره شد (${formatSize(file.size)})`)
  return response.project
}

async function importYoutube() {
  const url = $v('#youtubeUrl').value.trim()
  if (!url) return toast('لینک یوتیوب را وارد کنید', 'bad')
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  const formatId = $v('#youtubeFormat').value || null
  const button = $v('#importYoutube')
  button.disabled = true
  vSet('#importStatus', 'در حال ارسال درخواست…')
  try {
    const response = await api('POST', `/api/video/projects/${videoState.projectId}/youtube`, {
      url,
      formatId,
    })
    const taskId = response.task.id
    vSet('#importStatus', 'در حال دانلود از یوتیوب…')
    const task = await pollTask(taskId, (current) => {
      const last = current.log?.slice(-1)[0] ?? ''
      vSet('#importStatus', `دانلود: ${last}`.slice(0, 160))
    })
    if (task.status !== 'done') throw new Error(task.error ?? 'دانلود انجام نشد')
    vSet('#importStatus', 'دانلود کامل شد')
    await selectProject(videoState.projectId)
  } catch (error) {
    vSet('#importStatus', '')
    showError(error)
  } finally {
    button.disabled = false
  }
}

/* ---------- YouTube cookies ---------- */

async function refreshYoutubeCookies() {
  try {
    const response = await api('GET', '/api/video/youtube/cookies')
    vSet(
      '#youtubeCookiesStatus',
      response.present
        ? `کوکی ذخیره شده است (${formatSize(response.bytes)} · ${new Date(response.updatedAt).toLocaleString('fa-IR')})`
        : 'کوکی‌ای ذخیره نشده است.',
    )
  } catch (error) {
    vSet('#youtubeCookiesStatus', error.message)
  }
}

async function saveYoutubeCookies(text) {
  if (!text.trim()) return toast('محتوای کوکی خالی است', 'bad')
  try {
    await api('POST', '/api/video/youtube/cookies', { text })
    toast('کوکی‌ها ذخیره شدند', 'ok')
    await refreshYoutubeCookies()
  } catch (error) {
    showError(error)
  }
}

async function pollTask(taskId, onUpdate) {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const response = await api('GET', `/api/video/tasks/${taskId}`)
    onUpdate?.(response.task)
    if (response.task.status !== 'running') return response.task
  }
}

/* ---------- YouTube qualities ---------- */

let youtubeFormatsRequest = 0

async function loadYoutubeFormats() {
  const url = $v('#youtubeUrl').value.trim()
  const select = $v('#youtubeFormat')
  if (!url) {
    select.innerHTML = '<option value="">اول لینک را وارد کنید</option>'
    vSet('#youtubeHint', '')
    return
  }
  const request = (youtubeFormatsRequest += 1)
  select.innerHTML = '<option value="">در حال دریافت کیفیت‌ها…</option>'
  vSet('#youtubeHint', '')
  try {
    const response = await api('POST', '/api/video/youtube/formats', { url })
    if (request !== youtubeFormatsRequest) return
    const formats = response.formats ?? []
    if (!formats.length) {
      select.innerHTML = '<option value="">کیفیتی پیدا نشد</option>'
      return
    }
    select.innerHTML = formats
      .map((format) => {
        const label = [
          `${format.height}p`,
          format.fps ? `${Math.round(format.fps)}fps` : null,
          format.ext,
          format.filesize ? formatSize(format.filesize) : null,
          format.hasAudio ? 'با صدا' : 'بی‌صدا',
        ]
          .filter(Boolean)
          .join(' · ')
        return `<option value="${escapeHtml(format.id)}">${escapeHtml(label)}</option>`
      })
      .join('')
    const meta = [response.title, response.duration ? formatClock(response.duration) : null]
      .filter(Boolean)
      .join(' · ')
    vSet('#youtubeHint', meta)
  } catch (error) {
    if (request !== youtubeFormatsRequest) return
    select.innerHTML = '<option value="">خطا در دریافت کیفیت‌ها</option>'
    vSet('#youtubeHint', error.message)
    if (error.code === 'YOUTUBE_AUTH_REQUIRED') {
      $v('#youtubeCookiesBox').open = true
      await refreshYoutubeCookies()
    }
  }
}

/* ---------- subtitles ---------- */

async function saveSubtitles(srt, quiet = false) {
  if (!videoState.projectId) throw new Error('اول یک پروژه بسازید')
  if (!srt.trim()) throw new Error('زیرنویس خالی است')
  const response = await api('POST', `/api/video/projects/${videoState.projectId}/subtitles`, { srt })
  videoState.project = response.project
  videoState.srt = srt
  videoState.cues = parseSrt(srt)
  renderProject()
  if (!quiet) {
    vSet('#srtStatus', `${videoState.cues.length} خط زیرنویس ذخیره شد`)
    toast('زیرنویس ذخیره شد', 'ok')
  }
  return response
}

async function translateSubtitles() {
  const srt = $v('#videoSrtText').value.trim() || videoState.srt
  if (!srt.trim()) return toast('اول زیرنویس را وارد کنید', 'bad')
  const button = $v('#translateSrt')
  button.disabled = true
  vSet('#srtStatus', 'در حال ترجمه با آوا…')
  try {
    const response = await api('POST', '/api/translate', {
      srt,
      style: $v('#videoSrtStyle').value,
    })
    $v('#videoSrtText').value = response.srt
    await saveSubtitles(response.srt, true)
    vSet('#srtStatus', `ترجمه آماده شد: ${response.cueCount ?? videoState.cues.length} خط`)
    toast('ترجمه آماده شد', 'ok')
  } catch (error) {
    vSet('#srtStatus', '')
    showError(error)
  } finally {
    button.disabled = false
  }
}

/* ---------- audio ---------- */

async function generateAudio() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  const srt = videoState.srt || $v('#videoSrtText').value.trim()
  if (!srt.trim()) return toast('اول زیرنویس را ذخیره کنید', 'bad')
  const button = $v('#generateAudio')
  button.disabled = true
  vSetProgress('#audioProgress', 0.05)
  vSet('#audioStatus', 'در حال ساخت کار در آوا…')
  try {
    const created = await api('POST', '/api/jobs', {
      srt,
      name: `${videoState.project.name} · دوبله`,
    })
    const jobId = created.job?.id
    if (!jobId) throw new Error('شناسهٔ کار برنگشت')
    let job = null
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      const response = await api('GET', `/api/jobs/${jobId}`)
      job = response.job
      vSet('#audioStatus', `آوا: ${job.status} · ${job.progress?.stage ?? ''}`)
      const done = Math.max(0, Math.min(1, Number(job.progress?.completed ?? 0) / Math.max(1, Number(job.progress?.total ?? 1))))
      vSetProgress('#audioProgress', 0.05 + done * 0.8)
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
    }
    if (job.status !== 'succeeded') throw new Error(job.error?.message ?? `کار ${job.status} شد`)
    const audioResponse = await fetch(`/api/jobs/${jobId}/audio`)
    if (!audioResponse.ok) {
      const detail = await audioResponse.text().catch(() => '')
      throw new Error(`دریافت صدا ناموفق بود (HTTP ${audioResponse.status}): ${detail.slice(0, 200)}`)
    }
    const blob = await audioResponse.blob()
    if (blob.size < 1024) {
      throw new Error('صدای تولیدشده خالی است؛ یک‌بار دیگر تلاش کن.')
    }
    const extension = (job.output?.format ?? 'wav') === 'mp3' ? 'mp3' : 'wav'
    const file = new File([blob], `dub.${extension}`, { type: blob.type || 'audio/wav' })
    await uploadMedia('audio', file, { progress: '#audioProgress', status: '#audioStatus' })
    const player = $v('#generatedAudio')
    player.src = `${videoState.project.media.audio.url}?t=${Date.now()}`
    player.classList.remove('hidden')
    vSet('#audioStatus', `صدای دوبله آماده شد (${formatSize(blob.size)}) · می‌توانی پایین همین بخش گوش کنی.`)
    toast('صدای دوبله ساخته شد', 'ok')
  } catch (error) {
    vSet('#audioStatus', '')
    showError(error)
  } finally {
    vSetProgress('#audioProgress', 0)
    button.disabled = false
  }
}

/* ---------- timeline ---------- */

function renderTimeline(segments) {
  const container = $v('#timelineList')
  if (!segments?.length) {
    container.innerHTML = '<p class="muted small">تایم‌لاینی ساخته نشده است. «ساخت درفت از ورودی‌ها» را بزنید.</p>'
    return
  }
  const kindLabel = { video: 'ویدیو', audio: 'صدا', text: 'متن' }
  const total = Math.max(...segments.map((segment) => segment.start_us + segment.duration_us), 1)
  container.innerHTML = segments
    .map((segment) => {
      const start = segment.start_us / 1e6
      const duration = segment.duration_us / 1e6
      const left = (start / total) * 100
      const width = Math.max(1.5, (duration / total) * 100)
      return `
        <div class="timeline-row${segment.id === videoState.selectedSegmentId ? ' selected' : ''}" data-id="${escapeHtml(segment.id)}">
          <div class="timeline-label ${escapeHtml(segment.type)}">
            <span>${escapeHtml(kindLabel[segment.type] ?? segment.type)}</span>
            <span class="timeline-time">${formatClock(start)} +${formatClock(duration)}</span>
          </div>
          <div class="timeline-track">
            <div class="timeline-block ${escapeHtml(segment.type)}" style="inset-inline-start:${left}%;width:${width}%">
              ${escapeHtml(String(segment.label ?? '').slice(0, 40))}
            </div>
          </div>
          <div class="timeline-actions">
            <button class="btn small ghost" data-op="volume" data-id="${escapeHtml(segment.id)}" title="حجم صدا">🔊</button>
            <button class="btn small ghost" data-op="speed" data-id="${escapeHtml(segment.id)}" title="سرعت">⏩</button>
            <button class="btn small ghost" data-op="remove" data-id="${escapeHtml(segment.id)}" title="حذف">🗑</button>
          </div>
        </div>`
    })
    .join('')
}

async function buildDraft() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  const button = $v('#buildDraft')
  button.disabled = true
  vSet('#draftStatus', 'در حال ساخت درفت با capcut-cli…')
  try {
    const response = await api('POST', `/api/video/projects/${videoState.projectId}/draft`, {
      originalVolume: Number($v('#originalVolume').value || 0) / 100,
    })
    vSet(
      '#draftStatus',
      response.reused
        ? 'درفت موجود است و ورودی‌ها تغییری نکرده‌اند.'
        : `درفت ساخته شد: ${response.draft.path}`,
    )
    await reloadDraft()
    toast('درفت ساخته شد', 'ok')
  } catch (error) {
    vSet('#draftStatus', '')
    showError(error)
  } finally {
    button.disabled = false
  }
}

async function reloadDraft() {
  try {
    const response = await api('GET', `/api/video/projects/${videoState.projectId}/draft`)
    videoState.segments = response.segments?.segments ?? response.segments ?? []
    renderTimeline(videoState.segments)
  } catch (error) {
    if (!String(error.message).includes('No draft')) showError(error)
  }
}

async function draftCommand(args) {
  await api('POST', `/api/video/projects/${videoState.projectId}/draft/command`, { args })
  await reloadDraft()
}

/* ---------- segment editor ---------- */

const selectedSegment = () =>
  videoState.segments.find((segment) => segment.id === videoState.selectedSegmentId) ?? null

async function loadEnums() {
  const fill = async (key, selector) => {
    if (videoState.enums[key]) return
    try {
      const response = await api('GET', `/api/video/enums/${key}`)
      videoState.enums[key] = response.items ?? []
      const select = $v(selector)
      select.innerHTML =
        '<option value="">بدون تغییر</option>' +
        videoState.enums[key]
          .map(
            (item) =>
              `<option value="${escapeHtml(item.slug)}">${escapeHtml(item.name)}</option>`,
          )
          .join('')
    } catch (error) {
      console.warn('enums', key, error.message)
    }
  }
  await Promise.all([
    fill('transitions', '#segTransition'),
    fill('masks', '#segMask'),
    fill('text-intros', '#segTextIntro'),
  ])
}

function openSegmentEditor(id) {
  videoState.selectedSegmentId = id
  const segment = selectedSegment()
  const card = $v('#segmentEditor')
  if (!segment) {
    card.classList.add('hidden')
    return
  }
  card.classList.remove('hidden')
  $v('#segmentEditorKind').textContent = segment.type
  $v('#segmentEditorInfo').textContent = `${segment.label ?? ''} · شروع ${formatClock(segment.start_us / 1e6)} · مدت ${formatClock(segment.duration_us / 1e6)}`
  $v('#segText').value = segment.type === 'text' ? String(segment.label ?? '') : ''
  $v('#segText').closest('.field').classList.toggle('hidden', segment.type !== 'text')
  $v('#segTextStyle').classList.toggle('hidden', segment.type !== 'text')
  for (const selector of ['#segFontSize', '#segAlign', '#segX', '#segY', '#segBorderWidth', '#segShadow', '#segTextIntro']) {
    $v(selector).value = ''
  }
  $v('#segColorOn').checked = false
  $v('#segBorderColorOn').checked = false
  $v('#segSpeed').value = segment.speed ?? 1
  $v('#segVolume').value = segment.volume ?? 1
  $v('#segOpacity').value = segment.opacity ?? 1
  $v('#segShift').value = 0
  $v('#segTrimStart').value = 0
  $v('#segTrimDuration').value = (segment.duration_us / 1e6).toFixed(2)
  $v('#segTransition').value = ''
  $v('#segMask').value = ''
  vSet('#segmentEditorStatus', '')
  renderTimeline(videoState.segments)
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  loadEnums()
}

async function applySegmentEditor() {
  const segment = selectedSegment()
  if (!segment) return
  const id = segment.id
  const commands = []
  const number = (selector, fallback) => {
    const value = Number($v(selector).value)
    return Number.isFinite(value) ? value : fallback
  }
  if (segment.type === 'text') {
    const text = $v('#segText').value
    if (text && text !== segment.label) commands.push(['set-text', id, text])
  }
  const speed = number('#segSpeed', segment.speed ?? 1)
  if (Math.abs(speed - (segment.speed ?? 1)) > 1e-3) commands.push(['speed', id, String(speed)])
  const volume = number('#segVolume', segment.volume ?? 1)
  if (Math.abs(volume - (segment.volume ?? 1)) > 1e-3) commands.push(['volume', id, String(volume)])
  const opacity = number('#segOpacity', segment.opacity ?? 1)
  if (Math.abs(opacity - (segment.opacity ?? 1)) > 1e-3) commands.push(['opacity', id, String(opacity)])
  const shift = number('#segShift', 0)
  if (Math.abs(shift) > 1e-3) commands.push(['shift', id, `${shift > 0 ? '+' : ''}${shift}s`])
  const trimStart = number('#segTrimStart', 0)
  const trimDuration = number('#segTrimDuration', segment.duration_us / 1e6)
  if (trimStart > 0 || Math.abs(trimDuration - segment.duration_us / 1e6) > 0.05) {
    commands.push(['trim', id, String(trimStart), String(trimDuration)])
  }
  if (segment.type === 'text') {
    const styleArgs = []
    const fontSize = Number($v('#segFontSize').value)
    if (Number.isFinite(fontSize) && fontSize > 0) styleArgs.push('--font-size', String(fontSize))
    const align = $v('#segAlign').value
    if (align !== '') styleArgs.push('--align', align)
    for (const [selector, flag] of [
      ['#segX', '--x'],
      ['#segY', '--y'],
      ['#segBorderWidth', '--border-width'],
    ]) {
      const value = $v(selector).value.trim()
      if (value !== '') styleArgs.push(flag, value)
    }
    if ($v('#segColorOn').checked) styleArgs.push('--color', $v('#segColor').value)
    if ($v('#segBorderColorOn').checked) {
      styleArgs.push('--border-color', $v('#segBorderColor').value)
    }
    const shadow = $v('#segShadow').value
    if (shadow === 'on') styleArgs.push('--shadow')
    if (shadow === 'off') styleArgs.push('--no-shadow')
    if (styleArgs.length) commands.push(['text-style', id, ...styleArgs])
    const intro = $v('#segTextIntro').value
    if (intro) commands.push(['text-anim', id, '--intro', intro])
  }
  const transition = $v('#segTransition').value
  if (transition) commands.push(['transition', id, transition])
  const mask = $v('#segMask').value
  if (mask) commands.push(['mask', id, mask])

  if (!commands.length) {
    vSet('#segmentEditorStatus', 'تغییری برای اعمال نیست.')
    return
  }
  vSet('#segmentEditorStatus', 'در حال اعمال…')
  try {
    for (const args of commands) {
      await api('POST', `/api/video/projects/${videoState.projectId}/draft/command`, { args })
    }
    vSet('#segmentEditorStatus', `${commands.length} تغییر اعمال شد.`)
    await reloadDraft()
    openSegmentEditor(id)
    toast('تایم‌لاین به‌روز شد', 'ok')
  } catch (error) {
    vSet('#segmentEditorStatus', '')
    showError(error)
  }
}

async function removeSelectedSegment() {
  const segment = selectedSegment()
  if (!segment) return
  if (!confirm('این قطعه از تایم‌لاین حذف شود؟')) return
  try {
    await draftCommand(['remove', segment.id])
    videoState.selectedSegmentId = null
    $v('#segmentEditor').classList.add('hidden')
    toast('قطعه حذف شد', 'ok')
  } catch (error) {
    showError(error)
  }
}

async function duplicateSelectedSegment() {
  const segment = selectedSegment()
  if (!segment) return
  try {
    await draftCommand(['duplicate', segment.id])
    toast('قطعه تکرار شد', 'ok')
  } catch (error) {
    showError(error)
  }
}

/* ---------- render ---------- */

const seekVideo = (video, time) =>
  new Promise((resolve) => {
    const target = Math.min(Math.max(0, time), Math.max(0, (video.duration || time) - 0.05))
    if (Math.abs(video.currentTime - target) < 0.001 && video.readyState >= 2) {
      resolve()
      return
    }
    const done = () => {
      video.removeEventListener('seeked', done)
      resolve()
    }
    video.addEventListener('seeked', done)
    video.currentTime = target
  })

function wrapText(ctx, text, maxWidth) {
  const words = String(text).split(/\s+/)
  const lines = []
  let current = ''
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (ctx.measureText(candidate).width > maxWidth && current) {
      lines.push(current)
      current = word
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)
  return lines.slice(0, 3)
}

function roundRect(ctx, x, y, width, height, radius) {
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + width, y, x + width, y + height, radius)
  ctx.arcTo(x + width, y + height, x, y + height, radius)
  ctx.arcTo(x, y + height, x, y, radius)
  ctx.arcTo(x, y, x + width, y, radius)
  ctx.closePath()
}

function drawSubtitle(ctx, time, width, height) {
  const cue = cueAt(time)
  if (!cue) return
  const fontSize = Math.max(16, Math.round(width / 24))
  ctx.save()
  ctx.font = `600 ${fontSize}px ${videoState.captionFont ?? 'Vazirmatn'}, system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.direction = 'rtl'
  const maxWidth = width * 0.88
  const lines = wrapText(ctx, cue.text, maxWidth)
  const lineHeight = fontSize * 1.45
  const blockHeight = lines.length * lineHeight
  const bottom = height - Math.round(height * 0.06)
  const top = bottom - blockHeight
  ctx.fillStyle = 'rgba(0,0,0,0.55)'
  roundRect(ctx, width / 2 - maxWidth / 2 - 10, top - 8, maxWidth + 20, blockHeight + 16, 12)
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  lines.forEach((line, index) => {
    ctx.fillText(line, width / 2, top + lineHeight * (index + 0.5))
  })
  ctx.restore()
}

async function renderVideo() {
  if (videoState.rendering) return
  const project = videoState.project
  if (!project?.media?.video) return toast('اول ویدیو را وارد کنید', 'bad')
  const targetHeight = Number($v('#renderQuality').value) || 720
  const fps = 30
  const source = $v('#videoPreview')
  const sourceWidth = project.media.video.width ?? source.videoWidth
  const sourceHeight = project.media.video.height ?? source.videoHeight
  if (!sourceWidth || !sourceHeight) return toast('ابعاد ویدیو مشخص نیست', 'bad')
  const scale = Math.min(1, targetHeight / sourceHeight)
  const width = Math.max(2, Math.round((sourceWidth * scale) / 2) * 2)
  const height = Math.max(2, Math.round((sourceHeight * scale) / 2) * 2)
  const duration = Number(project.media.video.duration) || source.duration
  if (!duration) return toast('طول ویدیو مشخص نیست', 'bad')

  const burn = $v('#burnSubtitles').checked
  if (burn && !videoState.cues.length && videoState.srt) videoState.cues = parseSrt(videoState.srt)
  if (burn && !videoState.cues.length) return toast('برای سوزاندن زیرنویس، اول زیرنویس را ذخیره کنید', 'bad')

  const bitrate = Number($v('#renderBitrate').value) || 6_000_000
  const support = await VideoEncoder.isConfigSupported({
    codec: 'avc1.4d0028',
    width,
    height,
    bitrate,
    framerate: fps,
  }).catch(() => ({ supported: false }))
  if (!support.supported) return toast('این مرورگر کدک H.264 را پشتیبانی نمی‌کند', 'bad')

  videoState.rendering = true
  videoState.renderAbort = false
  const button = $v('#renderVideo')
  button.disabled = true
  vShow('#cancelRender', true)
  vShow('#renderOutput', false)
  vSet('#renderStatus', 'آماده‌سازی…')

  try {
    await document.fonts.load(`600 24px ${videoState.captionFont ?? 'Vazirmatn'}`).catch(() => {})
    // The visible preview element is used on purpose: a detached video never
    // presents frames, so requestVideoFrameCallback would stop firing.
    const video = source
    if (!video.getAttribute('src')) video.src = project.media.video.url
    video.muted = true
    video.playsInline = true
    if (video.readyState < 1) {
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve
        video.onerror = () => reject(new Error('ویدیو بارگذاری نشد'))
      })
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { alpha: false })

    const totalFrames = Math.max(1, Math.floor(duration * fps))
    const started = performance.now()

    // One encoding pass. Playback capture is much faster but the WebView only
    // presents a few frames when the video is not fully on screen, so a pass
    // that did not cover the timeline is discarded and redone frame-exactly.
    const runPass = async (mode) => {
      const chunks = []
      let totalBytes = 0
      let encoded = 0
      const encoder = new VideoEncoder({
        output: (chunk) => {
          const bytes = new Uint8Array(chunk.byteLength)
          chunk.copyTo(bytes)
          chunks.push(bytes)
          totalBytes += bytes.length
        },
        error: (error) => console.error('encoder', error),
      })
      encoder.configure({
        codec: 'avc1.4d0028',
        width,
        height,
        bitrate,
        framerate: fps,
        avc: { format: 'annexb' },
      })
      const encodeFrame = (time) => {
        ctx.drawImage(video, 0, 0, width, height)
        if (burn) drawSubtitle(ctx, time, width, height)
        const frame = new VideoFrame(canvas, {
          timestamp: Math.round(time * 1e6),
          duration: Math.round(1e6 / fps),
        })
        encoder.encode(frame, { keyFrame: encoded % (fps * 2) === 0 })
        frame.close()
        encoded += 1
        if (encoded % 3 === 0) {
          const ratio = Math.min(1, time / duration)
          vSetProgress('#renderProgress', ratio)
          const elapsed = (performance.now() - started) / 1000
          vSet(
            '#renderStatus',
            `${mode === 'seek' ? 'کدگذاری دقیق' : 'کدگذاری'} ${Math.round(ratio * 100)}٪ · ${encoded} فریم · ${(encoded / Math.max(0.001, elapsed)).toFixed(1)} fps`,
          )
        }
      }
      const drainQueue = async () => {
        if (encoder.encodeQueueSize > 6) {
          await new Promise((resolve) => {
            const check = () => (encoder.encodeQueueSize <= 3 ? resolve() : setTimeout(check, 4))
            check()
          })
        }
      }

      if (mode === 'playback') {
        video.scrollIntoView({ block: 'center' })
        await new Promise((resolve) => setTimeout(resolve, 250))
        video.muted = true
        video.currentTime = 0
        await video.play().catch(() => {})
        await new Promise((resolve) => {
          let stopped = false
          const stop = () => {
            if (stopped) return
            stopped = true
            video.pause()
            resolve()
          }
          const onFrame = (_now, meta) => {
            if (stopped) return
            if (videoState.renderAbort || video.ended) {
              stop()
              return
            }
            if (!encoder.encodeQueueSize || encoder.encodeQueueSize <= 6) {
              encodeFrame(Math.max(0, meta.mediaTime))
            }
            video.requestVideoFrameCallback(onFrame)
          }
          video.addEventListener('ended', stop, { once: true })
          video.requestVideoFrameCallback(onFrame)
        })
      } else {
        video.pause()
        for (let index = 0; index < totalFrames; index += 1) {
          if (videoState.renderAbort) break
          const time = index / fps
          await seekVideo(video, time)
          encodeFrame(time)
          await drainQueue()
        }
      }
      await drainQueue()
      await encoder.flush()
      encoder.close()
      return { chunks, totalBytes, encoded }
    }

    let pass = { chunks: [], totalBytes: 0, encoded: 0 }
    if (typeof video.requestVideoFrameCallback === 'function') {
      pass = await runPass('playback')
    }
    if (!videoState.renderAbort && pass.encoded < totalFrames * 0.9) {
      vSet('#renderStatus', 'پخش فریم‌ها را کامل نداد؛ کدگذاری دقیق…')
      pass = await runPass('seek')
    }
    if (videoState.renderAbort) {
      vSet('#renderStatus', 'رندر متوقف شد')
      return
    }
    const { chunks, totalBytes } = pass

    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    vSet('#renderStatus', 'ادغام با صدا و ساخت MP4…')
    const response = await fetch(
      `/api/video/projects/${videoState.projectId}/render?fps=${fps}`,
      { method: 'POST', body: merged },
    )
    const json = await response.json()
    if (!response.ok || json.ok === false) throw new Error(json?.error?.message ?? 'رندر ناموفق بود')
    const render = json.render
    vSet('#renderStatus', `MP4 آماده شد · ${formatSize(render.bytes)} · ${formatClock(render.duration)}`)
    const output = $v('#renderOutput')
    output.src = `${render.url}?t=${Date.now()}`
    vShow('#renderOutput', true)
    output.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    toast('رندر کامل شد', 'ok')
    vSetProgress('#renderProgress', 1)
  } catch (error) {
    vSet('#renderStatus', '')
    showError(error)
  } finally {
    videoState.rendering = false
    button.disabled = false
    vShow('#cancelRender', false)
    const preview = $v('#videoPreview')
    try {
      preview.pause()
      preview.currentTime = 0
      preview.muted = false
    } catch {
      // a preview without a loaded source needs no cleanup
    }
  }
}

/* ---------- wiring ---------- */

function bindVideoTab() {
  $v('#videoProjectSelect').addEventListener('change', (event) => {
    selectProject(event.target.value).catch(showError)
  })
  $v('#videoNewProject').addEventListener('click', async () => {
    const name = prompt('نام پروژهٔ جدید:', 'پروژهٔ من')
    if (!name) return
    try {
      const response = await api('POST', '/api/video/projects', { name })
      await refreshProjects(response.project.id)
      toast('پروژه ساخته شد', 'ok')
    } catch (error) {
      showError(error)
    }
  })
  $v('#videoDeleteProject').addEventListener('click', async () => {
    if (!videoState.projectId) return
    if (!confirm('این پروژه و همهٔ فایل‌هایش حذف شود؟')) return
    try {
      await api('DELETE', `/api/video/projects/${videoState.projectId}`)
      videoState.projectId = null
      await refreshProjects()
      toast('پروژه حذف شد', 'ok')
    } catch (error) {
      showError(error)
    }
  })
  $v('#videoFileInput').addEventListener('change', async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      await uploadMedia('video', file, { progress: '#importProgress', status: '#importStatus' })
      toast('ویدیو ذخیره شد', 'ok')
    } catch (error) {
      showError(error)
    } finally {
      event.target.value = ''
    }
  })
  $v('#videoAudioFile').addEventListener('change', async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      await uploadMedia('audio', file, { progress: '#audioProgress', status: '#audioStatus' })
      const player = $v('#generatedAudio')
      player.src = `${videoState.project.media.audio.url}?t=${Date.now()}`
      player.classList.remove('hidden')
    } catch (error) {
      showError(error)
    } finally {
      event.target.value = ''
    }
  })
  $v('#importYoutube').addEventListener('click', () => importYoutube())
  let youtubeFormatsTimer = null
  const scheduleYoutubeFormats = () => {
    clearTimeout(youtubeFormatsTimer)
    youtubeFormatsTimer = setTimeout(() => loadYoutubeFormats(), 700)
  }
  $v('#saveYoutubeCookies').addEventListener('click', () =>
    saveYoutubeCookies($v('#youtubeCookiesText').value),
  )
  $v('#clearYoutubeCookies').addEventListener('click', async () => {
    try {
      await api('DELETE', '/api/video/youtube/cookies')
      $v('#youtubeCookiesText').value = ''
      await refreshYoutubeCookies()
      toast('کوکی‌ها حذف شدند', 'ok')
    } catch (error) {
      showError(error)
    }
  })
  $v('#youtubeCookiesFile').addEventListener('change', async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    const text = await file.text()
    $v('#youtubeCookiesText').value = text
    await saveYoutubeCookies(text)
    event.target.value = ''
  })
  $v('#youtubeUrl').addEventListener('input', scheduleYoutubeFormats)
  $v('#youtubeUrl').addEventListener('change', scheduleYoutubeFormats)
  $v('#videoSrtFile').addEventListener('change', async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    const text = await file.text()
    $v('#videoSrtText').value = text
    try {
      await saveSubtitles(text)
    } catch (error) {
      showError(error)
    }
  })
  $v('#saveSrt').addEventListener('click', async () => {
    try {
      await saveSubtitles($v('#videoSrtText').value)
    } catch (error) {
      showError(error)
    }
  })
  $v('#translateSrt').addEventListener('click', () => translateSubtitles())
  $v('#generateAudio').addEventListener('click', () => generateAudio())
  $v('#buildDraft').addEventListener('click', () => buildDraft())
  $v('#reloadDraft').addEventListener('click', () => reloadDraft().catch(showError))
  $v('#renderFont').addEventListener('change', async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      const face = new FontFace('AwaCaptionFont', await file.arrayBuffer())
      await face.load()
      document.fonts.add(face)
      videoState.captionFont = 'AwaCaptionFont'
      vSet('#renderFontStatus', `فونت «${file.name}» برای زیرنویس سوخته فعال شد.`)
      toast('فونت بارگذاری شد', 'ok')
    } catch (error) {
      showError(error)
    } finally {
      event.target.value = ''
    }
  })
  $v('#segApply').addEventListener('click', () => applySegmentEditor())
  $v('#segDelete').addEventListener('click', () => removeSelectedSegment())
  $v('#segDuplicate').addEventListener('click', () => duplicateSelectedSegment())
  $v('#renderVideo').addEventListener('click', () => renderVideo())
  $v('#cancelRender').addEventListener('click', () => {
    videoState.renderAbort = true
  })
  $v('#timelineList').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-op]')
    if (!button) {
      const row = event.target.closest('.timeline-row')
      if (row) openSegmentEditor(row.dataset.id)
      return
    }
    const { op, id } = button.dataset
    try {
      if (op === 'volume') await draftCommand(['volume', id, '0.3'])
      else if (op === 'speed') await draftCommand(['speed', id, '1.25'])
      else if (op === 'remove') await draftCommand(['remove', id])
      toast('تایم‌لاین به‌روز شد', 'ok')
    } catch (error) {
      showError(error)
    }
  })
}

window.loadVideoTab = async function loadVideoTab() {
  checkVideoTools()
  refreshYoutubeCookies()
  await refreshProjects()
  const project = videoState.project
  if (project?.media?.subtitles) {
    try {
      const srt = await fetch(project.media.subtitles.url).then((response) => response.text())
      videoState.srt = srt
      videoState.cues = parseSrt(srt)
      $v('#videoSrtText').value = srt
    } catch {
      // an unreadable subtitle file is not fatal
    }
  }
  await reloadDraft()
}

document.addEventListener('DOMContentLoaded', bindVideoTab)
