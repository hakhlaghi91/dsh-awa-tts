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
  pps: 30,
  playhead: 0,
  waveform: undefined,
  drag: null,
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
  videoState.waveform = undefined
  videoState.playhead = 0
  videoState.selectedSegmentId = null
  renderProject()
  reloadDraft().catch(() => {})
  loadWaveform().then(() => renderTimeline(videoState.segments))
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
  updateRenderEstimate()
  renderAssets()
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

/* ---------- extra media assets ---------- */

function renderAssets() {
  const container = $v('#assetList')
  const assets = videoState.project?.assets ?? []
  if (!assets.length) {
    container.innerHTML = '<p class="muted small">رسانهٔ اضافی‌ای نیست.</p>'
    return
  }
  const kindLabel = { audio: 'صدا', video: 'ویدیو', image: 'عکس' }
  container.innerHTML = assets
    .map(
      (asset) => `
      <div class="asset-row" data-id="${escapeHtml(asset.id)}">
        <div class="asset-info">
          <b>${escapeHtml(asset.originalName ?? asset.file)}</b>
          <span class="muted small">${kindLabel[asset.kind] ?? asset.kind} · ${formatSize(asset.bytes)}${asset.duration ? ` · ${formatClock(asset.duration)}` : ''}</span>
        </div>
        <div class="asset-actions">
          <button class="btn small" data-asset-op="add" data-id="${escapeHtml(asset.id)}" type="button">افزودن به تایم‌لاین</button>
          <button class="btn small danger" data-asset-op="delete" data-id="${escapeHtml(asset.id)}" type="button">حذف</button>
        </div>
      </div>`,
    )
    .join('')
}

async function uploadAsset(file) {
  if (!videoState.projectId) throw new Error('اول یک پروژه بسازید')
  const kind = file.type.startsWith('audio')
    ? 'audio'
    : file.type.startsWith('image')
      ? 'image'
      : 'video'
  vSetProgress('#assetProgress', 0.01)
  const response = await uploadFile(
    `/api/video/projects/${videoState.projectId}/assets/${kind}?filename=${encodeURIComponent(file.name)}`,
    file,
    (ratio) => vSetProgress('#assetProgress', ratio),
  )
  vSetProgress('#assetProgress', 0)
  videoState.project.assets = response.assets ?? []
  renderAssets()
  vSet('#assetStatus', `${file.name} ذخیره شد`)
}

/* ---------- timeline ---------- */

const TRACK_COLORS = { video: 'video', audio: 'audio', text: 'text' }
const KIND_LABEL = { video: 'ویدیو', audio: 'صدا', text: 'متن' }

const timelineDuration = () => {
  const fromSegments = Math.max(
    0,
    ...videoState.segments.map((segment) => (segment.start_us + segment.duration_us) / 1e6),
  )
  return Math.max(fromSegments, Number(videoState.project?.media?.video?.duration) || 0, 1)
}

const timelineWidth = () => Math.max(320, timelineDuration() * videoState.pps)

/** Adaptive ruler ticks: a label every ~70px. */
function renderRuler() {
  const ruler = $v('#timelineRuler')
  const width = timelineWidth()
  const duration = timelineDuration()
  ruler.style.width = `${width}px`
  $v('#timelineInner').style.width = `${width}px`
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]
  const step = steps.find((value) => value * videoState.pps >= 64) ?? 600
  const ticks = []
  for (let time = 0; time <= duration + step; time += step) {
    const label = step < 1 ? `${time.toFixed(1)}s` : formatClock(time)
    ticks.push(
      `<span class="ruler-tick" style="inset-inline-start:${time * videoState.pps}px"><i></i>${label}</span>`,
    )
  }
  ruler.innerHTML = ticks.join('')
}

/** Decode the project audio once and cache min/max peaks. */
async function loadWaveform() {
  if (videoState.waveform !== undefined) return videoState.waveform
  const audio = videoState.project?.media?.audio
  if (!audio) {
    videoState.waveform = null
    return null
  }
  try {
    const bytes = await fetch(audio.url).then((response) => response.arrayBuffer())
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    const context = new AudioCtx()
    const decoded = await context.decodeAudioData(bytes)
    const channel = decoded.getChannelData(0)
    const bins = 600
    const peak = new Float32Array(bins)
    const step = Math.max(1, Math.floor(channel.length / bins))
    for (let bin = 0; bin < bins; bin += 1) {
      let max = 0
      for (let i = bin * step; i < Math.min(channel.length, (bin + 1) * step); i += 16) {
        const value = Math.abs(channel[i])
        if (value > max) max = value
      }
      peak[bin] = max
    }
    context.close?.()
    videoState.waveform = { peaks: peak, duration: decoded.duration }
  } catch {
    videoState.waveform = null
  }
  return videoState.waveform
}

function paintWaveform(canvas, startSeconds, durationSeconds) {
  const wave = videoState.waveform
  const ctx = canvas.getContext('2d')
  const width = canvas.width
  const height = canvas.height
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = 'rgba(110, 231, 160, 0.75)'
  for (let x = 0; x < width; x += 1) {
    const time = startSeconds + (x / width) * durationSeconds
    if (!wave || time > wave.duration) continue
    const index = Math.min(wave.peaks.length - 1, Math.floor((time / wave.duration) * wave.peaks.length))
    const amplitude = wave.peaks[index] ?? 0
    const bar = Math.max(1, amplitude * height)
    ctx.fillRect(x, (height - bar) / 2, 1, bar)
  }
}

/**
 * Pack segments into as few horizontal lanes as possible: a segment goes into
 * the first lane whose last segment already ended, otherwise a new lane opens.
 */
