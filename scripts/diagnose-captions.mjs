import { readFileSync, writeFileSync } from 'node:fs'
import { buildAss } from '/root/projects/awa-tts/src/ass.js'

// The exact sentence from the bug report, with word timings.
const logical = 'من هوش مصنوعی هستم و می‌خوام به شما جوک'
const words = logical.split(' ').map((text, index) => ({ start: index * 0.5, end: index * 0.5 + 0.5, text }))

const log = []
const ass = buildAss([{ start: 0, end: words.length * 0.5, text: logical, words }], {
  style: 'highlight',
  fontSize: 70,
  width: 1080,
  height: 1920,
  bidi: 'logical',
})

// Every Dialogue, in order, with the word it draws.
const events = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
events.forEach((line, index) => {
  const [, start, end] = line.split(',')
  const body = line.split(',,').pop()
  const drawn = body.replace(/\{[^}]*\}/g, '').trim()
  const x = /pos\((\d+),/.exec(body)?.[1]
  log.push({ index, start, end, x, drawn })
})

console.log('ORIGINAL TEXT :', logical)
console.log('INPUT TO BIDI :', logical, '(the original, never a previous output)')
console.log('BIDI OUTPUT   : not applied by us in logical mode; the player does it')
console.log('EVENTS        :', events.length)
console.log('')
console.log('index  time          x     word')
for (const row of log.slice(0, 12)) {
  console.log(String(row.index).padEnd(6), `${row.start}→${row.end}`.padEnd(13), String(row.x).padEnd(5), row.drawn)
}

const order = log.map((row) => row.drawn)
const firstSeen = order.filter((word, index) => order.indexOf(word) === index)
console.log('')
console.log('word order in the file:', firstSeen.join(' '))
console.log('matches the original  :', firstSeen.join(' ') === logical)
writeFileSync('/tmp/diagnose.ass', ass)
