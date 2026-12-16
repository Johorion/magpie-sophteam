import { apiFetch } from "./chat.mjs"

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

export function buildUsage({ user, balance, overview } = {}) {
  const windows = []
  const bal = num(balance?.balance)
  const credit = num(balance?.credit_limit) ?? 0
  const debt = num(balance?.current_debt) ?? 0
  const gift = num(balance?.gift_balance) ?? 0

  if (bal !== undefined) {
    const total = credit > 0 ? credit : bal + debt
    const used = total > 0 ? round2((debt / total) * 100) : 0
    windows.push({
      name: "余额",
      used,
      amount: round2(debt),
      limit: round2(total),
      unit: "元",
      display: `余额 ¥${round2(bal)} / 信控额度 ¥${round2(total)}`,
      ...(gift > 0 ? { note: `含赠送 ¥${round2(gift)}` } : {}),
    })
  }

  const today = overview?.today
  if (today) {
    const run = num(today.run_count) ?? 0
    const done = num(today.completed_count) ?? 0
    windows.push({ name: "今日任务", aside: true, display: `今日 ${run} 次 · 完成 ${done}` })
  }
  const month = overview?.month
  if (month) {
    const run = num(month.run_count) ?? 0
    windows.push({ name: "本月任务", aside: true, display: `本月 ${run} 次` })
  }

  return {
    ...(user?.display_name ? { user: String(user.display_name) } : {}),
    ...(bal !== undefined ? { balance: `¥${round2(bal)}` } : {}),
    windows,
  }
}

export async function readUsage(fetchImpl, cred, { signal } = {}) {
  const userRes = await apiFetch(fetchImpl, "/api/user", { cred, signal })
  if (userRes.status === 401 || userRes.status === 403) {
    const error = new Error(`Sophteam /api/user ${userRes.status}`)
    error.signIn = "expired"
    throw error
  }
  const user = userRes.ok ? await userRes.json().catch(() => null) : null
  const orgId = String(user?.org_id ?? "").trim()

  let balance = null
  let overview = null
  if (orgId) {
    const balanceRes = await apiFetch(fetchImpl, `/api/digital-employee/orgs/${encodeURIComponent(orgId)}/balance`, { cred, signal })
    if (balanceRes.ok) balance = await balanceRes.json().catch(() => null)
    const overviewRes = await apiFetch(fetchImpl, `/api/sophteam/v1/orgs/${encodeURIComponent(orgId)}/usage/overview`, { cred, signal })
    if (overviewRes.ok) overview = await overviewRes.json().catch(() => null)
  }

  return buildUsage({ user, balance, overview })
}
