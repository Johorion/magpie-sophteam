import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { jwtExpiryMs } from "./session-refresh.mjs"

const LOGIN_URL = "https://sophteam.sophnet.com/?invite=QEN29U"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tempRoot() {
  for (const candidate of [process.env.DEV_CACHE_TEMP, "D:\\DevCache\\temp"]) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate
    } catch {}
  }
  return os.tmpdir()
}

export function findBrowser() {
  const list = []
  if (process.platform === "win32") {
    const lad = process.env.LOCALAPPDATA || ""
    const pf = process.env.ProgramFiles || ""
    const pf86 = process.env["ProgramFiles(x86)"] || ""
    list.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(lad, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(lad, "Microsoft", "Edge", "Application", "msedge.exe"),
    )
  } else if (process.platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    )
  } else {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) {
      list.push(`/usr/bin/${name}`, `/usr/local/bin/${name}`, `/snap/bin/${name}`)
    }
  }
  for (const exe of list) {
    try {
      if (fs.existsSync(exe)) return exe
    } catch {}
  }
  return null
}

function cookieHeaderOf(cookies) {
  return cookies
    .filter((c) => c && c.name && c.value !== undefined)
    .map((c) => `${c.name}=${c.value}`)
    .join("; ")
}

export async function browserLogin({ signal, onLog = () => {}, timeoutMs = 300000 } = {}) {
  const exe = findBrowser()
  if (!exe) return { type: "failed", error: "没找到 Chrome / Edge 浏览器，请手动粘贴 Cookie" }

  const profile = path.join(tempRoot(), `sophteam-login-${Date.now().toString(36)}`)
  fs.mkdirSync(profile, { recursive: true })
  const port = 9600 + Math.floor(Math.random() * 300)
  const proc = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--new-window",
    LOGIN_URL,
  ], { stdio: "ignore", windowsHide: false })

  let ws = null
  try {
    let targets = null
    for (let i = 0; i < 40; i++) {
      if (signal?.aborted) throw new Error("cancelled")
      await sleep(500)
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json`)
        targets = await res.json()
        if (Array.isArray(targets) && targets.length) break
      } catch {}
    }
    if (!targets || !targets.length) throw new Error("浏览器没起来（CDP 未就绪）")

    const page = targets.find((t) => t.type === "page") || targets[0]
    ws = new WebSocket(page.webSocketDebuggerUrl)
    let seq = 0
    const pending = new Map()
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = reject
    })
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data)
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg)
          pending.delete(msg.id)
        }
      } catch {}
    }
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++seq
        pending.set(id, resolve)
        try {
          ws.send(JSON.stringify({ id, method, params }))
        } catch {}
      })

    await send("Page.enable")
    await send("Network.enable")

    const evaluate = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      return r?.result?.result?.value
    }

    onLog("请在弹出的浏览器窗口里登录 Sophteam……")
    const startedAt = Date.now()
    const SESSION_KEY = "sophteam.sophnet.session.v1"
    let session = null
    while (true) {
      if (signal?.aborted) throw new Error("cancelled")
      if (Date.now() - startedAt > timeoutMs) throw new Error("登录超时")
      const raw = await evaluate(`(()=>{try{return localStorage.getItem(${JSON.stringify(SESSION_KEY)})}catch{return null}})()`)
      try {
        session = raw ? JSON.parse(raw) : null
      } catch {
        session = null
      }
      if (session?.token) {
        try {
          const vr = await fetch("https://sophteam.sophnet.com/api/is_login", {
            headers: { authorization: `Bearer ${session.token}`, accept: "application/json" },
          })
          const vb = await vr.json().catch(() => null)
          if (vb?.signed_in === true) break
        } catch {}
      }
      await sleep(1200)
    }

    let accountId = "Sophteam"
    let uid = ""
    try {
      const ur = await fetch("https://sophteam.sophnet.com/api/user", {
        headers: { authorization: `Bearer ${session.token}`, accept: "application/json" },
      })
      const ub = await ur.json().catch(() => null)
      accountId = ub?.display_name || ub?.name || ub?.nickname || accountId
      uid = ub?.user_id ? String(ub.user_id) : ""
    } catch {}
    return { type: "success", access: `Bearer ${session.token}`, refresh: session.refreshToken || "", expires: jwtExpiryMs(session.token) || Date.now() + 2 * 60 * 60 * 1000, accountId: String(accountId), uid: uid || undefined, metadata: { source: "browser" } }
  } catch (error) {
    if (error?.name === "AbortError" || /cancelled/.test(String(error?.message))) return { type: "failed", error: "已取消" }
    return { type: "failed", error: String(error?.message || error) }
  } finally {
    try {
      ws?.close()
    } catch {}
    try {
      proc.kill()
    } catch {}
    try {
      fs.rmSync(profile, { recursive: true, force: true })
    } catch {}
  }
}
