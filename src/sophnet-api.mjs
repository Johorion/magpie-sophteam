import { OPENAPI_BASE, SOPHNET_API_BASE, USER_AGENT } from "./context.mjs"

const API_KEY_META_SOURCE = "sophnet-openapi"

// 新版「SophNet API Key」账号带 metadata.source；旧账号（Cookie / Bearer）不带。
// Cookie 凭证形如 "sophteam_csrf=...; sid=..."，带 = 或 ;；Bearer / JWT 以 Bearer 开头。
// 兜底：type=api 且 key 是无 = 无 ; 的裸串，按 SophNet API Key 处理。
export function isSophnetApiKey(auth) {
  if (!auth || typeof auth !== "object") return false
  if (auth.metadata?.source === API_KEY_META_SOURCE) return true
  if (auth.type !== "api") return false
  const raw = String(auth.key ?? auth.apiKey ?? "").trim()
  if (!raw) return false
  if (/^Bearer\s+/i.test(raw)) return false
  if (raw.includes("=") || raw.includes(";")) return false
  return true
}

export function apiKeyOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  return String(auth.key ?? auth.apiKey ?? "").replace(/^Bearer\s+/i, "").trim()
}

export function maskedKey(key) {
  const raw = String(key ?? "").trim()
  if (!raw) return ""
  if (raw.length <= 10) return "sophnet-key"
  return `${raw.slice(0, 6)}…${raw.slice(-4)}`
}