function packLanes(items) {
  const lanes = []
  const sorted = [...items].sort((a, b) => a.start - b.start || a.end - b.end)
  for (const item of sorted) {
    const lane = lanes.find((candidate) => candidate.end <= item.start + 1e-6)
    if (lane) {
      lane.items.push(item)
      lane.end = Math.max(lane.end, item.end)
    } else {
      lanes.push({ end: item.end, items: [item] })
    }
  }
  return lanes.map((lane) => lane.items)
}

function renderTimeline(segments) {
  const container = $v('#timelineList')
  const width = timelineWidth()
  container.style.width = `${width}px`
  renderRuler()
  $v('#timelineMeta').textContent = `${formatClock(timelineDuration())} · ${videoState.segments.length} قطعه · ${Math.round(videoState.pps)} px/s`
  if (!segments?.length) {
    container.innerHTML = '<p class="muted small timeline-empty">تایم‌لاینی ساخته نشده است. «ساخت / به‌روزرسانی درفت» را بزنید.</p>'
    updatePlayhead()
    return
  }

  const normalized = segments.map((segment) => ({
    ...segment,
    start: segment.start_us / 1e6,
    end: (segment.start_us + segment.duration_us) / 1e6,
  }))
  const order = ['video', 'audio', 'text']
  const types = [...new Set(normalized.map((segment) => segment.type))].sort(
    (a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99),
  )

  const rows = []
  for (const type of types) {
    const lanes = packLanes(normalized.filter((segment) => segment.type === type))
    lanes.forEach((lane, laneIndex) => rows.push({ type, laneIndex, laneCount: lanes.length, items: lane }))
  }

  container.innerHTML = rows
    .map((row) => {
      const kind = TRACK_COLORS[row.type] ?? 'video'
      const laneTag = row.laneCount > 1 ? ` · ردیف ${row.laneIndex + 1}` : ''
      const blocks = row.items
        .map((segment) => {
          const left = segment.start * videoState.pps
          const blockWidth = Math.max(14, (segment.end - segment.start) * videoState.pps)
          const selected = segment.id === videoState.selectedSegmentId
          return `<div class="timeline-block ${kind}${selected ? ' selected' : ''}" data-id="${escapeHtml(segment.id)}" style="left:${left}px;width:${blockWidth}px" title="${escapeHtml(String(segment.label ?? ''))}">
            <span class="trim-handle start" data-trim="start"></span>
            <span class="block-label">${escapeHtml(String(segment.label ?? '').slice(0, 60))}</span>
            <canvas class="block-canvas" width="${Math.max(1, Math.round(blockWidth))}" height="34"></canvas>
            <span class="trim-handle end" data-trim="end"></span>
          </div>`
        })
        .join('')
      return `
        <div class="timeline-row" data-type="${escapeHtml(row.type)}" data-lane="${row.laneIndex}">
          <div class="timeline-row-head ${kind}">
            <span class="track-chip">${escapeHtml(KIND_LABEL[row.type] ?? row.type)}${laneTag}</span>
            <span class="timeline-time">${row.items.length} قطعه</span>
          </div>
          <div class="timeline-track" style="width:${width}px">
            <span class="lane-icon ${kind}" title="${escapeHtml(KIND_LABEL[row.type] ?? row.type)}">${row.type === 'audio' ? '🎵' : row.type === 'text' ? '💬' : '🎬'}</span>
            ${blocks}
          </div>
        </div>`
    })
    .join('')

  if (videoState.waveform) {
    for (const row of rows) {
      if (row.type !== 'audio') continue
      for (const segment of row.items) {
        const block = container.querySelector(`.timeline-block[data-id="${segment.id}"] canvas`)
        if (block) paintWaveform(block, segment.start, segment.end - segment.start)
      }
    }
  }
  updatePlayhead()
}

/* ---------- playhead / zoom / transport ---------- */

function updatePlayhead() {
  const left = videoState.playhead * videoState.pps
  const playhead = $v('#playhead')
  if (playhead) playhead.style.left = `${left}px`
  vSet('#playheadTime', `${Math.floor(videoState.playhead / 60)}:${(videoState.playhead % 60).toFixed(1).padStart(4, '0')}`)
  const duration = timelineDuration()
  vSet('#videoDuration', `${Math.floor(duration / 60)}:${(duration % 60).toFixed(1).padStart(4, '0')}`)
}

function seekTo(seconds) {
  const duration = timelineDuration()
  videoState.playhead = Math.min(Math.max(0, seconds), duration)
  const preview = $v('#videoPreview')
  if (preview && Number.isFinite(preview.duration)) {
    preview.currentTime = Math.min(videoState.playhead, preview.duration || 0)
  }
  updatePlayhead()
}

function zoomToSlider(pps) {
  const min = 6
  const max = 120
  return Math.round((Math.log(pps / min) / Math.log(max / min)) * 100)
}

function sliderToZoom(value) {
  const min = 6
  const max = 120
  return min * (max / min) ** (Number(value) / 100)
}

function applyZoom(value) {
  videoState.pps = sliderToZoom(value)
  renderTimeline(videoState.segments)
}

/* ---------- pinch to zoom ---------- */

