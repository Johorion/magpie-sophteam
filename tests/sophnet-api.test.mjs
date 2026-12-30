import test from "node:test"
import assert from "node:assert/strict"
import { SophteamPlugin, _internal } from "../index.mjs"
import { OPENAPI_BASE, SOPHNET_API_BASE } from "../src/context.mjs"

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const API_KEY = ["sk", "test", "0123456789abcdef0123456789abcdef"].join("-")

function apiBackend({ balanceStatus = 0, chat } = {}) {
  const seen = []
  const fetchImpl = async (input, init = {}) => {
    const url = String(input && input.url ? input.url : input)
    seen.push({ url, method: init.method || "GET", headers: new Headers(init.headers || {}), body: init.body })
    if (url === `${OPENAPI_BASE}/projects/balance`) {
      if (balanceStatus !== 0) return json({ status: 20012, message: "请设置有效的ApiKey", error: { code: "APIKEY_ERROR" } }, balanceStatus)
      return json({ status: 0, result: { currentBalance: 88.5, currentGiftBalance: 8.5, currentBalanceWithoutGift: 80 } })
    }
    if (url.startsWith(`${OPENAPI_BASE}/projects/usage_detail`)) {
      return json({ status: 0, result: { costSummary: 11.5, tokenSummary: 12345 } })
    }
    if (url === `${SOPHNET_API_BASE}/models`) {
      return json({
        data: [
          {
            id: "DeepSeek-V4.1-Flash-1214",
            name: "DeepSeek V4.1 Flash",
            context_length: 1000000,
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
            pricing: { prompt: "0.0000005", completion: "0.000002" },
            top_provider: { max_completion_tokens: 384000 },
            supported_parameters: ["tools", "stream", "reasoning"],
          },
        ],
      })
    }
    if (url === `${SOPHNET_API_BASE}/chat/completions`) {
      if (chat) return chat(init)
      return json({ id: "cmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
    }
    return json({ message: "not found" }, 404)
  }
  return { fetchImpl, seen }
}

const apiAuth = { type: "api", key: API_KEY, metadata: { source: "sophnet-openapi" } }

test("methods 里新增 SophNet API Key 登录方式，authorize 校验 Key", async () => {
  const { fetchImpl, seen } = apiBackend()
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => m.label === "SophNet API Key")
  assert.ok(method)
  assert.equal(method.type, "api")
  assert.ok(method.prompts.some((p) => p.type === "password" && p.key === "apiKey"))
  assert.equal(method.keyless, undefined)
  const ok = await method.authorize({ apiKey: API_KEY })
  assert.equal(ok.type, "success")
  assert.equal(ok.key, API_KEY)
  assert.equal(ok.metadata.source, "sophnet-openapi")
  assert.ok(seen.some((s) => s.url === `${OPENAPI_BASE}/projects/balance` && s.headers.get("authorization") === `Bearer ${API_KEY}`))
  assert.equal(method.prompts[0].validate(""), "API Key 不能为空")
  assert.equal(method.prompts[0].validate(API_KEY), undefined)
})

test("authorize 遇到坏 Key 回 failed", async () => {
  const { fetchImpl } = apiBackend({ balanceStatus: 422 })
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => m.label === "SophNet API Key")
  const bad = await method.authorize({ apiKey: "sk-bad-key" })
  assert.equal(bad.type, "failed")
  assert.match(bad.error, /API Key 校验失败/)
})

test("isSophnetApiKey 区分旧 Cookie / oauth 与 API Key", () => {
  assert.equal(_internal.isSophnetApiKey(apiAuth), true)
  assert.equal(_internal.isSophnetApiKey({ type: "api", key: API_KEY }), true)
  assert.equal(_internal.isSophnetApiKey({ type: "api", key: "sophteam_csrf=...; sid=1" }), false)
  assert.equal(_internal.isSophnetApiKey({ type: "oauth", access: "Bearer eyJhbGciOi" }), false)
  assert.equal(_internal.isSophnetApiKey({ type: "api", key: "Bearer eyJhbGciOi" }), false)
})

