import { randomUUID } from "node:crypto"
import {
  API_BASE,
  DEFAULT_CHANNEL_ID,
  ICON,
  ORIGIN,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  SOPHNET_API_BASE,
  USER_AGENT,
  WEBSITE,
} from "./src/context.mjs"
import { chatOnce, listMessages, promptTextOf, sendMessage, sortMessages, waitForReply } from "./src/chat.mjs"
import { channelModel, fetchAgentModelId, fetchConversationItems, fetchConversations, fetchModelCatalogue, fetchSophnetModelCatalog, modelLabelOf, modelLimitOf, resolveChannel, staticModelMap } from "./src/models.mjs"
import { browserLogin } from "./src/browser-login.mjs"
import { readUsage } from "./src/usage.mjs"
import { importFromDesktop, readDesktopAuth } from "./src/desktop-import.mjs"
import { jwtExpiryMs, refreshLoginSession, sessionFromRefresh } from "./src/session-refresh.mjs"
import {
  apiKeyOf,
  buildSophnetUsage,
  fetchSophnetModels,
  isSophnetApiKey,
  maskedKey,
  modelEntryOf,
  proxySophnetApi,
  readSophnetUsage,
  validateSophnetKey,
} from "./src/sophnet-api.mjs"

const VERSION = "0.2.1"
const LOGIN_URL = "https://sophteam.sophnet.com/?invite=QEN29U"

function forwardSignal(source, controller) {
  if (typeof source?.addEventListener === "function") {
    if (source.aborted) {
      controller.abort()
      return
    }
    source.addEventListener("abort", () => controller.abort(), { once: true })
    return
  }
  if (source?.aborted === true) controller.abort()
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 4))
}

function credentialOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  return String(auth.key ?? auth.apiKey ?? auth.access ?? "").trim()
}

function errorResponse(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message: String(message || code), type: "sophteam_error", param: null } }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

