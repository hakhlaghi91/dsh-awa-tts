/**
 * Browser half of @local/awa-server.
 *
 * Registers the settings card for this bundle's Host row in the Plugins
 * page's `plugins.row.config` slot, under the row key
 * `<package name>#<row id>`. The card shows the supervised Awa TTS server's
 * state and starts, stops or restarts it through the Host's same-origin
 * `/awa/api` route.
 */

window.__ModuleLoader__.load({
  id: 'dsh-awa-tts',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    /** Locale namespace of this card. */
    const NS = 'awaServer'
    /** Row key the Plugins page looks up: bundle package name plus row id. */
    const ROW_KEY = 'dsh-awa-tts#awa-server'
    /** Same-origin route the Host half registers. */
    const API = '/awa/api'

    const EN = {
      title: 'Awa TTS server',
      summary: 'Local SRT-to-speech server shared by every session.',
      description:
        'While the server runs, every session can call the Awa API to turn SRT subtitles into time-aligned WAV or MP3 audio.',
      status: 'Status',
      running: 'running',
      stopped: 'stopped',
      external: 'external',
      externalHint:
        'This server was started outside the plugin, so the plugin will not stop it.',
      port: 'port',
      pid: 'pid',
      uptime: 'uptime',
      keys: 'keys',
      jobs: 'jobs',
      start: 'Start',
      stop: 'Stop',
      restart: 'Restart',
      refresh: 'Refresh',
      logs: 'Server log',
      noLogs: 'No log lines yet.',
      done: 'Done.',
      failed: 'The server did not answer.',
      openConsole: 'Open web console',
    }

    const FA = {
      title: 'سرور Awa TTS',
      summary: 'سرور محلی تبدیل زیرنویس به گفتار، مشترک بین همهٔ سشن‌ها.',
      description:
        'تا وقتی سرور روشن است، هر سشن می‌تواند از API آوا برای تبدیل زیرنویس SRT به صوت WAV یا MP3 هم‌زمان‌شده استفاده کند.',
      status: 'وضعیت',
      running: 'در حال اجرا',
      stopped: 'متوقف',
      external: 'خارجی',
      externalHint:
        'این سرور بیرون از پلاگین اجرا شده است؛ پلاگین آن را متوقف نمی‌کند.',
      port: 'پورت',
      pid: 'pid',
      uptime: 'مدت اجرا',
      keys: 'کلیدها',
      jobs: 'کارها',
      start: 'شروع',
      stop: 'توقف',
      restart: 'ری‌استارت',
      refresh: 'به‌روزرسانی',
      logs: 'لاگ سرور',
      noLogs: 'هنوز لاگی ثبت نشده.',
      done: 'انجام شد.',
      failed: 'سرور پاسخ نداد.',
      openConsole: 'باز کردن کنسول وب',
    }

    const box = {
      border: '1px solid rgba(127,127,127,.35)',
      borderRadius: 10,
      padding: '12px 14px',
      marginBottom: 12,
    }
    const titleStyle = { margin: '0 0 4px', fontSize: 14, fontWeight: 600 }
    const hint = { margin: '0 0 10px', fontSize: 12, opacity: 0.7, lineHeight: 1.6 }
    const row = {
      display: 'flex',
      gap: 8,
      alignItems: 'center',
      flexWrap: 'wrap',
      marginBottom: 8,
    }
    const button = {
      font: 'inherit',
      padding: '5px 11px',
      borderRadius: 8,
      border: '1px solid rgba(127,127,127,.4)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    }
    const primary = {
      ...button,
      background: 'var(--dsw-alias-button-primary-background, #3b6cf6)',
      color: '#fff',
      borderColor: 'transparent',
    }
    const pill = (on) => ({
      fontSize: 11,
      padding: '1px 8px',
      borderRadius: 999,
      border: '1px solid rgba(127,127,127,.4)',
      opacity: on ? 1 : 0.6,
    })
    const meta = { fontSize: 12, opacity: 0.75, marginInlineEnd: 10 }
    const logBox = {
      maxHeight: 200,
      overflow: 'auto',
      fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
      fontSize: 11,
      lineHeight: 1.5,
      background: 'rgba(127,127,127,.08)',
      borderRadius: 8,
      padding: '8px 10px',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      margin: 0,
    }

    const uptime = (seconds) => {
      const total = Math.max(0, Math.round(Number(seconds) || 0))
      if (total < 60) return `${total}s`
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return `${minutes}m ${total % 60}s`
      return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    }

    /** The row's settings card. */
    function AwaCard(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => EN[key] ?? key
      const [status, setStatus] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState(false)

      useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const response = await fetch(API, {
              headers: { accept: 'application/json' },
            })
            const body = await response.json()
            if (alive && body?.ok) setStatus(body)
          } catch {
            /* the card still renders without a status read */
          }
        }
        tick()
        const timer = setInterval(tick, 3000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      if (props.view === 'summary') return h('span', null, t('summary'))

      const act = async (action) => {
        setBusy(true)
        setNotice(null)
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action }),
          })
          const body = await response.json().catch(() => ({}))
          if (body?.ok) {
            setStatus(body)
            setNotice(t('done'))
          } else {
            setNotice(body?.error || t('failed'))
          }
        } catch {
          setNotice(t('failed'))
        } finally {
          setBusy(false)
        }
      }

      const running = Boolean(status?.running)
      const owned = Boolean(status?.owned)
      const health = status?.health
      const logLines = (status?.logs ?? [])
        .slice(-30)
        .map((entry) => entry.line)
        .join('\n')

      return h(
        'div',
        { style: box },
        h(
          'div',
          { style: row },
          h('h4', { style: titleStyle }, t('title')),
          h('span', { style: pill(running) }, running ? t('running') : t('stopped')),
          status?.external ? h('span', { style: pill(false) }, t('external')) : null,
        ),
        h('p', { style: hint }, t('description')),
        status
          ? h(
              'div',
              { style: row },
              h('span', { style: meta }, `${t('port')}: ${status.port}`),
              status.pid ? h('span', { style: meta }, `${t('pid')}: ${status.pid}`) : null,
              status.startedAt
                ? h('span', { style: meta }, `${t('uptime')}: ${uptime(status.uptimeSeconds)}`)
                : null,
              health?.keys
                ? h('span', { style: meta }, `${t('keys')}: ${health.keys.available}/${health.keys.total}`)
                : null,
              health?.jobs
                ? h('span', { style: meta }, `${t('jobs')}: ${health.jobs.running}/${health.jobs.queued}`)
                : null,
            )
          : null,
        h(
          'div',
          { style: row },
          h('button', {
            style: primary,
            disabled: busy || running,
            onClick: () => act('start'),
          }, t('start')),
          h('button', {
            style: button,
            disabled: busy || !owned,
            onClick: () => act('stop'),
          }, t('stop')),
          h('button', {
            style: button,
            disabled: busy || !running,
            onClick: () => act('restart'),
          }, t('restart')),
          h('button', {
            style: button,
            disabled: busy,
            onClick: () => act('status'),
          }, t('refresh')),
          h('a', {
            style: { ...button, textDecoration: 'none' },
            href: status?.baseUrl ? `${status.baseUrl}/` : '/',
            target: '_blank',
            rel: 'noopener',
          }, t('openConsole')),
        ),
        status?.external ? h('p', { style: hint }, t('externalHint')) : null,
        notice ? h('p', { style: hint }, notice) : null,
        h(
          'details',
          null,
          h('summary', { style: { fontSize: 12, opacity: 0.75, cursor: 'pointer' } }, t('logs')),
          h('pre', { style: logBox }, logLines || t('noLogs')),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { en: EN, fa: FA }),
          'awa: dictionaries',
        )
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('plugins.row.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.row.config',
              key: ROW_KEY,
              locale: NS,
              label: () => t('title'),
            },
            AwaCard,
          ),
        )
      },
    }
  },
})
