export const PROVIDER = "sophteam"
export const PROVIDER_NAME = "Sophteam"
export const ORIGIN = "https://sophteam.sophnet.com"
export const WEBSITE = "https://sophteam.sophnet.com"
export const API_BASE = `${ORIGIN}/api`
export const SOPHNET_API_BASE = "https://www.sophnet.com/api/open-apis/v1"
export const OPENAPI_BASE = "https://www.sophnet.com/api/open-apis"
export const MODEL_CATALOG_URL = "https://sophnet.com/sophclaw/sys/openclaw/model-catalog/text"
export const SDK = "@ai-sdk/openai-compatible"
export const ICON = "https://sophteam.sophnet.com/assets/sophteam-logo.jpg"
export const USER_AGENT = "magpie-sophteam/0.2.1"
export const CSRF_COOKIE = "sophteam_csrf"
export const CSRF_HEADER = "X-CSRF-Token"
export const DEFAULT_CHANNEL_ID = "ch_2a989cfd92f44f55a24ea0237d6be415"
export const DEFAULT_CHANNEL_NAME = "Sophteam 频道"

export const ENDPOINTS = {
  sendMessage: "/api/digital-employee/messages/send",
  channelMessages: (channelId) => `/api/digital-employee/channels/${encodeURIComponent(channelId)}/messages`,
  homeConversations: "/api/digital-employee/home/conversations",
  models: "/api/digital-employee/models",
  agent: (agentId) => `/api/digital-employee/agents/${encodeURIComponent(agentId)}`,
  realtimeTicket: "/api/sophteam/v1/realtime/tickets",
  realtimeWs: "/api/digital-employee/realtime/ws",
  isLogin: "/api/is_login",
  user: "/api/user",
}
