import test from "node:test"
import assert from "node:assert/strict"
import { SophteamPlugin, _internal } from "../index.mjs"
import { jwtExpiryMs, refreshLoginSession, sessionFromRefresh } from "../src/session-refresh.mjs"

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (exp) => `e30.${b64({ sub: "u1", exp })}.sig`

test("jwtExpiryMs 读 JWT 的 exp（秒 → 毫秒）", () => {
  assert.equal(jwtExpiryMs(fakeJwt(1900000000)), 1900000000 * 1000)
  assert.equal(jwtExpiryMs("not-a-jwt"), 0)
  assert.equal(jwtExpiryMs(""), 0)
})

test("sessionFromRefresh 解析 result.token / refreshToken / expires", () => {
  const s = sessionFromRefresh({ status: 0, result: { token: fakeJwt(1900000000), refreshToken: "rt-new", expires: "2026-12-17T10:46:50.521+08:00" } })
  assert.equal(s.token, fakeJwt(1900000000))
  assert.equal(s.refreshToken, "rt-new")
  assert.equal(s.expires, Date.parse("2026-12-17T10:46:50.521+08:00"))
  assert.equal(sessionFromRefresh({ status: 0, result: {} }), null)
})

test("refreshLoginSession POST /api/sys/login/refresh {refreshToken}", async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url: String(url), method: init.method, body: JSON.parse(init.body) }
    return json({ status: 0, result: { token: fakeJwt(1900000000), refreshToken: "rt-new", expires: "2026-12-17T10:46:50.521+08:00", refreshExpires: "2026-12-31T00:46:50.521+00:00" } })
  }
  const out = await refreshLoginSession(fetchImpl, "rt-old")
  assert.match(seen.url, /\/api\/sys\/login\/refresh$/)
  assert.equal(seen.method, "POST")
  assert.equal(seen.body.refreshToken, "rt-old")
  assert.equal(out.token, fakeJwt(1900000000))
  assert.equal(out.refreshToken, "rt-new")
  assert.equal(out.expires, Date.parse("2026-12-17T10:46:50.521+08:00"))
  assert.equal(out.refreshExpires, Date.parse("2026-12-31T00:46:50.521+00:00"))
})

test("refreshLoginSession 遇 401 抛 signIn: expired", async () => {
  const fetchImpl = async () => json({ status: 401, message: "登录已失效" }, 401)
  await assert.rejects(() => refreshLoginSession(fetchImpl, "rt"), (e) => e.signIn === "expired")
})

test("refreshLoginSession 其他失败是可重试的普通错误", async () => {
  const fetchImpl = async () => json({ status: 500, message: "boom" }, 500)
  await assert.rejects(() => refreshLoginSession(fetchImpl, "rt"), (e) => !e.signIn)
})

test("auth.refresh 用账号 refresh token 续期，返回 access / refresh / expires", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("/api/sys/login/refresh")) {
      return json({ status: 0, result: { token: fakeJwt(1900000000), refreshToken: "rt2", expires: "2026-12-17T10:00:00+08:00" } })
    }
    return json({}, 404)
  }
  const plugin = await SophteamPlugin({}, { fetch: fetchImpl })
  const out = await plugin.auth.refresh({ type: "oauth", access: "Bearer old", refresh: "rt1", expires: 1 })
  assert.equal(out.access, `Bearer ${fakeJwt(1900000000)}`)
  assert.equal(out.refresh, "rt2")
  assert.equal(out.expires, Date.parse("2026-12-17T10:00:00+08:00"))
})

test("旧 api 型账号第一次被 usage 用到时升级为 oauth 记录（client.auth.set）", async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/api/sys/login/refresh")) {
      return json({ status: 0, result: { token: fakeJwt(1900000000), refreshToken: "rt2", expires: "2026-12-17T10:00:00+08:00" } })
    }
    if (u.includes("/api/user")) return json({ display_name: "用户2728", org_id: "" })
    return json({}, 404)
  }
  let saved = null
  const client = { auth: { set: async (opts) => { saved = opts; return { data: true } } } }
  const plugin = await SophteamPlugin({ client }, { fetch: fetchImpl })
  await plugin.auth.usage(async () => ({ type: "api", key: "Bearer old", metadata: { source: "sophcode-desktop", refreshToken: "rt1", expires: 123 } }))
  assert.ok(saved)
  assert.equal(saved.path.id, "sophteam")
  assert.equal(saved.body.type, "oauth")
  assert.equal(saved.body.access, `Bearer ${fakeJwt(1900000000)}`)
  assert.equal(saved.body.refresh, "rt2")
  assert.ok(saved.body.expires > Date.now())
})
