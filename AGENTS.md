# AGENTS.md — magpie-sophteam 执行者入口

先读这个，再动代码。契约字段见 `D:\项目\反代\baijiu666\magpie-PhanthyCode\HOOKS.md`，官方行为见 https://usemagpie.ai/docs/zh/plugins 。任务：把 Sophteam 网页版频道聊天和 SophNet 开放平台（`https://www.sophnet.com/api/open-apis/v1`）接成 magpie 供应商。

## 一、这个插件的形状

```
agent (model: sophteam/ch_…) → magpie /v1/chat/completions
  → loader.fetch 拦截
     → GET  /api/digital-employee/channels/{ch}/messages?limit=30   （发前快照）
     → POST /api/digital-employee/messages/send                     （发消息）
     → 轮询 GET …/messages，收集 sender.member_kind === "agent" 的新消息文本
  → 回 OpenAI JSON 或 SSE
```

| 文件 | 负责 |
|---|---|
| `src/context.mjs` | 域名、端点、图标、默认频道 |
| `src/chat.mjs` | authHeaders（Cookie + X-CSRF-Token / Bearer）、apiFetch、promptTextOf、sortMessages、listMessages、sendMessage、waitForReply、chatOnce |
| `src/models.mjs` | 频道 → 模型条目、会话列表 → 模型表、resolveChannel |
| `src/sophnet-api.mjs` | API Key 账号识别、`/models` 条目映射、`/chat/completions` 转发、余额/本月用量、Key 校验 |
| `index.mjs` | 装配：config / auth(loader) / provider.models；fake upstream 在 loader.fetch 里 |

## 二、上游事实（2026-12-16 从网页 bundle 逆向）

来源：`https://sophteam.sophnet.com/assets/main-Cd6cD-pt.js`（1.5 MB，前端 axios 客户端 + 生成式 operationId 表）。

1. **鉴权**：浏览器 cookie 会话为主，`credentials: include`。请求带：
   - `cookie: <整串>`
   - `X-CSRF-Token: <cookie 里 sophteam_csrf 的值>`
   - 可能还有 `X-Sophteam-Org: <org>`（前端选中的组织；本插件不传）
   - 桌面/令牌路径：`Authorization: Bearer <token>`（可选）
2. **发消息**：`POST /api/digital-employee/messages/send`
   body：`{ channel_id, text, muid (uuid), kind: "text", thread_id?, mentions?: [{uid,name,kind}], server_id? }`
   回 `{ message_id, … }`。
3. **频道消息**：`GET /api/digital-employee/channels/{ch_id}/messages?limit=&before_comet_message_id=&after_comet_message_id=&around_comet_message_id=`
   回 `{ items: [{ message_id, ch_id, text, sender: { member_id, member_kind: "agent"|"human", display_name }, kind, deleted?, seq?, sent_at?, … }] }`。
   前端归一化：`message_id`、`ch_id`、`sender`（`member_kind` 为 `agent` 表示 Agent）。
4. **会话列表**：`GET /api/digital-employee/home/conversations?limit=100` → `{ conversations: [{ ch_id, name, … }] }`（前端映射成 `id = ch_id`）。
5. **实时 WS（本插件没走）**：`POST /api/sophteam/v1/realtime/tickets` body `{channel:"team"}` → ticket；连 `wss://sophteam.sophnet.com/api/digital-employee/realtime/ws?ticket=…&last_seq=…`；帧 `{id, seq, type,…}`；房间是 `user:<uid>` 与各会话 id；订阅帧 `{type:"subscribe", room_id, last_seq}`；心跳 ping/pong + `{type:"ack",seq}`。事件名：`message.created` / `message.edited` / `message.deleted` / `channel.*` / `run.*` 等。轮询够用就没上 WS。
6. **消息方向**：用户发的消息也会进 `items`（sender.member_kind = "human"），所以要用「发前快照 id + 排除自己发送的 message_id」筛出新的 Agent 消息。
7. 频道 URL 形态：`https://sophteam.sophnet.com/#/chat/ch_<32位hex>`。
8. **SophCode 桌面版登录态（可当凭证）**：`%APPDATA%\@sophclaw\desktop\business-auth.bin`，Electron safeStorage `v10` 密文 ——
   同目录 `Local State` 的 `os_crypt.encrypted_key`（base64，前 5 字节 `DPAPI`）经 DPAPI 解出 32 字节 key → `v10`(3) + nonce(12) + ciphertext + tag(16) 走 AES-256-GCM 解。
   明文 JSON：`{ auth: { token, refreshToken, expires, userInfo: { id, name, phoneNumber } } }`。
   这个 **Bearer token** 直接能用：`Authorization: Bearer <token>` → `/api/is_login` 200 `signed_in:true`、`/api/user`、`/api/digital-employee/home/conversations`（回 `{status:"ok",items:[...]}`，不是 `conversations` 字段）。
   桌面版 `sophteam/state.bin` 还有 accountId/org_id/device 映射（同 v10 加密）。
   实测：导入后 7 个频道（小弗/GLM/指挥官/Qwen/DeepSeek/Kimi/超级团队）。token 约 2 小时过期（JWT exp）→ 用 refreshToken 调 `POST /api/sys/login/refresh` 续期（见下第 9 条）。
   桌面版数据目录只在 `%APPDATA%\@sophclaw\desktop` 找到（不是 `%LOCALAPPDATA%`）。