function setupTimelinePinch() {
  const scroll = $v('#timelineScroll')
  const inner = $v('#timelineInner')
  const MIN = 6
  const MAX = 120
  let pinch = null

  const spread = (touches) =>
    Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)

  const start = (event) => {
    if (event.touches.length !== 2) return
    const rect = scroll.getBoundingClientRect()
    const centerX = (event.touches[0].clientX + event.touches[1].clientX) / 2
    pinch = {
      startDistance: Math.max(1, spread(event.touches)),
      startPps: videoState.pps,
      pps: videoState.pps,
      anchorTime: (centerX - rect.left + scroll.scrollLeft) / videoState.pps,
      anchorScreenX: centerX - rect.left,
    }
    videoState.pinching = true
    inner.style.transformOrigin = '0 0'
    videoState.suppressClick = Date.now() + 800
  }

  const move = (event) => {
    if (!pinch || event.touches.length !== 2) return
    event.preventDefault()
    const factor = spread(event.touches) / pinch.startDistance
    const pps = Math.min(MAX, Math.max(MIN, pinch.startPps * factor))
    pinch.pps = pps
    inner.style.transform = `scale(${(pps / pinch.startPps).toFixed(4)})`
  }

  const end = () => {
    if (!pinch) return
    const pps = pinch.pps
    inner.style.transform = ''
    videoState.pps = pps
    $v('#timelineZoom').value = String(zoomToSlider(pps))
    renderTimeline(videoState.segments)
    scroll.scrollLeft = Math.max(0, pinch.anchorTime * pps - pinch.anchorScreenX)
    pinch = null
    videoState.pinching = false
    videoState.suppressClick = Date.now() + 400
  }

  scroll.addEventListener('touchstart', start, { passive: true })
  scroll.addEventListener('touchmove', move, { passive: false })
  scroll.addEventListener('touchend', end, { passive: true })
  scroll.addEventListener('touchcancel', end, { passive: true })

  // desktop convenience: ctrl + wheel zooms around the cursor
  scroll.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      const rect = scroll.getBoundingClientRect()
      const centerX = event.clientX - rect.left
      const anchorTime = (centerX + scroll.scrollLeft) / videoState.pps
      const pps = Math.min(MAX, Math.max(MIN, videoState.pps * Math.exp(-event.deltaY * 0.002)))
      videoState.pps = pps
      $v('#timelineZoom').value = String(zoomToSlider(pps))
      renderTimeline(videoState.segments)
      scroll.scrollLeft = Math.max(0, anchorTime * pps - centerX)
    },
    { passive: false },
  )
}

/* ---------- timeline drag / trim ---------- */

