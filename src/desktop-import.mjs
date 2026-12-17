import { createDecipheriv } from "node:crypto"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { jwtExpiryMs } from "./session-refresh.mjs"

const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$b64 = [Console]::In.ReadToEnd().Trim()",
  "$blob = [Convert]::FromBase64String($b64)",
  "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($plain))",
].join("\n")

function runWithInput(command, args, input, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
    }, timeoutMs)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      out += chunk
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.stdin.on("error", () => {})
    child.on("close", (code) => {
      clearTimeout(timer)
      if (timedOut) reject(new Error("timeout"))
      else if (code === 0) resolve(out)
      else reject(new Error(`exit ${code}`))
    })
    child.stdin.end(input)
  })
}

export function desktopDataDirs({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "win32") {
    const roaming = env.APPDATA || path.join(home, "AppData", "Roaming")
    return [path.join(roaming, "@sophclaw", "desktop"), path.join(roaming, "SophCode"), path.join(roaming, "sophcode"), path.join(roaming, "sophteam")]
  }
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support")
    return [path.join(support, "@sophclaw", "desktop"), path.join(support, "SophCode"), path.join(support, "sophcode"), path.join(support, "sophteam")]
  }
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config")
  return [path.join(config, "@sophclaw", "desktop"), path.join(config, "SophCode"), path.join(config, "sophcode"), path.join(config, "sophteam")]
}

export function authFilesOf({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const found = []
  for (const dir of desktopDataDirs({ platform, env, home })) {
    const authFile = path.join(dir, "business-auth.bin")
    const localState = path.join(dir, "Local State")
    try {
      if (fs.existsSync(authFile) && fs.existsSync(localState)) found.push({ dir, authFile, localState })
    } catch {}
  }
  return found
}

export function decryptV10(blob, key) {
  const buf = Buffer.from(blob)
  if (buf.subarray(0, 3).toString("ascii") !== "v10") return null
  if (buf.length < 3 + 12 + 16) return null
  const nonce = buf.subarray(3, 15)
  const tag = buf.subarray(buf.length - 16)
  const body = buf.subarray(15, buf.length - 16)
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8")
  } catch {
    return null
  }
}

export async function keyFromLocalState(localStateFile) {
  const state = JSON.parse(fs.readFileSync(localStateFile, "utf8"))
  const wrapped = Buffer.from(String(state?.os_crypt?.encrypted_key ?? ""), "base64")
  if (wrapped.subarray(0, 5).toString() !== "DPAPI") throw new Error("Local State 的 encrypted_key 不是 DPAPI 包裹")
  const out = await runWithInput("powershell.exe", ["-NoProfile", "-Command", DPAPI_SCRIPT], wrapped.subarray(5).toString("base64"))
  const key = Buffer.from(String(out || "").trim(), "base64")
  if (key.length !== 32) throw new Error("Local State 解出的 key 不是 32 字节")
  return key
}

export function parseBusinessAuth(text) {
  let parsed
  try {
    parsed = JSON.parse(String(text || ""))
  } catch {
    return null
  }
  const auth = parsed?.auth
  if (!auth || typeof auth.token !== "string" || !auth.token) return null
  const user = auth.userInfo || {}
  const expiresAt = Date.parse(String(auth.expires || ""))
  return {
    token: auth.token,
    refreshToken: typeof auth.refreshToken === "string" ? auth.refreshToken : "",
    expires: Number.isFinite(expiresAt) ? expiresAt : 0,
    uid: user.id !== undefined && user.id !== null ? String(user.id) : "",
    accountId: String(user.name || user.email || user.phoneNumber || (user.id !== undefined ? `user-${user.id}` : "Sophteam")),
  }
}

export async function readDesktopAuth() {
  const candidates = authFilesOf()
  if (!candidates.length) return null
  for (const candidate of candidates) {
    try {
      const key = await keyFromLocalState(candidate.localState)
      const text = decryptV10(fs.readFileSync(candidate.authFile), key)
      const auth = parseBusinessAuth(text)
      if (auth) return { ...auth, dir: candidate.dir }
    } catch {}
  }
  return null
}

export async function importFromDesktop() {
  let auth = null
  try {
    auth = await readDesktopAuth()
  } catch (error) {
    return { type: "failed", error: `读取 SophCode 客户端登录态失败：${error?.message || error}` }
  }
  if (!auth) return { type: "failed", error: "没找到 SophCode 客户端的登录态（请先打开 SophCode 并登录）" }
  if (auth.expires && auth.expires < Date.now() && !auth.refreshToken) return { type: "failed", error: "SophCode 客户端的登录态已过期，请重新打开客户端登录" }
  return {
    type: "success",
    access: `Bearer ${auth.token}`,
    refresh: auth.refreshToken || "",
    expires: auth.expires || jwtExpiryMs(auth.token) || 0,
    accountId: auth.accountId,
    uid: auth.uid || undefined,
    metadata: { source: "sophcode-desktop" },
  }
}
