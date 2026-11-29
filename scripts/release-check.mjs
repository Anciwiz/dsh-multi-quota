#!/usr/bin/env node
// 发布一致性检查：保证「源码版本 = 插件索引版本 = npm 可安装版本」。
//
// 背景：market/index.json 是市场「发现」用的索引，用户从它安装时拿到的就是
// 那里写的版本号。源码升版但索引没跟上，会让用户装到旧版。
//
// 用法：
//   node scripts/release-check.mjs            # 只报告，永远退出 0
//   node scripts/release-check.mjs --strict   # 不一致就退出 1（发版前跑）
//   node scripts/release-check.mjs --registry # 额外确认 npm 上确实有这个版本
//
// 无第三方依赖，只用 node 内置模块。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const strict = args.has('--strict')
const checkRegistry = args.has('--registry')

function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

const pkg = readJson('package.json')
const index = readJson('market/index.json')
const entry = Array.isArray(index.plugins)
  ? index.plugins.find((p) => p && p.name === pkg.name)
  : null
const indexedVersion = entry && Array.isArray(entry.versions) && entry.versions[0]
  ? entry.versions[0].version
  : null
const npmSource = entry && Array.isArray(entry.versions) && entry.versions[0] &&
  entry.versions[0].source && entry.versions[0].source.type === 'npm'

const problems = []

if (!entry) problems.push(`索引里没有 ${pkg.name} 这个插件`)
if (indexedVersion !== pkg.version) {
  problems.push(`索引版本 ${indexedVersion || '(缺失)'} ≠ 源码版本 ${pkg.version}`)
}
if (entry && !npmSource) {
  problems.push('索引里的 source 不是 npm，用户会从 git 装到未发布的状态')
}
if (index.format !== 1) problems.push(`索引 format 应为 1，实际 ${index.format}`)

if (checkRegistry) {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`, {
      headers: { accept: 'application/json' },
    })
    if (!res.ok) throw new Error(`registry HTTP ${res.status}`)
    const meta = await res.json()
    const versions = Object.keys(meta.versions || {})
    if (!versions.includes(pkg.version)) {
      problems.push(`npm 上没有 ${pkg.version}（现有：${versions.join(', ') || '无'}）`)
    }
  } catch (err) {
    problems.push(`查 npm 失败：${(err && err.message) || err}`)
  }
}

if (!problems.length) {
  console.log(`OK  ${pkg.name}@${pkg.version}：源码、索引${checkRegistry ? '、npm' : ''}一致`)
  process.exit(0)
}

for (const line of problems) console.log(`${strict ? 'ERROR' : 'warn '}  ${line}`)
if (strict) {
  console.log('\n发版前请先把 market/index.json 的版本号改成源码版本，并确认该版本已在 npm 上可安装。')
  process.exit(1)
}
console.log('\n（未加 --strict，仅提示）')
process.exit(0)
