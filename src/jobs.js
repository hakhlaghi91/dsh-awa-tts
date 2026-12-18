import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Timeline, encodeWav, wsolaTimeStretch } from './audio.js'
import { chunkCues, summarizeChunks } from './chunker.js'
import { AwaError, toErrorJson } from './errors.js'
import { GeminiTtsProvider } from './gemini.js'
import { KeyPool } from './keys.js'
import { MockTtsProvider } from './mock.js'
import { encodeMp3 } from './mp3.js'
import { mergeSettings } from './settings.js'
import { parseSrt } from './srt.js'
import { buildStylePrompt, countEmotions, normalizeEmotionOverrides, tagCuesWithAi } from './style.js'
import { fileSlug, newId, percent, round, writeJsonAtomic } from './util.js'

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

const jobSummary = (job) => ({
  id: job.id,
  name: job.name,
  status: job.status,
  provider: job.provider,
  createdAt: job.createdAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt,
  progress: job.progress,
  input: {
    cueCount: job.input.cueCount,
    durationSeconds: job.input.durationSeconds,
    chunkCount: job.input.chunkCount,
    srtChars: job.input.srtChars,
  },
  result: job.result
    ? {
        fileName: job.result.fileName,
        format: job.result.format,
        mimeType: job.result.mimeType,
        bytes: job.result.bytes,
        durationSeconds: job.result.durationSeconds,
        sampleRate: job.result.sampleRate,
        downloadPath: job.result.downloadPath,
      }
    : null,
  errorCount: job.errors.length,
  lastError: job.errors.at(-1) ?? null,
})

export class JobManager {
  constructor({ store, dataDir }) {
    this.store = store
    this.dataDir = dataDir
    this.jobsDir = join(dataDir, 'jobs')
    this.jobs = new Map()
    this.queue = []
    this.running = new Set()
    this.controllers = new Map()
    this.keyPoolInstance = null
  }

  keyPool() {
    const settings = this.store.get()
    this.keyPoolInstance ??= new KeyPool({
      store: this.store,
      cooldownSeconds: settings.keyCooldownSeconds,
      maxFailures: settings.maxKeyFailures,
    })
    this.keyPoolInstance.cooldownSeconds = settings.keyCooldownSeconds
    this.keyPoolInstance.maxFailures = settings.maxKeyFailures
    return this.keyPoolInstance
  }

