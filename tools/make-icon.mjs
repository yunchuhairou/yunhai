#!/usr/bin/env node
// Renders yunhai/.claude-plugin/icon.png — the "cloud sea" mark.
//
// A deep-blue sea fading into teal, with three overlapping wave bands: the
// hot, warm and cold tiers this plugin manages. One warm sun sits above them.
//
// Zero dependencies: pixels are composed in floats, supersampled 2x, then
// encoded as a PNG by hand (IHDR / IDAT / IEND). Deterministic — the same
// bytes come out every run, so regenerating never churns the diff.

import { writeFileSync, mkdirSync, statSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = resolve(ROOT, 'yunhai/.claude-plugin/icon.png')

const SIZE = 512
const SS = 2 // supersampling factor
const N = SIZE * SS

const hex = (h) => [
  parseInt(h.slice(1, 3), 16) / 255,
  parseInt(h.slice(3, 5), 16) / 255,
  parseInt(h.slice(5, 7), 16) / 255,
]
const mix = (a, b, t) => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]

const NIGHT = hex('#0a1a2f')
const DEEP = hex('#123f5c')
const SHALLOW = hex('#1d6f7d')
const SUN = hex('#f2b45a')

const BANDS = [
  { base: 0.50, amp: 0.030, freq: 1.25, phase: 0.6, color: hex('#e8f4f9'), alpha: 0.93 },
  { base: 0.645, amp: 0.040, freq: 0.95, phase: 2.4, color: hex('#a4dbe4'), alpha: 0.886 },
  { base: 0.785, amp: 0.028, freq: 1.55, phase: 4.1, color: hex('#49a7b8'), alpha: 0.96 },
]

const background = (v) =>
  v < 0.55 ? mix(NIGHT, DEEP, v / 0.55) : mix(DEEP, SHALLOW, (v - 0.55) / 0.45)

// Boundary height of each band, per column.
const crest = BANDS.map((b) => {
  const row = new Float64Array(N)
  for (let x = 0; x < N; x++) {
    row[x] = (b.base + b.amp * Math.sin(2 * Math.PI * b.freq * (x / N) + b.phase)) * N
  }
  return row
})

const rgba = new Uint8Array(N * N * 3)
const SUN_X = 0.775 * N
const SUN_Y = 0.235 * N
const SUN_R = 0.20 * N

for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    let c = background(y / N)

    const dx = (x - SUN_X) / SUN_R
    const dy = (y - SUN_Y) / SUN_R
    const d = Math.sqrt(dx * dx + dy * dy)
    if (d < 1) c = mix(c, SUN, Math.pow(1 - d, 2.2) * 0.95)

    for (let k = 0; k < BANDS.length; k++) {
      const t = y - crest[k][x]
      if (t < 0) continue
      const b = BANDS[k]
      // A soft catch-light along each crest, then the band's flat body.
      const glow = 0.30 * Math.exp(-t / (2.5 * SS))
      c = mix(c, b.color, Math.min(1, b.alpha + glow))
    }

    const i = (y * N + x) * 3
    rgba[i] = Math.round(c[0] * 255)
    rgba[i + 1] = Math.round(c[1] * 255)
    rgba[i + 2] = Math.round(c[2] * 255)
  }
}

// Box-downsample SS x SS -> final pixels.
const stride = SIZE * 3
const raw = Buffer.alloc(SIZE * (stride + 1))
for (let y = 0; y < SIZE; y++) {
  const rowStart = y * (stride + 1)
  raw[rowStart] = 0 // filter: none
  for (let x = 0; x < SIZE; x++) {
    let r = 0
    let g = 0
    let b = 0
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const i = ((y * SS + sy) * N + (x * SS + sx)) * 3
        r += rgba[i]
        g += rgba[i + 1]
        b += rgba[i + 2]
      }
    }
    const n = SS * SS
    const o = rowStart + 1 + x * 3
    raw[o] = Math.round(r / n)
    raw[o + 1] = Math.round(g / n)
    raw[o + 2] = Math.round(b / n)
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

const crc32 = (buf) => {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 2 // colour type: truecolour
ihdr[10] = 0
ihdr[11] = 0
ihdr[12] = 0

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])

mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, png)
console.log(`wrote ${relative(ROOT, OUT)} — ${SIZE}x${SIZE}, ${(statSync(OUT).size / 1024).toFixed(1)} KB`)