test("provider.models API Key 模式从 SophNet /models 返回并映射能力", async () => {
  const { fetchImpl, seen } = apiBackend()
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const out = await plugin.provider.models({ models: {} }, { auth: apiAuth })
  const m = out["DeepSeek-V4.1-Flash-1214"]
  assert.ok(m)
  assert.equal(m.name, "DeepSeek V4.1 Flash")
  assert.equal(m.api.url, SOPHNET_API_BASE)
  assert.equal(m.limit.context, 1000000)
  assert.equal(m.limit.output, 384000)
  assert.equal(m.capabilities.toolcall, true)
  assert.equal(m.capabilities.reasoning, true)
  assert.equal(m.capabilities.input.image, true)
  assert.equal(m.capabilities.temperature, true)
  assert.ok(m.cost.input > 0)
  assert.equal(out.ch_2a989cfd92f44f55a24ea0237d6be415, undefined)
  assert.ok(seen.some((s) => s.url === `${SOPHNET_API_BASE}/models` && s.headers.get("authorization") === `Bearer ${API_KEY}`))
})

test("provider.models API Key 模式上游不给上下文/输出时留 0", async () => {
  const fetchImpl = async (input) => {
    const url = String(input && input.url ? input.url : input)
    if (url === `${SOPHNET_API_BASE}/models`) return json({ data: [{ id: "DeepSeek-V4.1-Flash-1214", object: "model" }] })
    return json({ message: "not found" }, 404)
  }
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const out = await plugin.provider.models({ models: {} }, { auth: apiAuth })
  assert.equal(out["DeepSeek-V4.1-Flash-1214"].limit.context, 0)
  assert.equal(out["DeepSeek-V4.1-Flash-1214"].limit.output, 0)
})

test("loader API Key 模式 baseURL 与转发到 www.sophnet.com/api/open-apis/v1/chat/completions", async () => {
  const { fetchImpl, seen } = apiBackend()
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => apiAuth)
  assert.equal(loader.baseURL, SOPHNET_API_BASE)
  assert.equal(loader.apiKey, API_KEY)
  const res = await loader.fetch(`${SOPHNET_API_BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong" },
    body: JSON.stringify({ model: "sophteam/DeepSeek-V4.1-Flash-1214", stream: false, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, "ok")
  const chat = seen.find((s) => s.url === `${SOPHNET_API_BASE}/chat/completions`)
  assert.ok(chat)
  assert.equal(chat.method, "POST")
  assert.equal(chat.headers.get("authorization"), `Bearer ${API_KEY}`)
  assert.equal(JSON.parse(chat.body).model, "DeepSeek-V4.1-Flash-1214")
})

test("loader API Key 模式流式响应原样透传", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: [DONE]\n\n'
  const { fetchImpl } = apiBackend({
    chat: () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => apiAuth)
  const res = await loader.fetch(`${SOPHNET_API_BASE}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "DeepSeek-V4.1-Flash-1214", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  assert.equal(await res.text(), sse)
})

test("loader API Key 模式坏 Key 归一成 401 session_expired", async () => {
  const { fetchImpl } = apiBackend({
    chat: () => json({ status: 20012, message: "请设置有效的ApiKey", error: { code: "APIKEY_ERROR" } }, 422),
  })
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => apiAuth)
  const res = await loader.fetch(`${SOPHNET_API_BASE}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "DeepSeek-V4.1-Flash-1214", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "session_expired")
})

test("auth.usage API Key 模式查余额与本月用量", async () => {
  const { fetchImpl } = apiBackend()
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl, now: () => Date.parse("2026-12-28T12:00:00+08:00") })
  const usage = await plugin.auth.usage(async () => apiAuth)
  assert.equal(usage.balance, "¥88.5")
  assert.match(usage.user, /^sk-tes…/)
  assert.equal(usage.windows[0].name, "余额")
  assert.equal(usage.windows[0].display, "余额 ¥88.5 · 本月已用 ¥11.5")
  assert.equal(usage.windows[0].used, 11.5)
  assert.equal(usage.windows[0].amount, 11.5)
  assert.equal(usage.windows[0].limit, 100)
  assert.match(usage.windows[1].display, /12,345 tokens/)
})

test("auth.usage API Key 坏 Key 返回 signIn expired", async () => {
  const { fetchImpl } = apiBackend({ balanceStatus: 422 })
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const usage = await plugin.auth.usage(async () => apiAuth)
  assert.equal(usage.signIn, "expired")
  assert.match(usage.error, /API Key 无效或已过期/)
})

test("auth.refresh 对 API Key 账号不做续期", async () => {
  const { fetchImpl } = apiBackend()
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  assert.equal(await plugin.auth.refresh(apiAuth), undefined)
})