function authHeaders(key) {
  return { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": USER_AGENT }
}

export async function validateSophnetKey(key, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(`${OPENAPI_BASE}/projects/balance`, {
    headers: authHeaders(key),
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) return { ok: false, status: res.status }
  const body = await res.json().catch(() => null)
  return { ok: body?.status === 0, status: res.status }
}

function inputFlags(list) {
  const set = new Set((Array.isArray(list) ? list : ["text"]).map((v) => String(v).toLowerCase()))
  return {
    text: set.has("text") || set.size === 0,
    image: set.has("image"),
    audio: set.has("audio"),
    video: set.has("video"),
    pdf: set.has("pdf"),
  }
}

// SophNet /models 条目是 OpenRouter 风格：{ id, name, context_length, architecture,
// pricing, top_provider, supported_parameters } → OpenCode / magpie 模型条目。
export function modelEntryOf(raw) {
  const id = String(raw?.id ?? "").trim()
  if (!id) return null
  const name = String(raw?.name ?? id).trim() || id
  const arch = raw?.architecture ?? {}
  const inputs = Array.isArray(arch.input_modalities) && arch.input_modalities.length ? arch.input_modalities : ["text"]
  const outputs = Array.isArray(arch.output_modalities) && arch.output_modalities.length ? arch.output_modalities : ["text"]
  const flags = inputFlags(inputs)
  const attachment = flags.image || flags.audio || flags.video || flags.pdf
  const params = Array.isArray(raw?.supported_parameters) ? raw.supported_parameters : []
  const reasoning = params.includes("reasoning") || params.includes("include_reasoning") || params.includes("reasoning_effort")
  const toolcall = params.includes("tools")
  const context = Number(raw?.context_length || raw?.top_provider?.context_length || 0) || 128000
  const output = Number(raw?.top_provider?.max_completion_tokens || 0) || 128000
  const pricing = raw?.pricing ?? {}
  const perMillion = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : 0
  }
  return {
    id,
    name,
    api: { id, url: SOPHNET_API_BASE, npm: "@ai-sdk/openai-compatible" },
    status: "active",
    limit: { context, output },
    tool_call: toolcall,
    toolcall,
    attachment,
    modalities: { input: [...inputs], output: [...outputs] },
    capabilities: {
      temperature: true,
      reasoning,
      toolcall,
      attachment,
      input: { ...flags },
      output: {
        text: outputs.includes("text"),
        image: outputs.includes("image"),
        audio: outputs.includes("audio"),
        video: outputs.includes("video"),
        pdf: outputs.includes("pdf"),
      },
    },
    cost: { input: perMillion(pricing.prompt), output: perMillion(pricing.completion), cache: { read: 0, write: 0 } },
    ...(reasoning ? { variants: { low: {}, medium: {}, high: {} } } : {}),
  }
}

export async function fetchSophnetModels(key, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(`${SOPHNET_API_BASE}/models`, {
    headers: authHeaders(key),
    ...(signal ? { signal } : {}),
  })
  if (res.status === 401 || res.status === 403) {
    const error = new Error(`SophNet /models ${res.status}`)
    error.status = res.status
    error.signIn = "expired"
    throw error
  }
  if (!res.ok) throw new Error(`SophNet /models ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json().catch(() => null)
  const list = Array.isArray(body?.data) ? body.data : []
  return list.filter((m) => m && String(m?.id ?? "").trim())
}

function errorBody(code, message) {
  return { error: { code, message: String(message || code), type: "sophnet_error", param: null } }
}

function jsonError(status, code, message) {
  return new Response(JSON.stringify(errorBody(code, message)), { status, headers: { "content-type": "application/json" } })
}

function classifyStatus(status, bodyText) {
  const text = String(bodyText || "")
  if (status === 401 || status === 403 || status === 422) return "session_expired"
  if (status === 402 || /balance|余额|欠费|insufficient/i.test(text)) return "insufficient_balance"
  if (status === 404) return "model_not_found"
  if (status === 429) return "rate_limited"
  if (status === 400) return "invalid_request"
  if (status === 501) return "not_implemented"
  if (status >= 500) return "upstream_unavailable"
  return "upstream_error"
}

async function normalizeErrorResponse(res) {
  const text = await res.text().catch(() => "")
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {}
  const message = String(parsed?.message ?? parsed?.msg ?? parsed?.error?.message ?? "").trim()
  const platformCode = parsed?.error?.code ?? parsed?.code ?? (parsed?.status !== undefined ? String(parsed.status) : "")
  const apiKeyError = String(platformCode) === "APIKEY_ERROR" || /ApiKey|api key/i.test(`${message} ${typeof parsed?.error === "string" ? parsed.error : ""}`)
  if (apiKeyError || res.status === 401 || res.status === 403) {
    return jsonError(401, "session_expired", message || "SophNet API Key 无效或已过期，请重新登录")
  }
  if (parsed?.error && typeof parsed.error === "object") {
    const error = { ...parsed.error }
    if (!error.code) error.code = classifyStatus(res.status, text)
    const headers = { "content-type": "application/json" }
    if (res.headers?.get?.("retry-after")) headers["retry-after"] = res.headers.get("retry-after")
    return new Response(JSON.stringify({ ...parsed, error }), { status: res.status, headers })
  }
  if (!parsed || typeof parsed !== "object") {
    return new Response(text, { status: res.status, headers: { "content-type": res.headers?.get?.("content-type") || "text/plain; charset=utf-8" } })
  }
  return new Response(JSON.stringify(errorBody(classifyStatus(res.status, text), message || `SophNet HTTP ${res.status}`)), {
    status: res.status,
    headers: { "content-type": "application/json" },
  })
}

function apiPathOf(url) {
  const m = String(url || "").match(/\/(chat\/completions|models)(\?[^#]*)?$/)
  return m ? `/${m[1]}${m[2] || ""}` : ""
}

// API 模式：把 host 发来的 OpenCode 请求转发到 SophNet 开放平台 OpenAI 兼容端点。
// 支持流式（Response 原样透传）；模型 id 去掉可能残留的 "sophteam/" 前缀。
export async function proxySophnetApi(fetchImpl, key, input, init = {}, { baseUrl = SOPHNET_API_BASE } = {}) {
  const url = String(input && input.url ? input.url : input)
  const path = apiPathOf(url)
  if (!path) return jsonError(501, "not_implemented", `SophNet API 模式不代理 ${url}`)
  const headers = new Headers(init.headers || undefined)
  headers.set("authorization", `Bearer ${key}`)
  headers.set("accept", headers.get("accept") || "application/json")
  headers.set("user-agent", USER_AGENT)
  headers.delete("host")
  headers.delete("content-length")
  let body = init.body
  if (/\/chat\/completions/.test(path) && typeof body === "string") {
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return jsonError(400, "invalid_request", "请求体不是合法 JSON")
    }
    if (parsed && typeof parsed === "object" && typeof parsed.model === "string" && parsed.model.startsWith("sophteam/")) {
      parsed.model = parsed.model.slice("sophteam/".length)
      body = JSON.stringify(parsed)
    }
  }
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}${path}`, {
    method: init.method || (body !== undefined && body !== null ? "POST" : "GET"),
    headers,
    ...(body !== undefined && body !== null ? { body } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  })
  if (res.ok) return res
  return normalizeErrorResponse(res)
}

function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string" && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function dateText(d) {
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export async function fetchSophnetBalance(key, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(`${OPENAPI_BASE}/projects/balance`, { headers: authHeaders(key), ...(signal ? { signal } : {}) })
  if (res.status === 401 || res.status === 403 || res.status === 422) {
    const body = await res.json().catch(() => null)
    const error = new Error(body?.message || `SophNet 余额查询 ${res.status}`)
    error.status = res.status
    error.signIn = "expired"
    throw error
  }
  if (!res.ok) throw new Error(`SophNet 余额查询 HTTP ${res.status}`)
  const body = await res.json().catch(() => null)
  if (!body || body.status !== 0) throw new Error(`SophNet 余额查询失败：${body?.message || "未知错误"}`)
  return body.result || {}
}

export async function fetchSophnetMonthUsage(key, { fetchImpl = globalThis.fetch, now = () => new Date(), signal } = {}) {
  const today = now()
  const begin = new Date(today.getFullYear(), today.getMonth(), 1)
  const url = `${OPENAPI_BASE}/projects/usage_detail?beginTime=${dateText(begin)}&endTime=${dateText(today)}`
  const res = await fetchImpl(url, { headers: authHeaders(key), ...(signal ? { signal } : {}) })
  if (res.status === 401 || res.status === 403 || res.status === 422) {
    const error = new Error(`SophNet 用量查询 ${res.status}`)
    error.status = res.status
    error.signIn = "expired"
    throw error
  }
  if (!res.ok) throw new Error(`SophNet 用量查询 HTTP ${res.status}`)
  const body = await res.json().catch(() => null)
  if (!body || body.status !== 0) throw new Error(`SophNet 用量查询失败：${body?.message || "未知错误"}`)
  return body.result || {}
}

export function buildSophnetUsage({ balance, monthUsage } = {}) {
  const windows = []
  const current = num(balance?.currentBalance)
  const gift = num(balance?.currentGiftBalance)
  const spend = num(monthUsage?.costSummary)
  const tokens = num(monthUsage?.tokenSummary)

  if (current !== undefined) {
    const spent = spend !== undefined ? Math.max(0, spend) : 0
    const total = current + spent
    const used = total > 0 ? round2((spent / total) * 100) : 0
    windows.push({
      name: "余额",
      used,
      amount: round2(spent),
      limit: round2(total),
      unit: "元",
      display: spend !== undefined ? `余额 ¥${round2(current)} · 本月已用 ¥${round2(spent)}` : `余额 ¥${round2(current)}`,
      ...(gift !== undefined && gift > 0 ? { note: `含赠送 ¥${round2(gift)}` } : {}),
    })
  }

  if (tokens !== undefined && tokens > 0) {
    windows.push({ name: "本月 Token", aside: true, display: `${tokens.toLocaleString("en-US")} tokens` })
  }

  const result = {
    ...(current !== undefined ? { balance: `¥${round2(current)}` } : {}),
    windows,
  }
  if (current === undefined && windows.length === 0) {
    return { ...result, error: "SophNet 未返回余额信息", windows: [] }
  }
  return result
}

export async function readSophnetUsage(key, { fetchImpl = globalThis.fetch, now = () => new Date(), signal } = {}) {
  const balance = await fetchSophnetBalance(key, { fetchImpl, signal })
  let monthUsage
  try {
    monthUsage = await fetchSophnetMonthUsage(key, { fetchImpl, now, signal })
  } catch (error) {
    if (error?.signIn === "expired") throw error
    monthUsage = undefined
  }
  return buildSophnetUsage({ balance, monthUsage })
}
