#!/usr/bin/env node
/**
 * 把通用版的核心算法同步到 Claude 专用版，保证两边判定完全一致。
 *
 *   node tools/sync-core.mjs          写入
 *   node tools/sync-core.mjs --check  只检查，不一致就退出 1（CI 用）
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = join(root, 'yunhai-universal', 'src', 'tender-core.mjs')
const TARGET = join(root, 'yunhai', 'hooks', 'tender-core.js')

const HEADER = [
  '// ─────────────────────────────────────────────────────────────',
  '// Generated file. Do not edit by hand.',
  '// Source: yunhai-universal/src/tender-core.mjs',
  '// Regenerate with: npm run sync',
  '// ─────────────────────────────────────────────────────────────',
  '',
].join('\n')

const body = await readFile(SOURCE, 'utf8')
const expected = HEADER + body

let current = ''
try {
  current = await readFile(TARGET, 'utf8')
} catch {
  current = ''
}

const isCheck = process.argv.includes('--check')

if (current === expected) {
  console.log('core is in sync')
  process.exit(0)
}

if (isCheck) {
  console.error('core is out of sync — run: npm run sync')
  process.exit(1)
}

await writeFile(TARGET, expected, 'utf8')
console.log(`synced -> ${TARGET}`)