function beginTimelineDrag(event) {
  if (videoState.pinching) return
  const block = event.target.closest('.timeline-block')
  if (!block) {
    const track = event.target.closest('.timeline-track')
    if (track) {
      const rect = track.getBoundingClientRect()
      seekTo((event.clientX - rect.left) / videoState.pps)
    }
    return
  }
  event.preventDefault()
  const handle = event.target.closest('.trim-handle')
  const id = block.dataset.id
  const segment = videoState.segments.find((item) => item.id === id)
  if (!segment) return
  const state = {
    id,
    mode: handle ? `trim-${handle.dataset.trim}` : 'move',
    startX: event.clientX,
    startLeft: (segment.start_us / 1e6) * videoState.pps,
    startWidth: Math.max(14, (segment.duration_us / 1e6) * videoState.pps),
    moved: false,
  }
  videoState.drag = state
  block.classList.add('dragging')
  const onMove = (moveEvent) => {
    if (videoState.pinching) return
    const delta = moveEvent.clientX - state.startX
    if (Math.abs(delta) > 3) state.moved = true
    if (state.mode === 'move') {
      block.style.left = `${Math.max(0, state.startLeft + delta)}px`
    } else if (state.mode === 'trim-end') {
      block.style.width = `${Math.max(14, state.startWidth + delta)}px`
    } else {
      const width = Math.max(14, state.startWidth - delta)
      block.style.width = `${width}px`
      block.style.left = `${Math.max(0, state.startLeft + (state.startWidth - width))}px`
    }
  }
  const onUp = async (upEvent) => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    if (videoState.pinching) return
    block.classList.remove('dragging')
    videoState.drag = null
    const deltaSeconds = (upEvent.clientX - state.startX) / videoState.pps
    if (!state.moved) {
      openSegmentEditor(id)
      return
    }
    videoState.suppressClick = Date.now() + 400
    const rounded = Math.round(deltaSeconds * 10) / 10
    try {
      if (state.mode === 'move') {
        await draftCommand(['shift', id, `${rounded >= 0 ? '+' : ''}${rounded}s`])
      } else if (state.mode === 'trim-end') {
        const duration = Math.max(0.2, segment.duration_us / 1e6 + rounded)
        await draftCommand(['trim', id, '0', duration.toFixed(2)])
      } else {
        const duration = Math.max(0.2, segment.duration_us / 1e6 - rounded)
        await draftCommand(['shift', id, `${rounded >= 0 ? '+' : ''}${rounded}s`])
        await draftCommand(['trim', id, '0', duration.toFixed(2)])
      }
      toast('تایم‌لاین به‌روز شد', 'ok')
    } catch (error) {
      showError(error)
      await reloadDraft()
    }
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

async function buildDraft() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  const button = $v('#buildDraft')
  button.disabled = true
  vSet('#draftStatus', 'در حال ساخت درفت با capcut-cli…')
  try {
    const response = await api('POST', `/api/video/projects/${videoState.projectId}/draft`, {
      originalVolume: Number($v('#originalVolume').value || 0) / 100,
      audioStart: Number($v('#audioStart').value || 0) || 0,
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

async function videoAction(action, payload = {}) {
  if (!videoState.projectId) throw new Error('اول یک پروژه بسازید')
  const response = await api('POST', `/api/video/projects/${videoState.projectId}/action`, {
    action,
    ...payload,
  })
  return response
}

async function refreshHistory() {
  const container = $v('#historyList')
  if (!container) return
  try {
    const response = await videoAction('history')
    const history = response.result ?? { position: 0, entries: [] }
    container.innerHTML = (history.entries ?? [])
      .map(
        (entry, index) =>
          `<div class="history-row${index === history.position ? ' current' : ''}">
             <span>${escapeHtml(entry.label)}</span>
             <span class="muted small">${escapeHtml(new Date(entry.at).toLocaleTimeString('fa-IR'))}</span>
           </div>`,
      )
      .join('') || '<p class="muted small">تاریخچه‌ای نیست.</p>'
    vSet('#historyStatus', `موقعیت ${history.position} از ${Math.max(0, (history.entries ?? []).length - 1)}`)
  } catch (error) {
    vSet('#historyStatus', error.message)
  }
}

async function travelHistory(direction) {
  try {
    await videoAction(direction)
    await reloadDraft()
    await refreshHistory()
    toast(direction === 'undo' ? 'واگرد انجام شد' : 'دوباره انجام شد', 'ok')
  } catch (error) {
    showError(error)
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
  $v('#segFadeIn').value = ''
  $v('#segFadeOut').value = ''
  $v('#segKeyframeProperty').value = ''
  $v('#segKeyframeTime').value = ''
  $v('#segKeyframeValue').value = ''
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
  const fadeIn = Number($v('#segFadeIn').value) || 0
  const fadeOut = Number($v('#segFadeOut').value) || 0
  if (fadeIn > 0 || fadeOut > 0) {
    commands.push([
      'audio-fade',
      id,
      ...(fadeIn > 0 ? ['--in', String(fadeIn)] : []),
      ...(fadeOut > 0 ? ['--fade-out', String(fadeOut)] : []),
    ])
  }
  const keyframeProperty = $v('#segKeyframeProperty').value
  if (keyframeProperty) {
    commands.push([
      'keyframe',
      id,
      keyframeProperty,
      String(Number($v('#segKeyframeTime').value) || 0),
      String(Number($v('#segKeyframeValue').value) || 0),
    ])
  }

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

/** Sensible H.264 bitrate for a resolution, or the explicit choice. */
function chosenBitrate(height, fps = 30) {
  const explicit = Number($v('#renderBitrate').value)
  if (explicit > 0) return explicit
  const table = [
    [480, 1_200_000],
    [720, 3_000_000],
    [1080, 5_500_000],
    [1440, 9_000_000],
    [Infinity, 14_000_000],
  ]
  const [, base] = table.find(([max]) => height <= max)
  return Math.round(base * Math.min(1.5, Math.max(0.6, fps / 30)))
}

function updateRenderEstimate() {
  const node = $v('#renderEstimate')
  if (!node) return
  const project = videoState.project
  const duration = Number(project?.media?.video?.duration ?? 0)
  const sourceHeight = Number(project?.media?.video?.height ?? 0)
  const targetHeight = Number($v('#renderQuality').value) || 720
  const fps = Number($v('#renderFps')?.value) || 30
  if (!duration || !sourceHeight) {
    node.textContent = ''
    return
  }
  const height = Math.min(sourceHeight, targetHeight)
  const bitrate = chosenBitrate(height, fps)
  const videoBytes = (bitrate / 8) * duration
  const audioBytes = (192_000 / 8) * duration
  node.textContent = `حجم تقریبی خروجی: ${formatSize(videoBytes + audioBytes)} · ${(bitrate / 1e6).toFixed(1)} Mbps · ${Math.round(height)}p`
}

/* ---------- auto subtitles ---------- */

/** Split an SRT into editable rows keeping the timestamp text. */
function parseSrtRows(srt) {
  const rows = []
  for (const block of String(srt).trim().split(/\n\s*\n/)) {
    const lines = block.split('\n')
    const stampIndex = lines.findIndex((line) => line.includes('-->'))
    if (stampIndex < 0) continue
    const [start, end] = lines[stampIndex].split('-->').map((part) => part.trim())
    rows.push({ start, end, text: lines.slice(stampIndex + 1).join('\n').trim() })
  }
  return rows
}

async function loadSttEnginesInto(select) {
  if (!select || select.options.length) return
  const response = await api('GET', '/api/subtitles/stt-engines')
  select.innerHTML = ''
  for (const engine of response.engines) {
    const option = document.createElement('option')
    option.value = engine.id
    option.textContent = `${engine.label}${engine.available ? '' : ' (نصب نیست)'}`
    option.disabled = !engine.available
    select.append(option)
  }
  // The caption styles come from the server so every list stays in one place.
  for (const selector of ['#autoStyle', '#assStyle']) {
    const styleSelect = $v(selector)
    if (!styleSelect || !response.styles) continue
    const current = styleSelect.value
    styleSelect.innerHTML = ''
    for (const [id, style] of Object.entries(response.styles)) {
      const option = document.createElement('option')
      option.value = id
      option.textContent = style.label
      option.title = style.description
      styleSelect.append(option)
    }
    if (response.styles[current]) styleSelect.value = current
  }
}

async function applyCaptionStyle() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  const button = $v('#applyCaptionStyle')
  button.disabled = true
  vSet('#assStyleStatus', 'در حال ساخت ASS…')
  try {
    const maxSeconds = Number($v('#assMaxSeconds').value) || 0
    const maxChars = Number($v('#assMaxChars').value) || 0
    if (maxSeconds || maxChars) {
      // Re-cut first so the style is applied to the cues the user wants.
      await api('POST', '/api/subtitles/resegment', {
        projectId: videoState.projectId,
        maxSeconds,
        maxChars,
      })
    }
    const response = await api('POST', '/api/subtitles/ass', {
      projectId: videoState.projectId,
      style: $v('#assStyle').value || 'highlight',
      fontSize: Number($v('#assFontPx').value) || undefined,
      padding: Number($v('#assPadding').value) || 0,
      lineHeight: Number($v('#assLineHeight').value) || undefined,
      background: $v('#assBackground').value,
      backgroundOpacity: (Number($v('#assBackgroundOpacity').value) || 0) / 100,
      // The re-cut above already saved the cues at the requested limits;
      // style them as they are instead of cutting a second time.
      maxSeconds: 0,
      maxChars: 0,
    })
    vSet('#assStyleStatus', `ASS ساخته شد: ${response.cues} خط · استایل ${response.style}`)
    toast('استایل زیرنویس اعمال شد', 'ok')
    await selectProject(videoState.projectId)
  } catch (error) {
    vSet('#assStyleStatus', '')
    showError(error)
  } finally {
    button.disabled = false
  }
}

async function autoGenerateSubtitles() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  if (!videoState.project.media?.video && !videoState.project.media?.audio) {
    return toast('اول ویدیو یا صدا را وارد کنید', 'bad')
  }
  const button = $v('#autoGenerate')
  button.disabled = true
  vSet('#autoStatus', 'در حال تشخیص گفتار…')
  try {
    const settings = {
      style: $v('#autoStyle').value,
      fontSize: Number($v('#autoFontPx').value) || undefined,
      padding: Number($v('#autoPadding').value) || 0,
      lineHeight: Number($v('#autoLineHeight').value) || undefined,
      background: $v('#autoBackground').value,
      backgroundOpacity: (Number($v('#autoBackgroundOpacity').value) || 0) / 100,
      maxSeconds: Number($v('#autoMaxSeconds').value) || 0,
      maxChars: Number($v('#autoMaxChars').value) || 0,
    }
    const response = await api('POST', '/api/subtitles/transcribe', {
      projectId: videoState.projectId,
      engine: $v('#autoEngine').value,
      ...settings,
      save: false,
    })
    videoState.reviewSettings = settings
    openCaptionReview(response.srt, response.style)
    vSet('#autoStatus', `${response.cues} خط · ${response.seconds} ثانیه · ${response.engine}`)
  } catch (error) {
    vSet('#autoStatus', '')
    showError(error)
  } finally {
    button.disabled = false
  }
}

function openCaptionReview(srt, style) {
  const cues = parseSrtRows(srt)
  videoState.reviewCues = cues
  videoState.reviewStyle = style
  const list = $v('#captionList')
  list.innerHTML = ''
  cues.forEach((cue, index) => {
    const row = document.createElement('div')
    row.className = 'caption-row'
    const time = document.createElement('div')
    time.className = 'time'
    time.textContent = `${cue.start.slice(0, 8)} → ${cue.end.slice(0, 8)}`
    const area = document.createElement('textarea')
    area.value = cue.text
    area.dataset.index = String(index)
    row.append(time, area)
    list.append(row)
  })
  vSet('#captionSummary', `${cues.length} خط · انیمیشن ${style}`)
  $v('#captionReview').classList.remove('hidden')
}

async function saveCaptionReview() {
  const areas = [...$v('#captionList').querySelectorAll('textarea')]
  if (!areas.length) return
  const blocks = areas.map((area, index) => {
    const cue = videoState.reviewCues[Number(area.dataset.index)]
    return `${index + 1}\n${cue.start} --> ${cue.end}\n${area.value.trim()}\n`
  })
  const srt = blocks.join('\n')
  vSet('#captionStatus', 'در حال ذخیره…')
  try {
    await api('POST', `/api/video/projects/${videoState.projectId}/subtitles`, { srt })
    // The review SRT was already cut by the transcribe route and edited by
    // hand, so style it as-is instead of cutting it again.
    await api('POST', '/api/subtitles/ass', {
      projectId: videoState.projectId,
      ...(videoState.reviewSettings ?? { style: videoState.reviewStyle ?? 'classic' }),
      maxSeconds: 0,
      maxChars: 0,
    })
    $v('#captionReview').classList.add('hidden')
    vSet('#captionStatus', '')
    toast('زیرنویس ذخیره شد', 'ok')
    await selectProject(videoState.projectId)
  } catch (error) {
    vSet('#captionStatus', '')
    showError(error)
  }
}

async function compressLatestRender() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  const latest = videoState.project?.renders?.[0]
  if (!latest) return toast('هنوز رندری برای این پروژه نیست', 'bad')
  const button = $v('#compressRender')
  button.disabled = true
  setTaskProgress(true)
  vSet('#renderStatus', `در حال فشرده‌سازی ${latest.file}…`)
  try {
    const response = await api('POST', `/api/video/projects/${videoState.projectId}/compress`, {
      file: latest.file,
      codec: $v('#compressCodec').value,
    })
    const task = await pollTask(response.task.id, (current) => {
      const line = (current.log?.slice(-1)[0] ?? 'در حال کار…').slice(0, 170)
      vSet('#renderStatus', line)
      const percent = /compressing (\d+)%/.exec(line)
      if (percent) vSetProgress('#renderProgress', Number(percent[1]) / 100)
    })
    if (task.status !== 'done') throw new Error(task.error ?? 'فشرده‌سازی ناموفق بود')
    const render = task.result ?? {}
    vSet('#renderStatus', `فشرده‌سازی کامل شد · ${formatSize(render.bytes ?? 0)} · ${render.codec ?? ''}`)
    showRenderOutput(render)
    toast('فایل فشرده شد', 'ok')
    await selectProject(videoState.projectId)
  } catch (error) {
    vSet('#renderStatus', '')
    showError(error)
  } finally {
    button.disabled = false
  }
}

/** Show the bar while a background task runs; the task log is the detail. */
function setTaskProgress(active) {
  const bar = $v('#renderProgress')
  bar.classList.toggle('hidden', !active)
  bar.classList.toggle('indeterminate', active)
  if (!active) vSetProgress('#renderProgress', 1)
}

/** Show a finished render in the player with its download link. */
function showRenderOutput(render) {
  if (!render?.url) return
  const output = $v('#renderOutput')
  output.src = `${render.url}?t=${Date.now()}`
  output.classList.remove('hidden')
  const link = $v('#renderDownloadLink')
  link.href = render.url
  link.download = render.file ?? ''
  link.classList.remove('hidden')
  output.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}

async function renderHardware() {
  if (!videoState.projectId) return toast('اول یک پروژه بسازید', 'bad')
  if (!videoState.project.media?.video) return toast('اول ویدیو را وارد کنید', 'bad')
  const button = $v('#renderHardware')
  button.disabled = true
  setTaskProgress(true)
  vSet('#renderStatus', 'رندر سخت‌افزاری شروع شد…')
  try {
    const response = await api('POST', `/api/video/projects/${videoState.projectId}/render-hardware`, {
      token: $v('#hwToken').value.trim() || undefined,
      codec: $v('#renderCodec').value,
      quality: Number($v('#renderQuality').value),
      bitrate: Number($v('#renderBitrate').value) || undefined,
      fps: Number($v('#renderFps')?.value) || undefined,
      input: $v('#hwInput')?.value ?? 'file',
      burnSubtitles: $v('#burnSubtitles').checked,
    })
    const task = await pollTask(response.task.id, (current) => {
      const line = (current.log?.slice(-1)[0] ?? 'در حال کار…').slice(0, 170)
      vSet('#renderStatus', line)
      const percent = /compressing (\d+)%/.exec(line)
      if (percent) vSetProgress('#renderProgress', Number(percent[1]) / 100)
    })
    if (task.status !== 'done') throw new Error(task.error ?? 'رندر سخت‌افزاری ناموفق بود')
    const render = task.result ?? {}
    vSet('#renderStatus', `رندر سخت‌افزاری کامل شد · ${formatSize(render.bytes ?? 0)} · ${render.encoder ?? ''}`)
    showRenderOutput(render)
    toast('رندر سخت‌افزاری تمام شد', 'ok')
    await selectProject(videoState.projectId)
  } catch (error) {
    vSet('#renderStatus', '')
    showError(error)
  } finally {
    setTaskProgress(false)
    button.disabled = false
  }
}

async function renderVideo() {
  if (videoState.rendering) return
  const project = videoState.project
  if (!project?.media?.video) return toast('اول ویدیو را وارد کنید', 'bad')
  const targetHeight = Number($v('#renderQuality').value) || 720
  const fps = Math.min(60, Math.max(1, Number($v('#renderFps')?.value) || 30))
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

  const bitrate = chosenBitrate(height, fps)
  const codecChoice = $v('#renderCodec').value === 'hevc' ? 'hevc' : 'h264'
  const codecId = codecChoice === 'hevc' ? 'hvc1.1.6.L93.B0' : 'avc1.4d0028'
  const support = await VideoEncoder.isConfigSupported({
    codec: codecId,
    width,
    height,
    bitrate,
    framerate: fps,
  }).catch(() => ({ supported: false }))
  if (!support.supported) {
    return toast(
      codecChoice === 'hevc'
        ? 'این مرورگر کدک HEVC را پشتیبانی نمی‌کند؛ H.264 را انتخاب کن'
        : 'این مرورگر کدک H.264 را پشتیبانی نمی‌کند',
      'bad',
    )
  }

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
      encoder.configure(
        codecChoice === 'hevc'
          ? { codec: codecId, width, height, bitrate, framerate: fps, hevc: { format: 'annexb' } }
          : { codec: codecId, width, height, bitrate, framerate: fps, avc: { format: 'annexb' } },
      )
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
        const playing = await video.play().then(() => true).catch(() => false)
        if (playing) {
          await new Promise((resolve) => {
            let stopped = false
            let lastFrameAt = Date.now()
            // A watchdog keeps a stalled playback from hanging the render: if
            // no frame shows up for a while, the pass ends and the seek pass
            // takes over.
            const watchdog = setInterval(() => {
              if (Date.now() - lastFrameAt > 5000) stop()
            }, 1000)
            const stop = () => {
              if (stopped) return
              stopped = true
              clearInterval(watchdog)
              video.pause()
              resolve()
            }
            const onFrame = (_now, meta) => {
              if (stopped) return
              lastFrameAt = Date.now()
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
          vSet('#renderStatus', 'پخش خودکار ممکن نشد؛ کدگذاری دقیق…')
        }
      } else {
        video.pause()
        for (let index = 0; index < totalFrames; index += 1) {
          if (videoState.renderAbort) break
          const time = index / fps
          await seekVideo(video, time)
          encodeFrame(time)
          await drainQueue()
          if (index % 15 === 0) {
            const elapsed = (performance.now() - started) / 1000
            const perFrame = elapsed / Math.max(1, index + 1)
            const remaining = Math.max(0, Math.round((totalFrames - index) * perFrame))
            vSet(
              '#renderStatus',
              `کدگذاری دقیق ${Math.round((index / totalFrames) * 100)}٪ · ${index}/${totalFrames} فریم · تقریباً ${formatClock(remaining)} باقی مانده`,
            )
          }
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
      `/api/video/projects/${videoState.projectId}/render?fps=${fps}&codec=${codecChoice}`,
      { method: 'POST', body: merged },
    )
    const json = await response.json()
    if (!response.ok || json.ok === false) throw new Error(json?.error?.message ?? 'رندر ناموفق بود')
    const render = json.render
    vSet('#renderStatus', `MP4 آماده شد · ${formatSize(render.bytes)} · ${formatClock(render.duration)}`)
    showRenderOutput(render)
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
  $v('#assetFile').addEventListener('change', async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      await uploadAsset(file)
    } catch (error) {
      showError(error)
    } finally {
      event.target.value = ''
    }
  })
  $v('#assetList').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-asset-op]')
    if (!button) return
    const { assetOp, id } = button.dataset
    try {
      if (assetOp === 'add') {
        await videoAction('add-asset', {
          assetId: id,
          start: Number(videoState.playhead.toFixed(2)),
        })
        await reloadDraft()
        toast('به تایم‌لاین اضافه شد', 'ok')
      } else {
        await api('DELETE', `/api/video/projects/${videoState.projectId}/assets/${id}`)
        videoState.project.assets = (videoState.project.assets ?? []).filter((asset) => asset.id !== id)
        renderAssets()
        toast('رسانه حذف شد', 'ok')
      }
    } catch (error) {
      showError(error)
    }
  })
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
  $v('#segCancel').addEventListener('click', () => {
    videoState.selectedSegmentId = null
    $v('#segmentEditor').classList.add('hidden')
    vSet('#segmentEditorStatus', '')
    renderTimeline(videoState.segments)
  })
  $v('#segDelete').addEventListener('click', () => removeSelectedSegment())
  $v('#segDuplicate').addEventListener('click', () => duplicateSelectedSegment())
  $v('#segRestyle').addEventListener('click', async () => {
    const segment = selectedSegment()
    if (!segment || segment.type !== 'text') return toast('یک قطعهٔ متنی انتخاب کنید', 'bad')
    try {
      await videoAction('restyle', { fromSegmentId: segment.id })
      await reloadDraft()
      toast('استایل روی همهٔ متن‌ها اعمال شد', 'ok')
    } catch (error) {
      showError(error)
    }
  })
  $v('#renderQuality').addEventListener('change', updateRenderEstimate)
  $v('#renderBitrate').addEventListener('change', updateRenderEstimate)
  $v('#renderFps').addEventListener('change', updateRenderEstimate)
  $v('#compressRender').addEventListener('click', () => compressLatestRender())
  $v('#autoGenerate').addEventListener('click', () => autoGenerateSubtitles())
  $v('#applyCaptionStyle').addEventListener('click', () => applyCaptionStyle())
  $v('#captionSave').addEventListener('click', () => saveCaptionReview())
  $v('#captionClose').addEventListener('click', () => $v('#captionReview').classList.add('hidden'))
  $v('#renderHardware').addEventListener('click', () => renderHardware())
  $v('#renderVideo').addEventListener('click', () => renderVideo())
  $v('#cancelRender').addEventListener('click', () => {
    videoState.renderAbort = true
  })
  /* tool tabs */
  $v('#videoToolTabs').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tool]')
    if (!button) return
    const tool = button.dataset.tool
    document.querySelectorAll('#videoToolTabs button').forEach((node) => {
      node.classList.toggle('active', node === button)
    })
    document.querySelectorAll('.tool-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.dataset.panel === tool)
    })
    if (tool === 'effects') loadEffectEnums()
    if (tool === 'history') refreshHistory()
  })

  /* transport */
  $v('#playPause').addEventListener('click', () => {
    const preview = $v('#videoPreview')
    if (preview.paused) preview.play().catch(showError)
    else preview.pause()
  })
  $v('#videoPreview').addEventListener('play', () => vSet('#playPause', '⏸'))
  $v('#videoPreview').addEventListener('pause', () => vSet('#playPause', '▶'))
  $v('#videoPreview').addEventListener('timeupdate', () => {
    videoState.playhead = $v('#videoPreview').currentTime
    updatePlayhead()
  })
  $v('#videoPreview').addEventListener('loadedmetadata', () => updatePlayhead())

  /* zoom */
  $v('#timelineZoom').value = String(zoomToSlider(videoState.pps))
  $v('#timelineZoom').addEventListener('input', (event) => applyZoom(event.target.value))
  $v('#zoomIn').addEventListener('click', () => {
    $v('#timelineZoom').value = String(Math.min(100, Number($v('#timelineZoom').value) + 8))
    applyZoom($v('#timelineZoom').value)
  })
  $v('#zoomOut').addEventListener('click', () => {
    $v('#timelineZoom').value = String(Math.max(0, Number($v('#timelineZoom').value) - 8))
    applyZoom($v('#timelineZoom').value)
  })

  /* timeline gestures */
  setupTimelinePinch()
  $v('#timelineScroll').addEventListener('pointerdown', beginTimelineDrag)
  $v('#timelineList').addEventListener('click', (event) => {
    if (Date.now() < (videoState.suppressClick ?? 0)) return
    const block = event.target.closest('.timeline-block')
    if (block) openSegmentEditor(block.dataset.id)
  })

  /* history */
  $v('#undoBtn').addEventListener('click', () => travelHistory('undo'))
  $v('#redoBtn').addEventListener('click', () => travelHistory('redo'))
  $v('#historyUndo').addEventListener('click', () => travelHistory('undo'))
  $v('#historyRedo').addEventListener('click', () => travelHistory('redo'))
  $v('#historyRefresh').addEventListener('click', () => refreshHistory())

  /* text */
  $v('#addTextAtPlayhead').addEventListener('click', async () => {
    const text = $v('#newTextContent').value.trim()
    if (!text) return toast('متن را بنویسید', 'bad')
    try {
      await videoAction('add-text', {
        start: Number(videoState.playhead.toFixed(2)),
        duration: Number($v('#newTextDuration').value) || 3,
        text,
      })
      $v('#newTextContent').value = ''
      await reloadDraft()
      toast('متن اضافه شد', 'ok')
    } catch (error) {
      showError(error)
    }
  })
  $v('#extractYoutubeSrt').addEventListener('click', async () => {
    const url = $v('#youtubeUrl').value.trim()
    if (!url) return toast('لینک یوتیوب را در تب مدیا وارد کنید', 'bad')
    vSet('#srtStatus', 'در حال استخراج از یوتیوب…')
    try {
      const response = await videoAction('extract-subtitles', { url })
      const srt = await fetch(videoState.project.media.subtitles.url).then((r) => r.text())
      $v('#videoSrtText').value = srt
      videoState.srt = srt
      videoState.cues = parseSrt(srt)
      vSet('#srtStatus', `${response.result.cueCount} خط از یوتیوب ذخیره شد`)
      await selectProject(videoState.projectId)
    } catch (error) {
      vSet('#srtStatus', '')
      showError(error)
    }
  })

  /* effects */
  $v('#addEffect').addEventListener('click', () => addTimelineEffect('add-effect', $v('#effectSlug').value))
  $v('#addFilter').addEventListener('click', () => addTimelineEffect('add-filter', $v('#filterSlug').value))
  $v('#addSfx').addEventListener('click', () => addTimelineEffect('add-sfx', $v('#sfxSlug').value, 2))

  /* audio mix */
  $v('#normalizeLoudness').addEventListener('click', async () => {
    vSet('#mixStatus', 'در حال اندازه‌گیری بلندی صدا…')
    try {
      await videoAction('loudness', { target: -14 })
      vSet('#mixStatus', 'بلندی صدا نرمال شد.')
      await reloadDraft()
    } catch (error) {
      vSet('#mixStatus', '')
      showError(error)
    }
  })

  /* exports */
  const runExport = async (action, statusSelector = '#exportStatus') => {
    vSet(statusSelector, 'در حال ساخت…')
    try {
      const response = await videoAction(action)
      const result = response.result ?? {}
      vSet(statusSelector, `آماده شد: ${result.file ?? JSON.stringify(result)}`)
      if (result.url) window.open(result.url, '_blank')
    } catch (error) {
      vSet(statusSelector, '')
      showError(error)
    }
  }
  $v('#exportAss').addEventListener('click', () => runExport('export-ass'))
  $v('#exportOtio').addEventListener('click', () => runExport('export-timeline'))
  $v('#zipDraft').addEventListener('click', () => runExport('zip-draft'))
  $v('#previewDraft').addEventListener('click', () => runExport('preview'))
  $v('#softSubtitles').addEventListener('click', async () => {
    vSet('#renderStatus', 'در حال افزودن زیرنویس نرم…')
    try {
      const response = await videoAction('soft-subtitles')
      vSet('#renderStatus', `زیرنویس نرم ساخته شد: ${response.result.file}`)
      const output = $v('#renderOutput')
      output.src = `${response.result.url}?t=${Date.now()}`
      output.classList.remove('hidden')
    } catch (error) {
      vSet('#renderStatus', '')
      showError(error)
    }
  })
}