  async load() {
    await mkdir(this.jobsDir, { recursive: true })
    const entries = await readdir(this.jobsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const job = JSON.parse(
          await readFile(join(this.jobsDir, entry.name, 'job.json'), 'utf8'),
        )
        if (!TERMINAL.has(job.status)) {
          job.status = 'failed'
          job.finishedAt = new Date().toISOString()
          job.errors.push({
            code: 'SERVER_RESTARTED',
            message: 'The server restarted before this job finished.',
            details: {},
            stage: job.progress?.stage ?? 'unknown',
            at: new Date().toISOString(),
          })
          job.progress.stage = 'failed'
          await this.#save(job)
        }
        job.cues = undefined
        job.effectiveSettings = undefined
        this.jobs.set(job.id, job)
      } catch {
        // Ignore a job directory that no longer has a readable record.
      }
    }
  }

  /** Create and enqueue a job. SRT and chunking are validated immediately. */
  async create({ srt, name, settings: overrides, emotionOverrides }) {
    if (typeof srt !== 'string' || !srt.trim()) {
      throw new AwaError('VALIDATION_ERROR', 'The "srt" field is required.', {
        field: 'srt',
      })
    }
    const cues = parseSrt(srt)
    const base = this.store.get()
    const effectiveSettings = mergeSettings(base, overrides ?? {})
    const manualEmotions = normalizeEmotionOverrides(emotionOverrides, cues)
    const chunks = chunkCues(cues, effectiveSettings)
    const id = newId('job')
    const job = {
      id,
      name:
        typeof name === 'string' && name.trim()
          ? name.trim().slice(0, 120)
          : `srt-${new Date().toISOString().slice(0, 19)}`,
      status: 'queued',
      provider: effectiveSettings.mock ? 'mock' : 'gemini',
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      progress: {
        stage: 'queued',
        chunksTotal: chunks.length,
        chunksDone: 0,
        currentChunk: null,
        percent: 0,
      },
      input: {
        srtChars: srt.length,
        cueCount: cues.length,
        durationSeconds: round(Math.max(...cues.map((cue) => cue.end))),
        chunkCount: chunks.length,
        chunks: summarizeChunks(chunks),
      },
      settings: {
        model: effectiveSettings.model,
        voice: effectiveSettings.voice,
        language: effectiveSettings.language,
        tonePreset: effectiveSettings.tonePreset,
        autoEmotion: effectiveSettings.autoEmotion,
        outputFormat: effectiveSettings.outputFormat,
        mock: effectiveSettings.mock,
        targetChunkSeconds: effectiveSettings.targetChunkSeconds,
        maxChunkChars: effectiveSettings.maxChunkChars,
        maxTimeStretch: effectiveSettings.maxTimeStretch,
        sampleRate: effectiveSettings.sampleRate,
      },
      result: null,
      errors: [],
      logs: [],
      cancelRequested: false,
      emotionOverrides: manualEmotions,
      emotions: [],
      cues,
      effectiveSettings,
    }
    this.jobs.set(id, job)
    await mkdir(join(this.jobsDir, id), { recursive: true })
    await writeFile(join(this.jobsDir, id, 'input.srt'), srt, { mode: 0o600 })
    this.#log(job, 'info', 'job_created', {
      cueCount: cues.length,
      chunkCount: chunks.length,
      provider: job.provider,
    })
    await this.#save(job)
    this.queue.push(id)
    this.#pump()
    return jobSummary(job)
  }

  list({ status, limit = 50, offset = 0 } = {}) {
    let jobs = [...this.jobs.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )
    if (status) jobs = jobs.filter((job) => job.status === status)
    return {
      total: jobs.length,
      jobs: jobs.slice(offset, offset + limit).map(jobSummary),
    }
  }

  get(id) {
    const job = this.jobs.get(id)
    if (!job) throw new AwaError('NOT_FOUND', `Job "${id}" was not found.`)
    return job
  }

  detail(id) {
    const job = this.get(id)
    return {
      ...jobSummary(job),
      settings: job.settings,
      chunks: job.input.chunks,
      emotions: job.emotions ?? [],
      emotionOverrides: job.emotionOverrides ?? {},
      errors: job.errors,
      logs: job.logs.slice(-100),
      result: job.result,
    }
  }

  errors(id) {
    const job = this.get(id)
    return { jobId: job.id, status: job.status, total: job.errors.length, errors: job.errors }
  }

  logs(id, { limit = 200, offset = 0 } = {}) {
    const job = this.get(id)
    const end = Math.max(0, job.logs.length - offset)
    const start = Math.max(0, end - limit)
    return {
      jobId: job.id,
      status: job.status,
      total: job.logs.length,
      logs: job.logs.slice(start, end),
    }
  }

  audioPath(id) {
    const job = this.get(id)
    if (!job.result) {
      throw new AwaError('JOB_NOT_READY', `Job "${id}" has no audio yet.`, {
        status: job.status,
        progress: job.progress,
      })
    }
    if (job.result.keptOnDisk === false) {
      throw new AwaError(
        'JOB_NOT_READY',
        `Job "${id}" finished with keepJobAudio disabled, so no audio file exists.`,
        {
          status: job.status,
          hint: 'Set keepJobAudio=true and run the job again.',
        },
      )
    }
    return join(this.jobsDir, id, job.result.fileName)
  }

  async cancel(id) {
    const job = this.get(id)
    if (TERMINAL.has(job.status)) {
      throw new AwaError('JOB_NOT_RUNNING', `Job "${id}" already finished.`, {
        status: job.status,
      })
    }
    job.cancelRequested = true
    this.queue = this.queue.filter((queuedId) => queuedId !== id)
    const controller = this.controllers.get(id)
    if (controller) controller.abort(new Error('cancelled by user'))
    if (job.status === 'queued') {
      job.status = 'cancelled'
      job.finishedAt = new Date().toISOString()
      job.progress.stage = 'cancelled'
      this.#log(job, 'warn', 'job_cancelled')
      await this.#save(job)
    } else {
      this.#log(job, 'warn', 'job_cancel_requested')
      await this.#save(job)
    }
    return jobSummary(job)
  }

  async delete(id) {
    const job = this.get(id)
    if (job.status === 'running') {
      throw new AwaError(
        'VALIDATION_ERROR',
        'Cancel a running job before deleting it.',
        { jobId: id },
      )
    }
    this.queue = this.queue.filter((queuedId) => queuedId !== id)
    this.jobs.delete(id)
    await rm(join(this.jobsDir, id), { recursive: true, force: true })
    return { deleted: true, jobId: id }
  }

  #pump() {
    const concurrency = this.store.get().concurrency
    while (this.running.size < concurrency && this.queue.length > 0) {
      const id = this.queue.shift()
      const job = this.jobs.get(id)
      if (!job || TERMINAL.has(job.status) || job.status === 'running') continue
      this.running.add(id)
      void this.#run(job).finally(() => {
        this.running.delete(id)
        this.#pump()
      })
    }
  }

  async #run(job) {
    const settings = job.effectiveSettings ?? this.store.get()
    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    job.status = 'running'
    job.startedAt = new Date().toISOString()
    job.progress.stage = 'preparing'
    this.#log(job, 'info', 'job_started', { provider: job.provider })
    try {
      let styleByCue = null
      if (settings.autoEmotion) {
        job.progress.stage = 'tagging'
        this.#log(job, 'info', 'emotion_tagging_started', {
          cueCount: job.cues.length,
          model: settings.emotionModel,
          mock: settings.mock,
        })
        try {
          const tagged = await tagCuesWithAi({
            cues: job.cues,
            settings,
            keyPool: this.keyPool(),
            signal: controller.signal,
            onProgress: (progress) =>
              this.#log(job, 'debug', 'emotion_tagging_progress', progress),
          })
          job.emotions = tagged.emotions
          styleByCue = new Map(
            tagged.emotions.map((row) => [row.index, row.emotion]),
          )
          this.#log(job, 'info', 'emotion_tagging_done', {
            model: tagged.model,
            batchCount: tagged.batchCount,
            counts: countEmotions(tagged.emotions),
          })
        } catch (error) {
          if (error?.code === 'JOB_CANCELLED') throw error
          const json = toErrorJson(error)
          job.errors.push({
            ...json,
            stage: 'tagging',
            at: new Date().toISOString(),
          })
          this.#log(job, 'warn', 'emotion_tagging_failed', json)
        }
      }

      const manual = job.emotionOverrides ?? {}
      if (Object.keys(manual).length > 0) {
        styleByCue ??= new Map()
        for (const [index, emotion] of Object.entries(manual)) {
          styleByCue.set(Number(index), emotion)
        }
        this.#log(job, 'info', 'manual_emotions_applied', {
          count: Object.keys(manual).length,
        })
      }
      const styleForCue = styleByCue
        ? (cue) => styleByCue.get(cue.index) ?? 'neutral'
        : undefined
      const chunks = chunkCues(job.cues, { ...settings, styleForCue })
      job.progress.chunksTotal = chunks.length
      job.input.chunkCount = chunks.length
      job.input.chunks = summarizeChunks(chunks)
      await this.#save(job)
      const provider = settings.mock
        ? new MockTtsProvider()
        : new GeminiTtsProvider({ keyPool: this.keyPool() })
      const timeline = new Timeline(settings.sampleRate)
      const chunkResults = []
      let lastCueEnd = 0

      for (const chunk of chunks) {
        if (job.cancelRequested) {
          throw new AwaError('JOB_CANCELLED', 'The job was cancelled.')
        }
        job.progress.stage = 'synthesizing'
        job.progress.currentChunk = chunk.index
        this.#log(job, 'info', 'chunk_started', {
          chunk: chunk.index,
          cueCount: chunk.cueCount,
          estimatedSeconds: chunk.estimatedSeconds,
          style: chunk.style ?? null,
        })
        const chunkStyle = buildStylePrompt(settings, chunk.style)
        const generated = await provider.synthesize({
          text: chunk.text,
          settings: { ...settings, stylePrompt: chunkStyle },
          signal: controller.signal,
          onAttempt: (attempt) =>
            this.#log(job, 'debug', 'tts_attempt', {
              chunk: chunk.index,
              ...attempt,
            }),
        })

        const sampleRate = settings.sampleRate
        const targetSeconds = Math.max(0.5, chunk.end - chunk.start)
        const generatedSeconds = generated.pcm.length / sampleRate
        let pcm = generated.pcm
        let stretchRatio = 1
        let trimmedSeconds = 0

        if (generatedSeconds > targetSeconds) {
          const desired = targetSeconds / generatedSeconds
          stretchRatio = Math.max(1 - settings.maxTimeStretch, desired)
          pcm = wsolaTimeStretch(pcm, stretchRatio)
          this.#log(job, 'info', 'chunk_time_stretched', {
            chunk: chunk.index,
            generatedSeconds: round(generatedSeconds),
            stretchRatio: round(stretchRatio),
            speedFactor: round(1 / stretchRatio),
          })
        }

        const placedSeconds = pcm.length / sampleRate
        if (placedSeconds > targetSeconds + 0.05) {
          trimmedSeconds = placedSeconds - targetSeconds
          pcm = pcm.slice(0, Math.round(targetSeconds * sampleRate))
          this.#log(job, 'warn', 'chunk_tail_trimmed', {
            chunk: chunk.index,
            trimmedSeconds: round(trimmedSeconds),
            hint: 'Increase maxTimeStretch or shorten this chunk (lower targetChunkSeconds) to keep every word.',
          })
          job.errors.push({
            code: 'AUDIO_TRIMMED',
            message: 'A chunk was longer than its subtitle span and its tail was trimmed.',
            details: {
              chunk: chunk.index,
              trimmedSeconds: round(trimmedSeconds),
            },
            stage: 'synthesizing',
            at: new Date().toISOString(),
          })
        }

        timeline.add(pcm, Math.round(chunk.start * sampleRate))
        lastCueEnd = Math.max(lastCueEnd, chunk.end)
        chunkResults.push({
          index: chunk.index,
          style: chunk.style ?? null,
          start: round(chunk.start),
          end: round(chunk.end),
          targetSeconds: round(targetSeconds),
          generatedSeconds: round(generatedSeconds),
          stretchRatio: round(stretchRatio),
          placedSeconds: round(pcm.length / sampleRate),
          trimmedSeconds: round(trimmedSeconds),
          provider: generated.provider,
          keyId: generated.keyId ?? null,
        })
        job.progress.chunksDone += 1
        job.progress.percent = percent(
          job.progress.chunksDone,
          job.progress.chunksTotal,
        )
        job.progress.currentChunk = null
        this.#log(job, 'info', 'chunk_done', {
          chunk: chunk.index,
          placedSeconds: round(pcm.length / sampleRate),
          targetSeconds: round(targetSeconds),
        })
        await this.#save(job)
      }

      // Keep the output covering the last subtitle so trailing video stays silent.
      timeline.ensure(Math.round(lastCueEnd * settings.sampleRate))

      job.progress.stage = 'assembling'
      const pcm = timeline.toPcm()
      const format = settings.outputFormat === 'mp3' ? 'mp3' : 'wav'
      const encoded =
        format === 'mp3'
          ? encodeMp3(pcm, settings.sampleRate, settings.mp3Bitrate)
          : encodeWav(pcm, settings.sampleRate)
      const fileName = `${fileSlug(job.name)}.${format}`
      const mimeType = format === 'mp3' ? 'audio/mpeg' : 'audio/wav'
      const directory = join(this.jobsDir, job.id)
      await mkdir(directory, { recursive: true })
      if (settings.keepJobAudio) {
        await writeFile(join(directory, fileName), encoded)
      }
      job.result = {
        fileName,
        format,
        mimeType,
        bytes: encoded.length,
        durationSeconds: round(pcm.length / settings.sampleRate),
        sampleRate: settings.sampleRate,
        downloadPath: `/api/jobs/${job.id}/audio`,
        chunks: chunkResults,
        keptOnDisk: settings.keepJobAudio,
      }
      job.status = 'succeeded'
      job.progress.stage = 'done'
      job.progress.percent = 100
      job.finishedAt = new Date().toISOString()
      this.#log(job, 'info', 'job_succeeded', {
        durationSeconds: job.result.durationSeconds,
        bytes: job.result.bytes,
      })
    } catch (error) {
      if (job.cancelRequested || error?.code === 'JOB_CANCELLED') {
        job.status = 'cancelled'
        job.progress.stage = 'cancelled'
        this.#log(job, 'warn', 'job_cancelled')
      } else {
        const failedStage = job.progress.stage
        job.status = 'failed'
        job.progress.stage = 'failed'
        const json = toErrorJson(error)
        job.errors.push({
          ...json,
          stage: failedStage,
          at: new Date().toISOString(),
        })
        this.#log(job, 'error', 'job_failed', json)
      }
      job.finishedAt = new Date().toISOString()
    } finally {
      job.cues = undefined
      job.effectiveSettings = undefined
      this.controllers.delete(job.id)
      await this.#save(job)
    }
  }

  #log(job, level, message, data) {
    job.logs.push({ at: new Date().toISOString(), level, message, data: data ?? null })
    const limit = this.store.get().logLimit
    if (job.logs.length > limit) job.logs.splice(0, job.logs.length - limit)
  }

  async #save(job) {
    const record = { ...job, cues: undefined, effectiveSettings: undefined }
    await writeJsonAtomic(join(this.jobsDir, job.id, 'job.json'), record)
  }
}
