#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

const ROOT = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, ".."))
const problems = []
const fail = (message) => problems.push(message)

const read = (file) => {
  try {
    return fs.readFileSync(path.join(ROOT, file), "utf8")
  } catch (error) {
    fail(`${file} 读不了：${error.message}`)
    return null
  }
}
const readJson = (file) => {
  const text = read(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch (error) {
    fail(`${file} 不是合法 JSON：${error.message}`)
    return null
  }
}

const pkg = readJson("package.json")
if (pkg) {
  if (!pkg.name) fail("package.json 缺 name")
  if (!pkg.version) fail("package.json 缺 version")
  if (pkg.type !== "module") fail('package.json type 必须是 "module"')
  if (!pkg.main) fail("package.json 缺 main")
  if (!pkg.exports) fail("package.json 缺 exports")
  if (!pkg.license) fail("package.json 缺 license")
  if (!pkg.engines?.node) fail("package.json 缺 engines.node")
  if (typeof pkg.magpie?.icon !== "string" || !/^(https:\/\/|data:image\/)/.test(pkg.magpie.icon)) {
    fail("package.json 缺 magpie.icon（https:// 或 data:image/）")
  }
  if (!Number.isInteger(pkg.magpie?.maxConcurrency) || pkg.magpie.maxConcurrency <= 0) {
    fail("package.json 缺 magpie.maxConcurrency")
  }
  for (const keyword of ["magpie", "magpie-plugin", "opencode", "provider"]) {
    if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes(keyword)) fail(`package.json keywords 缺 ${keyword}`)
  }
}

for (const file of [
  "index.mjs",
  "src/context.mjs",
  "src/chat.mjs",
  "src/models.mjs",
  "README.md",
  "AGENTS.md",
  "ERROR-CODES.md",
  "CHANGELOG.md",
  "LICENSE",
  "registry-entry.json",
  "scripts/check.mjs",
]) {
  if (!fs.existsSync(path.join(ROOT, file))) fail(`缺文件 ${file}`)
}

const entry = read("index.mjs")
if (entry) {
  if (!/export const SophteamPlugin\s*=/.test(entry)) fail("index.mjs 缺 export const SophteamPlugin")
  if (/export default/.test(entry)) fail("index.mjs 不要有 export default")
}

const changelog = read("CHANGELOG.md")
if (changelog && pkg) {
  const first = changelog.split(/\r?\n/).find((line) => line.startsWith("## "))
  if (!first) fail("CHANGELOG.md 没有 ## <version> — <date> 标题")
  else if (!first.includes(pkg.version)) fail(`CHANGELOG.md 第一条标题不是 ${pkg.version}：${first}`)
}

const errorDoc = read("ERROR-CODES.md")
if (errorDoc) {
  for (const code of ["sign_in_required", "session_expired", "invalid_request", "model_not_found", "client_canceled", "upstream_error", "internal_error", "not_implemented", "timeout"]) {
    if (!errorDoc.includes(code)) fail(`ERROR-CODES.md 缺错误码 ${code}`)
  }
}

const registry = readJson("registry-entry.json")
if (registry) {
  if (!registry.package) fail("registry-entry.json 缺 package")
  if (!registry.summary?.zh || !registry.summary?.en) fail("registry-entry.json 缺 summary.zh/en")
}

const context = read("src/context.mjs")
if (context && pkg) {
  const m = context.match(/export const ICON = "([^"]+)"/)
  if (!m) fail("src/context.mjs 缺 ICON")
  else if (m[1] !== pkg.magpie?.icon) fail("auth.icon 与 package.json 的 magpie.icon 必须同值")
}

for (const file of fs.readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".mjs")).map((f) => `src/${f}`).concat(["index.mjs"])) {
  const text = read(file)
  if (text && /\bsk-[A-Za-z0-9]{20,}\b/.test(text)) fail(`${file} 里疑似写了真实 API Key`)
}

if (problems.length) {
  console.error(`✗ ${problems.length} 个问题：`)
  for (const problem of problems) console.error("  - " + problem)
  process.exit(1)
}
console.log("✓ check 通过")
