import { randomUUID } from "node:crypto"
import { ENDPOINTS, ORIGIN } from "./context.mjs"

export function signInExpired(message) {
  const error = new Error(String(message || "Sophteam 登录态失效，请重新粘贴 Cookie"))
  error.signIn = "expired"
  return error
}

export function cookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader || "").split(";")) {
    const index = part.indexOf("=")
    if (index < 0) continue
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim())
  }
  return ""
}

export function authHeadersOf(cred) {
  const raw = String(cred || "").trim()
  if (!raw) return {}
  if (/^Bearer\s+/i.test(raw)) return { authorization: raw }
  const csrf = cookieValue(raw, "sophteam_csrf")
  return { cookie: raw, ...(csrf ? { "X-CSRF-Token": csrf } : {}) }
}

export async function apiFetch(fetchImpl, pathOrUrl, { cred, method = "GET", body, signal, headers } = {}) {
  const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${ORIGIN}${pathOrUrl}`
  const merged = new Headers({
    accept: "application/json",
    origin: ORIGIN,
    referer: `${ORIGIN}/`,
    "user-agent": "magpie-sophteam/0.1.0",
    ...authHeadersOf(cred),
    ...(headers || {}),
  })
  if (body !== undefined) merged.set("content-type", "application/json")
  return fetchImpl(url, {
    method,
    headers: merged,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  })
}

export function textOfContent(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text
          if (typeof part.content === "string") return part.content
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return content === undefined || content === null ? "" : String(content)
}

export function promptTextOf(messages) {
  const list = Array.isArray(messages) ? messages : []
  const system = list.filter((m) => m && m.role === "system").map((m) => textOfContent(m.content)).filter(Boolean).join("\n\n")
  const rest = list.filter((m) => m && m.role !== "system")
  if (rest.length === 1 && rest[0].role === "user") {
    const only = textOfContent(rest[0].content)
    return system ? `${system}\n\n${only}` : only
  }
  const lines = rest
    .map((m) => {
      const who = m.role === "assistant" ? "assistant" : m.role === "user" ? "user" : String(m.role || "user")
      return `${who}: ${textOfContent(m.content)}`
    })
    .filter(Boolean)
    .join("\n")
  return system ? `${system}\n\n${lines}` : lines
}

function messageListOf(body) {
  if (!body) return []
  if (Array.isArray(body.items)) return body.items
  if (Array.isArray(body.messages)) return body.messages
  if (Array.isArray(body.data)) return body.data
  return Array.isArray(body) ? body : []
}

function sortKeyOf(message) {
  const n = Number(message?.seq ?? message?.comet_seq ?? message?.server_seq)
  if (Number.isFinite(n) && n > 0) return n
  const t = Date.parse(String(message?.sent_at ?? message?.created_at ?? message?.createdAt ?? ""))
  return Number.isFinite(t) ? t : undefined
}

export function sortMessages(items) {
  const list = [...items]
  const keys = list.map(sortKeyOf)
  if (keys.every((k) => k !== undefined)) {
    return list
      .map((message, index) => ({ message, key: keys[index], index }))
      .sort((a, b) => a.key - b.key || a.index - b.index)
      .map((entry) => entry.message)
  }
  return list.reverse()
}

function isAgentMessage(message) {
  const sender = message?.sender || message?.author || {}
  const kind = sender.member_kind ?? sender.kind ?? sender.type
  return kind === "agent"
}

function messageIdOf(message) {
  return String(message?.message_id ?? message?.id ?? message?.comet_message_id ?? "")
}

export async function listMessages(fetchImpl, cred, channelId, { limit = 30, signal } = {}) {
  const res = await apiFetch(fetchImpl, `${ENDPOINTS.channelMessages(channelId)}?limit=${limit}`, { cred, signal })
  if (res.status === 401 || res.status === 403) throw signInExpired(`Sophteam 消息列表 ${res.status}`)
  if (!res.ok) throw new Error(`Sophteam 消息列表 HTTP ${res.status}`)
  const body = await res.json().catch(() => null)
  return sortMessages(messageListOf(body))
}

export async function sendMessage(fetchImpl, cred, channelId, text, { muid, signal } = {}) {
  const res = await apiFetch(fetchImpl, ENDPOINTS.sendMessage, {
    cred,
    method: "POST",
    body: { ch_id: channelId, text, muid: muid || randomUUID(), kind: "text", client_ts: Date.now() },
    signal,
  })
  if (res.status === 401 || res.status === 403) throw signInExpired(`Sophteam 发送消息 ${res.status}`)
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`Sophteam 发送消息 HTTP ${res.status}: ${body?.message || body?.error?.message || ""}`.trim())
  return body || {}
}

export async function waitForReply(fetchImpl, cred, channelId, options = {}) {
  const {
    beforeIds = new Set(),
    sentMessageId = "",
    signal,
    pollMs = 1200,
    idlePolls = 3,
    timeoutMs = 120000,
    onDelta,
  } = options
  const startedAt = Date.now()
  let lastText = ""
  let stablePolls = 0
  let polls = 0
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    const items = await listMessages(fetchImpl, cred, channelId, { limit: 30, signal })
    const fresh = items.filter((message) => {
      const id = messageIdOf(message)
      if (!id || beforeIds.has(id) || id === sentMessageId) return false
      return isAgentMessage(message)
    })
    const text = fresh.map((message) => String(message?.text ?? "")).filter(Boolean).join("\n").trim()
    if (text !== lastText) {
      const delta = text.startsWith(lastText) ? text.slice(lastText.length) : text
      lastText = text
      stablePolls = 0
      if (delta && typeof onDelta === "function") onDelta(delta)
    } else {
      stablePolls += 1
    }
    polls += 1
    if (lastText && stablePolls >= idlePolls) break
    if (Date.now() - startedAt > timeoutMs) {
      if (lastText) break
      throw new Error("Sophteam 等待 Agent 回复超时")
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  return lastText
}

export async function chatOnce(fetchImpl, cred, channelId, promptText, options = {}) {
  const { signal, onDelta, pollMs, idlePolls, timeoutMs } = options
  const before = await listMessages(fetchImpl, cred, channelId, { limit: 30, signal })
  const beforeIds = new Set(before.map(messageIdOf).filter(Boolean))
  const muid = randomUUID()
  const sent = await sendMessage(fetchImpl, cred, channelId, promptText, { muid, signal })
  const sentMessageId = String(sent?.message_id ?? sent?.comet_message_id ?? sent?.id ?? "")
  const text = await waitForReply(fetchImpl, cred, channelId, { beforeIds, sentMessageId, signal, onDelta, pollMs, idlePolls, timeoutMs })
  return { text, messageId: sentMessageId, muid }
}
