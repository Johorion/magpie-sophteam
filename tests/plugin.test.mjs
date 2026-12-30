import test from "node:test"
import assert from "node:assert/strict"
import { SophteamPlugin, _internal } from "../index.mjs"
import { decryptV10, parseBusinessAuth } from "../src/desktop-import.mjs"

const CH = "ch_2a989cfd92f44f55a24ea0237d6be415"

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function fakeBackend({ pendingGets = 1 } = {}) {
  const state = { items: [{ message_id: "m0", ch_id: CH, text: "旧消息", sender: { member_id: "a1", member_kind: "agent", display_name: "Old" } }], sends: [], replyAfter: pendingGets }
  const fetchImpl = async (input, init = {}) => {
    const url = String(input && input.url ? input.url : input)
    if (url.includes("/messages/send")) {
      const body = JSON.parse(String(init.body))
      state.sends.push(body)
      state.items.push({ message_id: "m-human", ch_id: body.ch_id, text: body.text, sender: { member_id: "me", member_kind: "human", display_name: "我" } })
      return json({ message_id: "m-human" })
    }
    if (url.includes("/channels/") && url.includes("/messages")) {
      if (state.replyAfter <= 0) {
        if (!state.items.some((m) => m.message_id === "m-agent")) {
          state.items.push({ message_id: "m-agent", ch_id: CH, text: "这是 Agent 的回复", sender: { member_id: "a1", member_kind: "agent", display_name: "Agent" } })
        }
      } else state.replyAfter -= 1
      return json({ items: [...state.items].reverse() })
    }
    if (url.includes("/home/conversations")) {
      return json({ conversations: [{ ch_id: CH, name: "测试频道" }] })
    }
    return json({ message: "not found" }, 404)
  }
  return { fetchImpl, state }
}

test("config 声明 sophteam 频道模型", async () => {
  const plugin = await SophteamPlugin({}, { fetch: fakeBackend().fetchImpl })
  const cfg = {}
  await plugin.config(cfg)
  const p = cfg.provider.sophteam
  assert.equal(p.name, "Sophteam")
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.ok(p.models[CH])
  assert.deepEqual(p.models[CH].modalities.input, ["text"])
  assert.equal(p.models[CH].capabilities.input.image, false)
})

test("promptTextOf 拼接 system 与多轮对话", () => {
  const text = _internal.promptTextOf([
    { role: "system", content: "你是助手" },
    { role: "user", content: "你好" },
    { role: "assistant", content: "嗨" },
    { role: "user", content: [{ type: "text", text: "在吗" }] },
  ])
  assert.match(text, /你是助手/)
  assert.match(text, /user: 你好/)
  assert.match(text, /assistant: 嗨/)
  assert.match(text, /user: 在吗/)
  assert.equal(_internal.promptTextOf([{ role: "user", content: "只一句话" }]), "只一句话")
})

test("sortMessages 按 seq/时间排序，缺字段时反转", () => {
  const sorted = _internal.sortMessages([{ message_id: "b", seq: 2 }, { message_id: "a", seq: 1 }])
  assert.deepEqual(sorted.map((m) => m.message_id), ["a", "b"])
  const rev = _internal.sortMessages([{ message_id: "new" }, { message_id: "old" }])
  assert.deepEqual(rev.map((m) => m.message_id), ["old", "new"])
})

test("chatOnce 发消息并收集 Agent 回复", async () => {
  const { fetchImpl, state } = fakeBackend({ pendingGets: 1 })
  const { text } = await _internal.chatOnce(fetchImpl, "sophteam_csrf=abc; sid=1", CH, "你好", { pollMs: 1, idlePolls: 2, timeoutMs: 5000 })
  assert.equal(text, "这是 Agent 的回复")
  assert.equal(state.sends.length, 1)
  assert.equal(state.sends[0].ch_id, CH)
  assert.equal(state.sends[0].text, "你好")
  assert.equal(state.sends[0].kind, "text")
  assert.ok(state.sends[0].muid)
})

test("loader.fetch 非流式 chat completions 返回标准 JSON", async () => {
  const { fetchImpl } = fakeBackend({ pendingGets: 1 })
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl, pollMs: 1, idlePolls: 2, timeoutMs: 5000 })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sophteam_csrf=abc; sid=1" }))
  const res = await loader.fetch("https://sophteam.sophnet.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sophteam_csrf=abc; sid=1" },
    body: JSON.stringify({ model: CH, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, "这是 Agent 的回复")
  assert.equal(body.object, "chat.completion")
  assert.equal(body.model, CH)
  assert.ok(body.usage.total_tokens > 0)
})

test("loader.fetch 流式返回 SSE 增量并收尾 [DONE]", async () => {
  const { fetchImpl } = fakeBackend({ pendingGets: 2 })
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl, pollMs: 1, idlePolls: 2, timeoutMs: 5000 })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sophteam_csrf=abc; sid=1" }))
  const res = await loader.fetch("https://sophteam.sophnet.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: `sophteam/${CH}`, stream: true, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /"object":"chat.completion.chunk"/)
  assert.match(text, /这是 Agent 的回复/)
  assert.match(text, /data: \[DONE\]/)
})

test("loader.fetch 在 Cookie 失效时回 401 session_expired", async () => {
  const fetchImpl = async () => json({ message: "unauthorized" }, 401)
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl, pollMs: 1, idlePolls: 1, timeoutMs: 2000 })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sophteam_csrf=abc; sid=expired" }))
  const res = await loader.fetch("https://sophteam.sophnet.com/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: CH, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "session_expired")
})

