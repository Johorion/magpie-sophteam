# Changelog

## 0.2.2 — 2026-12-30

- 文案：README / package.json / registry-entry 统一登录说明，去掉登录 URL 字样，浏览器登录只说在弹出的窗口里登录。

## 0.2.1 — 2026-12-30

- 上下文/输出上限不再写死，改成上游给多少就是多少：
  - 频道模型：用频道 Agent 背后的模型（`/api/digital-employee/models` 的 `display_name`）去官方模型目录
    `GET https://sophnet.com/sophclaw/sys/openclaw/model-catalog/text` 匹配 `context_length` / `max_tokens`；
  - API Key 模式：只取 SophNet `/models` 返回的 `context_length` / `top_provider.max_completion_tokens`；
  - 上游没给或匹配不到就留 0（magpie 不显示假数字），删掉 200000/32000 与 128000 的兜底。
  - 官方目录请求失败不影响频道列表，只是这几个模型不带上下文/输出上限。

## 0.2.0 — 2026-12-28

- 新增登录方式「SophNet API Key」：在插件登录框里粘贴 SophNet 开放平台 API Key，
  `authorize` 先调 `GET https://www.sophnet.com/api/open-apis/projects/balance` 校验 Key
  （无效返回 `failed`），成功后账号带 `metadata.source = "sophnet-openapi"`。
- API Key 账号走 `https://www.sophnet.com/api/open-apis/v1` 的 OpenAI 兼容端点：
  - `provider.models` 拉 `/models` 并按 OpenRouter 风格字段映射模型能力/上下文/价格；
  - `loader.fetch` 把 `/chat/completions`、`/models` 透传到开放平台（流式 SSE 原样返回），
    `model` 上残留的 `sophteam/` 前缀会被去掉；
  - 上游 401/403 或 `APIKEY_ERROR`（422）归一成 `401 session_expired`。
- API Key 账号的 `auth.usage` 用 `/projects/balance` + `/projects/usage_detail` 出余额/本月用量卡片；
  `auth.refresh` 对 API Key 账号返回 `undefined`（不再尝试读本机 SophCode 客户端）。
- 浏览器登录、本机 SophCode 客户端导入、旧版 `api` 型账号升级为 OAuth 的路径保持不变；
  Cookie 凭证（含 `=` / `;`）和 Bearer / OAuth 不会被误判成 API Key。
- 修测试夹具时间炸弹：`tests/session-refresh.test.mjs` 的过期时间改到 2099。

## 0.1.9 — 2026-12-17

- 登录续期（像 SophCode 桌面端 / 网页端那样）：登录结果改存 OAuth 型记录（`access` / `refresh` / `expires`，`expires` 取 JWT 的 `exp`），
  `auth.refreshLead: 15 分钟` + `keepAlive: true` —— magpie 到期前自动调 `auth.refresh` →
  `POST /api/sys/login/refresh {refreshToken}` → 换回新 `token` / `refreshToken` / `expires`。
- `auth.refresh` 也兼容旧版 api 型账号（`key` + `metadata.refreshToken`）：第一次 usage / loader 用到时用 refreshToken 换票，
  并用 `client.auth.set` 改写成 oauth 记录，不用重新登录。
- 续期返回 401 / 10023 / 10025 判 `signIn: expired`（要重新登录）；其他错误是可重试的普通失败。

## 0.1.8 — 2026-12-17

- 文案更新：package.json description / magpie.summary、registry-entry 去掉已删掉的「Cookie 登录」说法，改成浏览器登录 + 本机 SophCode 客户端导入。

## 0.1.7 — 2026-12-16

- 「浏览器登录」的登录页指向 Sophteam 登录页。
- 删掉「Sophteam Cookie」登录方式（现在只剩 浏览器登录 + 从本机 SophCode 客户端导入）。

## 0.1.6 — 2026-12-16

- 新增 auth.usage：余额窗口（`/api/digital-employee/orgs/{org_id}/balance` 的 current_debt / credit_limit → used 1.29%，amount 1.29，limit 100 元，display 余额 ¥98.71 / 信控额度 ¥100）
  + 今日任务 / 本月任务文本窗口（`/api/sophteam/v1/orgs/{org_id}/usage/overview`）。

## 0.1.5 — 2026-12-16

- 修「浏览器登录」：Sophteam 网页版的登录态在 localStorage `sophteam.sophnet.session.v1` 的 `{token,refreshToken}`（不是 Cookie）。
  现在 CDP 读 localStorage → 取 token → Bearer 调 /api/is_login 验证 → 存 `Bearer <token>` 凭证（accountId 取 /api/user）。
- 实测：用户登录后的 Chrome 窗口 → localStorage token → is_login signed_in:true → magpie signed in 7/7 models。

## 0.1.4 — 2026-12-16

- 频道模型显示名补上背后模型与倍率：`频道 · 模型显示名 (倍率x)`，如 `DeepSeek · DeepSeek-V4.1-Flash-1017 (0.2x)`。
  数据链：conversations `peer.member_id`(agt_…) → `GET /api/digital-employee/agents/{id}` 的 `model` → `GET /api/digital-employee/models` 的 display_name/price_factor。

## 0.1.3 — 2026-12-16

- 修 sendMessage 请求体：字段是 `ch_id`（不是 `channel_id`）且要带 `client_ts`；之前 422 `Invalid message payload`。
- 实测：sendMessage 200 → 频道里 Agent 回复（sender.member_kind=agent）→ loader.fetch 返回「收到」，全链路 16s。

## 0.1.2 — 2026-12-16

- 新增「从本机 SophCode 客户端导入」登录：读 %APPDATA%\@sophclaw\desktop\business-auth.bin（Electron safeStorage v10：DPAPI 解 Local State 的 os_crypt.encrypted_key → AES-256-GCM），取出 Bearer token 当凭证；token 过期时 refresh 会重新读客户端文件。
- 实测：导入后 provider.models 通过 /api/digital-employee/home/conversations 拿到 7 个频道。

## 0.1.1 — 2026-12-16

- 新增「浏览器登录」方式：自动开独立 Chrome/Edge 窗口打开 `sophteam.sophnet.com/login`，登录后通过 CDP 读出 sophteam 域下的 Cookie（含 sophteam_csrf）作为凭证。
- 登录成功时用 `/api/user` 取显示名当 accountId。

## 0.1.0 — 2026-12-16

- 首个版本：Sophteam（sophteam.sophnet.com）网页版频道聊天 → magpie 供应商。
- Cookie 登录（Cookie + X-CSRF-Token）或 Bearer 令牌；401/403 转 `signIn: "expired"`。
- 模型 = 频道（`ch_…`）：`getHomeConversations` 实时列表 + 默认频道静态回退。
- 对话：`messages/send` 发消息 → 轮询频道消息筛 `sender.member_kind === "agent"` 的新消息 → OpenAI JSON / SSE 流。
- 验证：`node --test` 全过、`node scripts/check.mjs` 通过、沙箱 magpie 加载成功。