async function loadEffectEnums() {
  const fill = async (category, selector, labelKey = 'name') => {
    const select = $v(selector)
    if (!select || select.dataset.loaded) return
    try {
      const response = await api('GET', `/api/video/enums/${category}`)
      const items = response.items ?? []
      select.innerHTML = items
        .map((item) => `<option value="${escapeHtml(item.slug)}">${escapeHtml(item[labelKey] ?? item.slug)}</option>`)
        .join('')
      select.dataset.loaded = '1'
    } catch (error) {
      console.warn('enums', category, error.message)
    }
  }
  await Promise.all([
    fill('scene-effects', '#effectSlug'),
    fill('filters', '#filterSlug'),
    fill('audio-effects', '#sfxSlug'),
  ])
}

async function addTimelineEffect(action, slug, duration = 3) {
  if (!slug) return toast('یک گزینه انتخاب کنید', 'bad')
  try {
    await videoAction(action, {
      slug,
      start: Number(videoState.playhead.toFixed(2)),
      duration,
    })
    await reloadDraft()
    toast('افکت اضافه شد', 'ok')
  } catch (error) {
    showError(error)
  }
}

/**
 * Entry point for other tabs: put an audio blob on the video project (creating
 * one when needed) and switch to the studio.
 */
const ensureVideoProject = async (name) => {
  if (videoState.projectId) return
  const created = await api('POST', '/api/video/projects', { name })
  await refreshProjects(created.project.id)
}

