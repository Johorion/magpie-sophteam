# 错误码规范

## 状态码 → 宿主行为

| 状态 | 含义 | magpie 的行为 |
|---|---|---|
| 400 | 请求体坏了 | 不重试 |
| 401 | Cookie / 令牌失效 | 标记这个账号（重新登录） |
| 404 | 模型（频道）不存在 | 只搁置这个模型 |
| 499 | 客户端已取消 | 不重试 |
| 501 | 端点没实现 | 不重试 |
| 502 | 上游业务错误 | 不重试 |
| 500 | 插件内部错误 | 不重试 |

## code 词表

| code | 什么时候用 |
|---|---|
| `sign_in_required` | 还没登录（没有 Cookie / 令牌） |
| `session_expired` | Sophteam 返回 401/403（Cookie 过期） |
| `invalid_request` | 请求体不是 JSON，或 messages 里没有文本 |
| `model_not_found` | model 不是 `ch_…` 频道 id |
| `client_canceled` | 请求被中止（499） |
| `upstream_error` | Sophteam 接口报错、等 Agent 回复超时、发送失败 |
| `timeout` | 等 Agent 回复超时（在 message 里体现） |
| `internal_error` | 插件自身 bug |
| `not_implemented` | 请求了未代理的端点（501） |

## 本插件的具体映射

| 情况 | 插件出口 |
|---|---|
| 没有 Cookie | `401` + `sign_in_required` |
| 会话列表 / 消息列表 / 发送消息返回 401/403 | `401` + `session_expired` |
| model 不是 `ch_…` | `404` + `model_not_found` |
| 发送消息非 2xx | `502` + `upstream_error`（带 Sophteam 的 message） |
| 等 Agent 回复超过 timeoutMs | `502` + `upstream_error`（message 写「等待 Agent 回复超时」） |
| 其他端点（不是 `/chat/completions`、也不是 `/models`） | `501` + `not_implemented` |

错误体形状（OpenAI 兼容）：

```json
{ "error": { "code": "session_expired", "message": "Sophteam 消息列表 401", "type": "sophteam_error", "param": null } }
```

流式响应已经 200 之后出错：发一帧 `data: {"error":{...}}`，然后一定要发 `data: [DONE]`。