async function handleChatRequest(fetchImpl, cred, channelId, body, init, timing) {
  const promptText = promptTextOf(body?.messages)
  if (!promptText) return errorResponse(400, "invalid_request", "messages 里没有可发送的文本")
  const model = String(body?.model || channelId)
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(timing.now() / 1000)
  const stream = body?.stream === true
  const signal = init?.signal

  const before = await listMessages(fetchImpl, cred, channelId, { limit: 30, signal })
  const beforeIds = new Set(before.map((m) => String(m?.message_id ?? m?.id ?? "")).filter(Boolean))
  const sent = await sendMessage(fetchImpl, cred, channelId, promptText, { signal })
  const sentId = String(sent?.message_id ?? sent?.comet_message_id ?? sent?.id ?? "")
  const waitOptions = { beforeIds, sentMessageId: sentId, signal, pollMs: timing.pollMs, idlePolls: timing.idlePolls, timeoutMs: timing.timeoutMs }

  if (!stream) {
    const text = await waitForReply(fetchImpl, cred, channelId, waitOptions)
    const usage = { prompt_tokens: estimateTokens(promptText), completion_tokens: estimateTokens(text), total_tokens: estimateTokens(promptText) + estimateTokens(text) }
    return new Response(
      JSON.stringify({ id, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }

  const encoder = new TextEncoder()
  const streamBody = new ReadableStream({
    async start(controller) {
      const push = (payload) => {
        try {
          controller.enqueue(encoder.encode(sse(payload)))
        } catch {}
      }
      push({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })
      try {
        await waitForReply(fetchImpl, cred, channelId, {
          ...waitOptions,
          onDelta: (delta) => push({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] }),
        })
        push({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
        try {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        } catch {}
      } catch (error) {
        push({ error: { code: "upstream_error", message: String(error?.message || error) } })
        try {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        } catch {}
      } finally {
        try {
          controller.close()
        } catch {}
      }
    },
  })
  return new Response(streamBody, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}

export const SophteamPlugin = async (_input = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const timing = {
    now: typeof options?.now === "function" ? options.now : () => Date.now(),
    pollMs: Number.isFinite(options?.pollMs) ? options.pollMs : 1200,
    idlePolls: Number.isFinite(options?.idlePolls) ? options.idlePolls : 3,
    timeoutMs: Number.isFinite(options?.timeoutMs) ? options.timeoutMs : 120000,
  }
  const baseUrl = String(options?.baseUrl || `${ORIGIN}/v1`).replace(/\/+$/, "")
  const sophnetBaseUrl = String(options?.apiBaseUrl || SOPHNET_API_BASE).replace(/\/+$/, "")
  const client = _input?.client

  // 0.1.8 及以前登录的账号是 api 型（key + metadata.refreshToken）。magpie 只对 oauth 型账号
  // 自动续期（host 的 renewAt 要求 type === "oauth"）。第一次用到旧账号时用 refreshToken 换一张
  // 新票，并用 client.auth.set 把记录改写成 oauth 型 —— 不用重新登录，之后走自动续期。
  const upgradeLegacyAuth = async (auth) => {
    if (!auth || auth.type !== "api" || !auth.metadata?.refreshToken) return auth
    try {
      const next = await refreshLoginSession(fetchImpl, auth.metadata.refreshToken)
      const upgraded = {
        type: "oauth",
        access: `Bearer ${next.token}`,
        refresh: next.refreshToken,
        expires: next.expires,
        ...(auth.accountId ? { accountId: auth.accountId } : {}),
        ...(auth.uid ? { uid: auth.uid } : {}),
        ...(auth.metadata ? { metadata: auth.metadata } : {}),
      }
      if (typeof client?.auth?.set === "function") await client.auth.set({ path: { id: PROVIDER }, body: upgraded })
      return upgraded
    } catch {
      return auth
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: baseUrl,
        website: WEBSITE,
        models: staticModelMap(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      refreshLead: 15 * 60_000,
      keepAlive: true,

      methods: [
        {
          type: "oauth",
          label: "浏览器登录",
          labels: { en: "Sign in with browser", zh: "浏览器登录" },
          authorize(_inputs, { signal } = {}) {
            const controller = new AbortController()
            forwardSignal(signal, controller)
            const pending = browserLogin({ signal: controller.signal })
            return {
              url: LOGIN_URL,
              instructions: "在弹出的浏览器窗口里登录 Sophteam，登录成功后自动完成。",
              method: "auto",
              opened: true,
              callback(_code, options) {
                forwardSignal(options?.signal ?? options, controller)
                return pending
              },
            }
          },
        },
        {
          type: "api",
          keyless: true,
          label: "从本机 SophCode 客户端导入",
          labels: { en: "Import from SophCode desktop" },
          async authorize(_inputs, opts = {}) {
            try {
              return await importFromDesktop()
            } catch (error) {
              return { type: "failed", error: String(error?.message || error) }
            }
          },
        },
        {
          type: "api",
          label: "SophNet API Key",
          labels: { en: "SophNet API Key", zh: "SophNet API Key" },
          placeholder: "粘贴 SophNet API Key（sk-…）",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "粘贴 SophNet 开放平台 API Key",
              messages: { zh: "粘贴 SophNet 开放平台 API Key", en: "Paste your SophNet API key" },
              placeholder: "sk-…",
              validate: (value) => (String(value || "").trim() ? undefined : "API Key 不能为空"),
            },
          ],
          async authorize(inputs = {}, { signal } = {}) {
            const key = String(inputs?.apiKey ?? "").replace(/^Bearer\s+/i, "").trim()
            if (!key) return { type: "failed", error: "API Key 不能为空" }
            try {
              const check = await validateSophnetKey(key, { fetchImpl, signal })
              if (!check.ok) {
                return {
                  type: "failed",
                  error: check.status === 401 || check.status === 403 || check.status === 422
                    ? "API Key 校验失败：Key 无效或已失效"
                    : `API Key 校验失败（HTTP ${check.status}）`,
                }
              }
            } catch (error) {
              return { type: "failed", error: `API Key 校验失败：${String(error?.message || error)}` }
            }
            return { type: "success", key, metadata: { source: "sophnet-openapi" } }
          },
        },
      ],

      async refresh(auth) {
        if (isSophnetApiKey(auth)) return undefined
        const refreshToken = String(auth?.refresh || auth?.metadata?.refreshToken || "").trim()
        if (refreshToken) {
          const next = await refreshLoginSession(fetchImpl, refreshToken)
          return { access: `Bearer ${next.token}`, refresh: next.refreshToken, expires: next.expires }
        }
        if (auth?.type !== "api") return undefined
        try {
          const fresh = await readDesktopAuth()
          if (!fresh || !fresh.token) return undefined
          const access = `Bearer ${fresh.token}`
          if (auth?.access === access || auth?.key === access) return undefined
          return { access, key: access, refresh: fresh.refreshToken || "", expires: fresh.expires || jwtExpiryMs(fresh.token) || undefined }
        } catch {
          return undefined
        }
      },

      async usage(getAuth) {
        let auth = (await getAuth()) || {}
        auth = await upgradeLegacyAuth(auth)
        const cred = credentialOf(auth)
        if (!cred) return { error: "尚未登录 Sophteam：请先登录", windows: [] }
        if (isSophnetApiKey(auth)) {
          try {
            const usage = await readSophnetUsage(cred, { fetchImpl, now: () => new Date(timing.now()) })
            return { user: maskedKey(cred), ...usage }
          } catch (error) {
            if (error?.signIn === "expired") return { error: "SophNet API Key 无效或已过期，请重新登录", windows: [], signIn: "expired" }
            return { error: `SophNet 额度查询失败：${(error && error.message) || error}`, windows: [] }
          }
        }
        try {
          return await readUsage(fetchImpl, cred)
        } catch (error) {
          if (error?.signIn === "expired") return { error: "Sophteam 登录已过期，请重新登录", windows: [], signIn: "expired" }
          return { error: `Sophteam 额度查询失败：${(error && error.message) || error}`, windows: [] }
        }
      },

      async loader(getAuth) {
        let auth = (await getAuth()) || {}
        auth = await upgradeLegacyAuth(auth)
        const cred = credentialOf(auth)
        if (isSophnetApiKey(auth)) {
          return {
            baseURL: sophnetBaseUrl,
            apiKey: cred,
            headers: { "user-agent": USER_AGENT },
            async fetch(input, init) {
              if (!cred) return errorResponse(401, "sign_in_required", "尚未登录 Sophteam：请先粘贴 SophNet API Key")
              try {
                return await proxySophnetApi(fetchImpl, cred, input, init, { baseUrl: sophnetBaseUrl })
              } catch (error) {
                if (error?.name === "AbortError") return errorResponse(499, "client_canceled", "请求已取消")
                if (error?.signIn === "expired") return errorResponse(401, "session_expired", error.message)
                return errorResponse(502, "upstream_error", String(error?.message || error))
              }
            },
          }
        }
        return {
          baseURL: baseUrl,
          apiKey: cred,
          headers: { "user-agent": USER_AGENT },
          async fetch(input, init) {
            const url = String(input && input.url ? input.url : input)
            if (!/\/chat\/completions/.test(url)) {
              if (!/\/models/.test(url)) return errorResponse(501, "not_implemented", `Sophteam 插件不代理 ${url}`)
              const models = await fetchConversations(fetchImpl, cred, { signal: init?.signal }).catch(() => null)
              const data = Object.keys(models || staticModelMap()).map((id) => ({ id, object: "model", owned_by: PROVIDER }))
              return new Response(JSON.stringify({ object: "list", data }), { status: 200, headers: { "content-type": "application/json" } })
            }
            if (!cred) return errorResponse(401, "sign_in_required", "尚未登录 Sophteam：请先登录")
            let body
            try {
              body = JSON.parse(String(init?.body || "{}"))
            } catch {
              return errorResponse(400, "invalid_request", "请求体不是合法 JSON")
            }
            const rawModel = String(body?.model || "").trim()
            const channelId = rawModel.startsWith("sophteam/") ? rawModel.slice("sophteam/".length) : rawModel
            if (!/^ch_[A-Za-z0-9_-]+$/.test(channelId)) return errorResponse(404, "model_not_found", `不是有效的 Sophteam 频道 id：${rawModel || "(空)"}`)
            try {
              return await handleChatRequest(fetchImpl, cred, channelId, body, init, timing)
            } catch (error) {
              if (error?.signIn === "expired") return errorResponse(401, "session_expired", error.message)
              if (error?.name === "AbortError") return errorResponse(499, "client_canceled", "请求已取消")
              if (error?.status === 404) return errorResponse(404, "model_not_found", error.message)
              return errorResponse(502, "upstream_error", String(error?.message || error))
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (isSophnetApiKey(auth)) {
          const key = apiKeyOf(auth)
          if (!key) return provider.models
          try {
            const list = await fetchSophnetModels(key, { fetchImpl })
            if (!list.length) return provider.models
            const out = {}
            for (const item of list) {
              const entry = modelEntryOf(item)
              if (!entry) continue
              out[entry.id] = entry
            }
            return Object.keys(out).length ? out : provider.models
          } catch (error) {
            if (error?.signIn === "expired") {
              const expired = new Error("SophNet API Key 无效或已过期，请重新登录")
              expired.signIn = "expired"
              throw expired
            }
            return provider.models
          }
        }
        const cred = credentialOf(auth)
        if (!cred) return provider.models
        try {
          const items = await fetchConversationItems(fetchImpl, cred)
          if (!items.length) return provider.models
          let catalogue = new Map()
          try {
            catalogue = await fetchModelCatalogue(fetchImpl, cred)
          } catch {}
          let catalog = new Map()
          try {
            catalog = await fetchSophnetModelCatalog(fetchImpl, cred)
          } catch {}
          const entries = await Promise.all(
            items.map(async (item) => {
              let label = item.name
              let limit = null
              if (item.agentId) {
                try {
                  const modelId = await fetchAgentModelId(fetchImpl, cred, item.agentId)
                  const meta = catalogue.get(modelId)
                  if (meta) label = modelLabelOf(item.name, meta)
                  limit = modelLimitOf(meta?.displayName ?? modelId, catalog)
                } catch {}
              }
              return [item.id, channelModel(item.id, label, limit ? { limit } : {})]
            }),
          )
          const live = Object.fromEntries(entries)
          const merged = { ...(provider.models || {}), ...live }
          return Object.keys(merged).length ? merged : provider.models
        } catch (error) {
          if (error?.signIn === "expired") {
            const expired = new Error("Sophteam 登录已失效，请重新登录")
            expired.signIn = "expired"
            throw expired
          }
          return provider.models
        }
      },
    },

    "chat.headers": async (input, output) => {
      if (input?.model?.providerID !== PROVIDER) return
      output.headers["x-sophnet-client"] = `magpie-sophteam/${VERSION}`
    },
  }
}

export const _internal = {
  VERSION,
  API_BASE,
  SOPHNET_API_BASE,
  estimateTokens,
  credentialOf,
  promptTextOf,
  sortMessages,
  sendMessage,
  listMessages,
  waitForReply,
  chatOnce,
  staticModelMap,
  resolveChannel,
  fetchConversations,
  fetchConversationItems,
  fetchModelCatalogue,
  fetchSophnetModelCatalog,
  modelLimitOf,
  fetchAgentModelId,
  modelLabelOf,
  browserLogin,
  jwtExpiryMs,
  refreshLoginSession,
  sessionFromRefresh,
  isSophnetApiKey,
  apiKeyOf,
  maskedKey,
  modelEntryOf,
  fetchSophnetModels,
  proxySophnetApi,
  validateSophnetKey,
  buildSophnetUsage,
  readSophnetUsage,
}