9. **登录续期（和网页端 / 桌面端同一个接口）**：`POST /api/sys/login/refresh`，body `{ refreshToken }` →
   `{ status: 0, result: { token, expires, refreshToken, refreshExpires } }`。`expires` 是 `2026-12-17T10:46:50.521+08:00` 这种字符串，
   JWT 的 `exp`（秒）与它一致。网页端在 exp 前 60 秒调（`fc()` → `pc("/login/refresh", {refreshToken})`）；
   桌面端在 `expiresAt - now < 24h` 时调（`refreshSophnetSession` → `${platformBase}/sys/login/refresh`）。
   401 / status 10023 / 10025 = 登录已失效（`signIn: "expired"`）；其他失败可重试。
   登录结果现在是 OAuth 型记录 `{ type:"oauth", access:"Bearer <token>", refresh:<refreshToken>, expires:<ms> }`，
   `auth.refreshLead: 15 分钟` + `keepAlive: true` → magpie 到期前自动调 `auth.refresh`。
   旧 api 型账号（key + metadata.refreshToken）在 usage / loader 第一次用到时用 refreshToken 换票，并用 `client.auth.set` 改写成 oauth 记录。

## 二点五、API Key 模式（0.2.0 起）

- 登录方式 `SophNet API Key`：`type: "api"` + `prompts`（password `apiKey`）+ `authorize`，校验通过后存 `{ type:"api", key, metadata:{ source:"sophnet-openapi" } }`。
- 账号判别 `isSophnetApiKey(auth)`：先看 `metadata.source`，再看 `type === "api"` 且 key 不含 `=` / `;`、不以 `Bearer ` 开头。
- API Key 账号：`loader.baseURL = https://www.sophnet.com/api/open-apis/v1`，`loader.fetch` 把 `/chat/completions`、`/models` 透传（SSE 原样），`provider.models` 拉 `/models` 并映射能力/价格，`auth.usage` 调 `/projects/balance` + `/projects/usage_detail`，`auth.refresh` 返回 `undefined`。
- 上游 401/403 或 `APIKEY_ERROR`（422）→ `401 session_expired`；其余 OpenAI 风格错误补 `error.code`，平台风格 `{status, message}` 归一成 `{error:{code,message}}`。
- 频道账号（Cookie / OAuth / 桌面导入）路径保持不变。

## 二点六、模型上限取上游（0.2.1 起）

- 频道模型（`sophteam/ch_…`）：`channelModel` 默认 `limit: { context: 0, output: 0 }`，不再写死 200000/32000。
  `provider.models` 经 `/api/digital-employee/agents/{id}` 拿 Agent 的模型 id，再用 `/api/digital-employee/models` 的 `display_name`
  去官方模型目录 `GET https://sophnet.com/sophclaw/sys/openclaw/model-catalog/text`（`result.models[].id` 归一化后匹配）
  取 `context_length` → `limit.context`、`max_tokens` → `limit.output`。匹配不到或接口失败 → 0（magpie 不显示上下文）。
- API Key 模式 `modelEntryOf`：`context_length` / `top_provider.max_completion_tokens` 有就用，没有就是 0（不再 128000 兜底）。
- 实测（2026-12-30，官方目录 16 个模型）：`DeepSeek-V4.1-Flash-1017` = 1,000,000 / 32,768；`GLM-5.3` = 1,000,000 / 16,384；
  `Kimi-K3.1-Pro` = 1,000,000 / 65,536；`Qwen3.8-Max` = 1,000,000 / 131,072。Sophteam 的 `Qwen4-Max-Preview`、`MiniMax-M3.1-Flash`、
  `GLM-5.3-Flash`、`Qwen3.8-Flash`、`DeepSeek-V4-Pro` 在官方目录里没有同名条目，所以是 0（不猜）。

## 三、静默坑

| # | 症状 | 判据 |
|---|---|---|
| 1 | 一回复就把自己上一条旧消息当 Agent 回复 | 必须发前快照 `beforeIds`，且排除 `sentMessageId` |
| 2 | 列表顺序反了 | 频道消息接口从前端调用看是最新在前（`sortMessages` 兜底 reverse） |
| 3 | Cookie 过期显示「发消息失败」而不是「登录过期」 | 401/403 一律转成 `signIn: "expired"` / 401 `session_expired` |
| 4 | 流已 200 之后抛错前端卡住 | 必须发 error 帧 + `data: [DONE]` |
| 5 | 模型能力吹大了 | 频道 Agent 不接受龙猫参数：`temperature:false`、`toolcall:false`、`input.image:false` 都要写齐 |
| 6 | 插件行灰方块 | `auth.icon` 和 `package.json magpie.icon` 必须同值（都是 ICON） |
| 7 | 改代码不生效 | 升 `version` |
| 8 | 未登录模型列表为空 | `config` 的静态模型表保留默认频道 |
| 9 | Agent 一直不回 | 120s 超时后报 502 `upstream_error`，文案「等待 Agent 回复超时」 |

## 四、命令

```bash
node --test                  # 假后端单测，不联网
node scripts/check.mjs       # 形状自查
magpie plugin add "D:\项目\反代\magpie-sophteam"
magpie plugin login sophteam
```

## 五、还没做 / 要真机验证

- 真实 Cookie 下的端到端还没跑（手上没有 Sophteam 登录态）：发送后 `items` 顺序、`sender` 字段名、Agent 是否分多条消息需要真机确认。
- 不发 `X-Sophteam-Org`，多组织账号可能要在 headers 里补。
- WS 实时订阅没接（轮询 1.2s）。
- 文件/图片附件、线程（thread_id）、@mention 没接。