/** Rebuild the draft from the current inputs so a new track lands on the timeline. */
const syncDraftFromInputs = async () => {
  const volume = Number($v('#originalVolume')?.value || 0) / 100
  await api('POST', `/api/video/projects/${videoState.projectId}/draft`, {
    originalVolume: volume,
    audioStart: Number($v('#audioStart')?.value || 0) || 0,
  })
  await reloadDraft()
}

window.attachAudioToVideoEditor = async (blob, fileName = 'dub.wav') => {
  await ensureVideoProject('دوبله آوا')
  const file = new File([blob], fileName, { type: blob.type || 'audio/wav' })
  await uploadMedia('audio', file, { progress: '#audioProgress', status: '#audioStatus' })
  const player = $v('#generatedAudio')
  player.src = `${videoState.project.media.audio.url}?t=${Date.now()}`
  player.classList.remove('hidden')
  await syncDraftFromInputs()
  switchTab('video')
  toast('صدا روی تایم‌لاین قرار گرفت', 'ok')
}

window.sendSrtToVideoEditor = async (srt) => {
  await ensureVideoProject('زیرنویس آوا')
  await saveSubtitles(srt, true)
  await syncDraftFromInputs()
  switchTab('video')
  toast('زیرنویس روی تایم‌لاین قرار گرفت', 'ok')
}

/**
 * Render options can be preset from the URL, which makes renders repeatable
 * for agents: ?tab=video&codec=hevc&bitrate=1500000&quality=480&autorender=1
 */
function applyUrlPreset() {
  const params = new URLSearchParams(location.search)
  const set = (selector, key) => {
    const value = params.get(key)
    if (value && $v(selector)) $v(selector).value = value
  }
  set('#renderCodec', 'codec')
  set('#renderBitrate', 'bitrate')
  set('#renderQuality', 'quality')
  return params
}

window.loadVideoTab = async function loadVideoTab() {
  const params = applyUrlPreset()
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
  refreshHistory()
  updateRenderEstimate()
  loadSttEnginesInto($v('#autoEngine')).catch(() => {})
  if (params.get('autorender') === '1') {
    await new Promise((resolve) => setTimeout(resolve, 800))
    renderVideo()
  }
}

document.addEventListener('DOMContentLoaded', () => {
  bindVideoTab()
  if (new URLSearchParams(location.search).get('tab') === 'video') switchTab('video')
})
