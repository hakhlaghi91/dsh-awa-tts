#!/usr/bin/env node
/** Measure the encoder's ceiling without the socket: node selftest.mjs <token> <width> <height> */
import net from 'node:net'

const [token, width = '1280', height = '720'] = process.argv.slice(2)
const socket = net.connect(8930, '127.0.0.1')
await new Promise((resolve, reject) => {
  socket.once('connect', resolve)
  socket.once('error', reject)
})
const send = (value) => {
  const payload = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length, 0)
  socket.write(Buffer.concat([header, payload]))
}
send({ cmd: 'hello', token })
socket.once('data', () => {
  send({ cmd: 'selftest', width: Number(width), height: Number(height), frames: 120, bitrate: 8000000 })
})
for await (const chunk of socket) {
  for (const line of chunk.toString().split('\n')) {
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.event === 'selftest') {
      console.log(`${message.width}x${message.height}: ${message.fps} fps · ${message.encodeMs}ms encode · ${message.totalMs}ms total`)
      socket.destroy()
      process.exit(0)
    }
    if (message.event === 'error') {
      console.error('error:', message.message)
      process.exit(1)
    }
  }
}