test("loader.fetch 在模型 id 不是频道时报 404 model_not_found", async () => {
  const plugin = await SophteamPlugin({}, { fetch: fakeBackend().fetchImpl })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sophteam_csrf=abc; sid=1" }))
  const res = await loader.fetch("https://sophteam.sophnet.com/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "not-a-channel", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.equal(body.error.code, "model_not_found")
})

test("provider.models 从会话列表拿频道", async () => {
  const { fetchImpl } = fakeBackend()
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const out = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "sophteam_csrf=abc; sid=1" } })
  assert.equal(out[CH].name, "测试频道")
})

function catalogBackend({ models, catalog } = {}) {
  const fetchImpl = async (input) => {
    const url = String(input && input.url ? input.url : input)
    if (url.includes("/digital-employee/home/")) {
      return json({
        items: [
          { ch_id: CH, name: "DeepSeek", peer: { member_id: "agt_ds" } },
          { ch_id: "ch_other", name: "小弗" },
        ],
      })
    }
    if (url.includes("/api/digital-employee/models")) {
      return json({ items: models ?? [{ id: "model-dfmodel", display_name: "DeepSeek-V4.1-Flash-1017", price_factor: 0.2 }] })
    }
    if (url.includes("/api/digital-employee/agents/agt_ds")) {
      return json({ agent: { model: "model-dfmodel" } })
    }
    if (url.includes("model-catalog/text")) {
      return json({
        status: 0,
        result: { models: catalog ?? [{ id: "DeepSeek-V4.1-Flash-1017", context_length: 1000000, max_tokens: 32768 }] },
      })
    }
    return json({ message: "not found" }, 404)
  }
  return fetchImpl
}

test("provider.models 频道模型的上下文/输出上限取上游官方目录", async () => {
  const plugin = await SophteamPlugin({}, { fetch: catalogBackend() })
  const out = await plugin.provider.models({ models: {} }, { auth: { type: "oauth", access: "Bearer tok" } })
  assert.equal(out[CH].limit.context, 1000000)
  assert.equal(out[CH].limit.output, 32768)
  assert.match(out[CH].name, /DeepSeek-V4\.1-Flash-1017/)
})

test("provider.models 上游没给上下文/输出时留 0，不编造", async () => {
  const plugin = await SophteamPlugin({}, { fetch: catalogBackend({ models: [], catalog: [] }) })
  const out = await plugin.provider.models({ models: {} }, { auth: { type: "oauth", access: "Bearer tok" } })
  assert.equal(out[CH].limit.context, 0)
  assert.equal(out[CH].limit.output, 0)
  assert.equal(out[CH].name, "DeepSeek")
})

test("provider.models 官方目录请求失败时不影响频道列表", async () => {
  const base = catalogBackend()
  const fetchImpl = async (input, init) => {
    const url = String(input && input.url ? input.url : input)
    if (url.includes("model-catalog/text")) return json({ message: "boom" }, 500)
    return base(input, init)
  }
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const out = await plugin.provider.models({ models: {} }, { auth: { type: "oauth", access: "Bearer tok" } })
  assert.equal(out[CH].limit.context, 0)
  assert.equal(out[CH].limit.output, 0)
})

test("desktop-import 能解 Electron safeStorage v10 密文", async () => {
  const { createCipheriv, randomBytes } = await import("node:crypto")
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, auth: { token: "tok", expires: "2099-01-01T00:00:00Z", userInfo: { id: 7, name: "张三" } } }))
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const body = Buffer.concat([cipher.update(payload), cipher.final()])
  const blob = Buffer.concat([Buffer.from("v10"), nonce, body, cipher.getAuthTag()])
  const text = decryptV10(blob, key)
  assert.ok(text)
  const parsed = parseBusinessAuth(text)
  assert.equal(parsed.token, "tok")
  assert.equal(parsed.uid, "7")
  assert.equal(parsed.accountId, "张三")
  assert.equal(decryptV10(Buffer.from("v11xxx"), key), null)
})

test("modelLabelOf 拼显示名（倍率）", async () => {
  const { modelLabelOf, conversationAgentId } = await import("../src/models.mjs")
  assert.equal(modelLabelOf("DeepSeek", { displayName: "DeepSeek-V4.1-Flash-1017", priceFactor: 0.2 }), "DeepSeek · DeepSeek-V4.1-Flash-1017 (0.2x)")
  assert.equal(modelLabelOf("GLM", { displayName: "GLM-5.3", priceFactor: 1.6 }), "GLM · GLM-5.3 (1.6x)")
  assert.equal(modelLabelOf("小弗", null), "小弗")
  assert.equal(conversationAgentId({ peer: { member_id: "agt_abc" } }), "agt_abc")
  assert.equal(conversationAgentId({ peer: { member_id: "human_1" } }), "")
})

test("buildUsage 余额窗口 + 今日/本月任务文本窗口", async () => {
  const { buildUsage } = await import("../src/usage.mjs")
  const u = buildUsage({
    user: { display_name: "用户2728" },
    balance: { balance: "98.71", credit_limit: "100", current_debt: "1.29", gift_balance: "0" },
    overview: { today: { run_count: 8, completed_count: 8 }, month: { run_count: 8 } },
  })
  assert.equal(u.balance, "¥98.71")
  assert.equal(u.user, "用户2728")
  const w = u.windows[0]
  assert.equal(w.name, "余额")
  assert.equal(w.used, 1.29)
  assert.equal(w.amount, 1.29)
  assert.equal(w.limit, 100)
  assert.equal(w.unit, "元")
  assert.equal(u.windows[1].aside, true)
  assert.match(u.windows[1].display, /今日 8 次/)
})
