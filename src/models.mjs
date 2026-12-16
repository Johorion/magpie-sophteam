import { DEFAULT_CHANNEL_ID, DEFAULT_CHANNEL_NAME, ENDPOINTS, ORIGIN, SDK } from "./context.mjs"
import { apiFetch } from "./chat.mjs"

const input = { text: true, image: false, audio: false, video: false, pdf: false }

export function channelModel(id, name, extra = {}) {
  const title = String(name || id).trim() || id
  return {
    id,
    name: title,
    api: { id, url: `${ORIGIN}/v1`, npm: SDK },
    status: "active",
    limit: { context: 200000, output: 32000 },
    tool_call: false,
    toolcall: false,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: { temperature: false, reasoning: false, toolcall: false, attachment: false, input: { ...input }, output: { text: true, image: false, audio: false, video: false, pdf: false } },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ...extra,
  }
}

export function staticModelMap() {
  return { [DEFAULT_CHANNEL_ID]: channelModel(DEFAULT_CHANNEL_ID, DEFAULT_CHANNEL_NAME) }
}

export function conversationAgentId(item) {
  const peer = item?.peer || {}
  const memberId = String(peer.member_id ?? "").trim()
  return memberId.startsWith("agt_") ? memberId : ""
}

export async function fetchConversationItems(fetchImpl, cred, { signal } = {}) {
  const res = await apiFetch(fetchImpl, `${ENDPOINTS.homeConversations}?limit=100`, { cred, signal })
  if (res.status === 401 || res.status === 403) {
    const error = new Error(`Sophteam 会话列表 ${res.status}`)
    error.signIn = "expired"
    throw error
  }
  if (!res.ok) throw new Error(`Sophteam 会话列表 HTTP ${res.status}`)
  const body = await res.json().catch(() => null)
  const list = Array.isArray(body?.conversations) ? body.conversations : Array.isArray(body?.items) ? body.items : []
  const out = []
  for (const item of list) {
    const id = String(item?.id ?? item?.ch_id ?? item?.channel_id ?? "").trim()
    if (!id) continue
    const name = String(item?.name ?? item?.display_name ?? item?.title ?? id).trim()
    out.push({ id, name, agentId: conversationAgentId(item) })
  }
  return out
}

export async function fetchConversations(fetchImpl, cred, { signal } = {}) {
  const items = await fetchConversationItems(fetchImpl, cred, { signal })
  const out = {}
  for (const it of items) out[it.id] = channelModel(it.id, it.name)
  return out
}

export async function fetchModelCatalogue(fetchImpl, cred, { signal } = {}) {
  const res = await apiFetch(fetchImpl, ENDPOINTS.models, { cred, signal })
  if (!res.ok) throw new Error(`Sophteam 模型目录 HTTP ${res.status}`)
  const body = await res.json().catch(() => null)
  const out = new Map()
  for (const item of Array.isArray(body?.items) ? body.items : []) {
    const id = String(item?.id ?? "").trim()
    if (!id) continue
    out.set(id, {
      displayName: String(item?.display_name ?? item?.label ?? id),
      priceFactor: item?.price_factor ?? null,
    })
  }
  return out
}

export async function fetchAgentModelId(fetchImpl, cred, agentId, { signal } = {}) {
  const res = await apiFetch(fetchImpl, `${ENDPOINTS.agent(agentId)}`, { cred, signal })
  if (!res.ok) return ""
  const body = await res.json().catch(() => null)
  return String(body?.agent?.model ?? body?.agent?.default_model ?? "").trim()
}

export function modelLabelOf(name, meta) {
  const base = String(name || "").trim()
  if (!meta || !meta.displayName) return base
  const factor = Number(meta.priceFactor)
  const suffix = Number.isFinite(factor) && factor > 0 ? ` (${factor}x)` : ""
  return `${base} · ${meta.displayName}${suffix}`
}

export function resolveChannel(models, modelId) {
  const raw = String(modelId ?? "").trim()
  const key = raw.startsWith("sophteam/") ? raw.slice("sophteam/".length) : raw
  if (!key) return null
  if (models && Object.prototype.hasOwnProperty.call(models, key)) return key
  return null
}
