import { ORIGIN } from "./context.mjs"
import { signInExpired } from "./chat.mjs"

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000

export function jwtExpiryMs(token) {
  try {
    const part = String(token || "").split(".")[1]
    if (!part) return 0
    const payload = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"))
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export function sessionFromRefresh(data) {
  const result = data && typeof data === "object" ? (data.result ?? data) : null
  const token = result && typeof result.token === "string" ? result.token : ""
  if (!token) return null
  const refreshToken = typeof result.refreshToken === "string" && result.refreshToken ? result.refreshToken : ""
  const expires = toMs(result.expires) || jwtExpiryMs(token) || 0
  const refreshExpires = toMs(result.refreshExpires) || 0
  return { token, refreshToken, expires: expires || 0, refreshExpires }
}

export async function refreshLoginSession(fetchImpl, refreshToken, { signal } = {}) {
  const value = String(refreshToken || "").trim()
  if (!value) throw new Error("Sophteam 登录缺少 refreshToken，无法续期")
  const res = await fetchImpl(`${ORIGIN}/api/sys/login/refresh`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: ORIGIN,
      referer: `${ORIGIN}/`,
      "user-agent": "magpie-sophteam/0.1.9",
    },
    body: JSON.stringify({ refreshToken: value }),
    ...(signal ? { signal } : {}),
  })
  let data = null
  try {
    data = await res.json()
  } catch {}
  const status = Number(data?.status)
  if (res.status === 401 || res.status === 403 || status === 401 || status === 10023 || status === 10025) {
    throw signInExpired("Sophteam 登录已失效，请重新登录")
  }
  const okStatus = data?.status === undefined || status === 0 || status === 200
  const session = sessionFromRefresh(data)
  if (!res.ok || !okStatus || !session?.token) {
    throw new Error(`Sophteam 登录续期失败：HTTP ${res.status}${data?.message ? " " + data.message : ""}`)
  }
  return {
    token: session.token,
    refreshToken: session.refreshToken || value,
    expires: session.expires || Date.now() + DEFAULT_TTL_MS,
    refreshExpires: session.refreshExpires || 0,
  }
}
