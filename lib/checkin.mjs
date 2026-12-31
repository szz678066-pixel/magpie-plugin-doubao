/**
 * 每日签到。
 *
 * 一条硬结论先说在前头：**纯 HTTP 不能去领**。账号当天还没签，自己发一次
 * `POST /alice/ug/campaign/landing/checkin` 拿到的 `710010702`，表面上看服务端
 * 状态没变（`checked_in_today` 仍是 false），但之后用户去豆包客户端点签到，
 * 弹「当前暂不符合领取条件」——当天这一次已经被消耗掉了。失败写入不可回滚。
 *
 * 但活动页**自己**点的这一下是能过的：页面在「电脑版」环境里会渲染签到卡片，
 * 点一下由页面的 API 层带上签名参数去领（就是用户在电脑版上点的那一下）。
 * 所以插件不拼请求，只在 magpie 要求签到时开一个无头浏览器打开活动页、点卡片、
 * 读回执（见 lib/checkin-browser.mjs）。
 *
 * 一天只点一次：点之前先把「今天点过」落盘（预约），之后当天再被问到只回读状态，
 * 不重复点。要关掉代签设 DOUBAO_CHECKIN_BROWSER=off，那就回到纯只读。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { ProviderError } from './errors.mjs'
import { cacheRoot } from './paths.mjs'
import { browserCheckin, browserCheckinEnabled } from './checkin-browser.mjs'

/** 签到活动组兜底值。实际以 launch 返回的为准 */
export const CAMPAIGN_SCENE = 'pc_incentive_task_mvp_v3'
/** 签到任务的 campaign_code */
export const SIGNIN_TASK = 'daily_signin'
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'

/** 从 launch 里读这个账号实际投放的活动组 */
export function campaignGroup(launch) {
  return String(launch?.ug_campaign_info?.campaign_group_code ?? '').trim()
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** 本地日期（YYYY-MM-DD，北京时间 UTC+8，不受系统时区影响）。 */
export function localDay(now = Date.now()) {
  const date = new Date(now + 8 * 3600_000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

/** 次日北京 00:20 的 ISO 时间：非 done/claimed 的统一退避 until（RFC 3339 字符串）。 */
export function nextBeijing0020(now = Date.now()) {
  const ms = Math.floor((now + 8 * 3600_000) / 86_400_000 + 1) * 86_400_000 - 8 * 3600_000 + 20 * 60_000
  return new Date(ms).toISOString()
}

/** 任务完成或领完状态，用于只读回查确认。 */
function taskCompleted(row) {
  return Number(row?.task_status) === 3
}

function taskIdOf(row) {
  const t = row?.task_id
  return (typeof t === 'string' || typeof t === 'number') && String(t).trim() !== '' ? String(t) : ''
}

/**
 * 新手/成长任务里「已完成、待领奖」的纯领奖候选。
 *
 * 安全边界（只读 detail 已经返回的真实状态，绝不伪造任何任务进度）：
 *   - 跳过每日签到（daily_checkin / daily_signin），签到仍走下面的浏览器代签；
 *   - 跳过 locked 任务、已领取（task_status === 3）的任务；
 *   - 只认服务端明确标为已完成可领的 task_status === 2；
 *     task_status === 2 在客户端同时表示「未完成的可参与态」还是「待领奖」按活动配置不同：
 *     因此只对 reward_mode === 2、或带 milestones 档位、或 progress.current >= progress.target
 *     明确达标、且 campaign_code 明确为新手/成长/福利类（非分享/拉新/邀请/购买/付费/开会员）
 *     的任务调用官方幂等领取接口 /alice/ug/campaign/item/reward/claim/。
 */
const RISKY_TASK_CODE = /share|invite|fission|pull|invite_new|order|pay|purchase|buy|vip|subscribe|price|recharge|survey|quiz|share_page|分享|邀请|拉新|购买|付费|充值/i

export function readClaimableTasks(detail) {
  const data = detail?.data ?? detail
  const rootGroup = String(data?.campaign_group_code || data?.campaign_code || '').trim() || CAMPAIGN_SCENE
  const out = []
  const seen = new Set()
  const walk = (node, group, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return
    const g = String(node.campaign_group_code || group || rootGroup)
    for (const key of ['tasks', 'campaigns', 'milestones']) {
      const rows = Array.isArray(node[key]) ? node[key] : []
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const item = String(row.campaign_code || '').trim()
        if (!item) continue
        if (row.daily_checkin || row.task_kind === 'daily_signin' || item === SIGNIN_TASK) continue
        if (row.locked === true || row.claimed === true || taskCompleted(row)) continue
        if (RISKY_TASK_CODE.test(item) || RISKY_TASK_CODE.test(String(row.title || row.name || ''))) continue
        const status = Number(row.task_status)
        if (status !== 2) continue
        const mode = Number(row.reward_mode)
        const cur = Number(row?.progress?.current ?? row?.progress?.current_num ?? 0)
        const tgt = Number(row?.progress?.target ?? row?.progress?.target_num ?? 0)
        const milestones = key === 'milestones' || Array.isArray(row.milestones) || mode === 2
        const reached = (tgt > 0 && cur >= tgt) || row.progress_status === 2 || row.completed === true
        // reward_mode===2 / milestones 档位是「达档即领」语义；其余只认明确达标回执
        if (!milestones && !reached) continue
        const taskId = taskIdOf(row)
        const dedupe = `${g}\x00${item}\x00${taskId}`
        if (seen.has(dedupe)) continue
        seen.add(dedupe)
        const body = milestones
          ? { task_id: taskId, campaign_group_code: g, campaign_item_code: item }
          : taskId
            ? { task_id: taskId }
            : null
        if (!body) continue
        const amt = num(row?.reward_summaries?.[0]?.reward_amount ?? row?.reward?.reward_amount)
        out.push({ group: g, item, taskId, body, title: String(row.title || row.name || item).slice(0, 60), amount: amt })
      }
    }
    if (node.campaign_group) walk(node.campaign_group, g, depth + 1)
    if (Array.isArray(node.campaign_groups)) for (const child of node.campaign_groups) walk(child, g, depth + 1)
  }
  walk(data, rootGroup, 0)
  return out.slice(0, 12)
}

/** 在同一个 detail 原始结构里回查该候选是否已变为已完成（task_status===3）。 */
function taskConfirmed(detail, candidate) {
  let ok = false
  const walk = (node) => {
    if (!node || typeof node !== 'object' || ok) return
    for (const key of ['tasks', 'campaigns', 'milestones']) {
      for (const row of Array.isArray(node[key]) ? node[key] : []) {
        if (String(row?.campaign_code || '') !== candidate.item) continue
        if (candidate.taskId && taskIdOf(row) && taskIdOf(row) !== candidate.taskId) continue
        if (taskCompleted(row)) ok = true
      }
    }
    if (node.campaign_group) walk(node.campaign_group)
    if (Array.isArray(node.campaign_groups)) node.campaign_groups.forEach(walk)
  }
  walk(detail?.data ?? detail)
  return ok
}

/**
 * 领取已完成待领的新手/成长任务奖励。只做最多 2 个（写请求间隔 2.5s），
 * 每次领取后回读 detail 回查；任何风控/429/401/403 立即停止并向上抛。
 */
async function claimReadyTasks(session, detail, group, now) {
  const candidates = readClaimableTasks({ data: detail }).slice(0, 2)
  let bonusCredit = 0
  let claimedCount = 0
  const notes = []
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]
    if (i > 0) await new Promise((r) => setTimeout(r, 2500))
    try {
      const res = await session.json('/alice/ug/campaign/item/reward/claim/', c.body)
      if (res?.status_msg && /失败|不能|不符合/i.test(String(res.status_msg))) continue
      await new Promise((r) => setTimeout(r, 800))
      const after = await session.json(DETAIL_PATH, { campaign_group_code: group })
      if (taskConfirmed(after, c)) {
        claimedCount++
        const got = num(res?.reward_amount ?? res?.reward?.reward_amount ?? c.amount)
        if (got && got > 0) bonusCredit += got
        notes.push(`${c.title.slice(0, 16)}${got ? `+${got}` : '已领'}`)
      }
    } catch (e) {
      // 401/403 风控或凭证拒绝、429 限流：不继续打写请求，交回外层统一分类
      if (e?.signIn === 'expired' || e?.status === 401 || e?.status === 403 || e?.status === 429 || e?.code === 'captcha_required') throw e
      // 单个任务业务拒绝（如已被客户端领走）不阻塞其他，也不重试刷接口
    }
  }
  return { bonusCredit, claimedCount, notes }
}

/** 把附加任务领取结果安全合入主签到结果（绝不覆盖主签到的 outcome/credit/signIn/until）。 */
function mergeTaskNotes(result, extra) {
  if (!extra || (!extra.claimedCount && !extra.notes?.length)) return result
  const tag = `成长任务:${extra.notes.join('，')}${extra.bonusCredit > 0 ? ` (额外+${extra.bonusCredit})` : ''}`
  return {
    ...result,
    message: `${result.message ? `${result.message} | ` : ''}${tag}`.slice(0, 300),
  }
}

/** 这个账号的签到记录文件。按 uid 哈希命名，和风控冷却的落盘方式一致。 */
export function checkinRecordPath(uid) {
  const hash = createHash('sha256').update(String(uid)).digest('hex').slice(0, 32)
  return join(cacheRoot(), 'checkin', `${hash}.json`)
}

/** 读今天的签到记录（不是今天的当没有）。 */
export function readDayRecord(uid, { now = Date.now() } = {}) {
  if (!uid) return null
  try {
    const record = JSON.parse(readFileSync(checkinRecordPath(uid), 'utf8'))
    if (!record || record.day !== localDay(now)) return null
    return record
  } catch {
    return null
  }
}

/** 记下「今天点过了」：点之前落盘，进程中途被杀也不会重复点。 */
export function writeDayRecord(uid, record) {
  if (!uid) return false
  try {
    const path = checkinRecordPath(uid)
    mkdirSync(dirname(path), { recursive: true })
    // 用临时文件 + rename，避免写一半被杀留下坏 JSON
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(record), 'utf8')
    renameSync(temp, path)
    return true
  } catch {
    return false
  }
}

/** 账号标识：优先 uid，没有就用账号名兜底，别让两个账号共用一份记录。 */
function accountKey(session) {
  return String(session?.binding?.uid ?? session?.uid ?? session?.name ?? '').trim()
}

/**
 * 从活动详情里读签到状态。
 *
 * 优先找 `daily_signin`；找不到时退而找任何一个带 `daily_checkin` 的任务。
 * @returns {{ found: boolean, claimed?: boolean, points?: number, streak?: number, claimable?: boolean, status?: number }}
 */
export function readCheckin(detail) {
  const data = detail?.data ?? detail
  const tasks = Array.isArray(data?.tasks) ? data.tasks
    : Array.isArray(data?.campaign_group?.tasks) ? data.campaign_group.tasks
      : []
  const withDaily = tasks.filter((t) => t?.campaign_code && t?.daily_checkin)
  const task = withDaily.find((t) => t.campaign_code === SIGNIN_TASK) ?? withDaily[0]
  if (!task) return { found: false }

  const daily = task.daily_checkin
  // task_status 1/2 都可能是可领取（实测 hit_v3=true 时 daily_signin 的 task_status
  // 也是 1，但活动页正常渲染可点击的「立即签到」按钮）；真正的资格由活动页卡片决定。
  // 0 或其它状态视为不可领。
  const status = Number(task.task_status)
  return {
    found: true,
    group: String(task.campaign_group_code ?? CAMPAIGN_SCENE),
    claimed: daily.checked_in_today === true,
    points: num(daily.reward?.reward_amount),
    streak: num(daily.continuous_days),
    lastDate: daily.last_checkin_date ? String(daily.last_checkin_date) : undefined,
    claimable: status === 1 || status === 2,
    status,
  }
}

/** 读这个账号的签到状态：活动组取自 launch，空的话退回默认组再查一次。 */
async function readDetailRaw(session) {
  let group = campaignGroup(session.launch)
  if (!group && !session.launch) {
    try { group = campaignGroup(await session.json('/alice/user/launch', {})) }
    catch { /* 拿不到就往下用默认组 */ }
  }
  if (!group) group = CAMPAIGN_SCENE
  const detail = await session.json(DETAIL_PATH, { campaign_group_code: group })
  return { detail, group }
}

async function readState(session) {
  return readCheckin((await readDetailRaw(session)).detail)
}

const nonSettled = (outcome, message, extra = {}, now = Date.now()) => ({
  outcome,
  ...(extra.credit !== undefined ? { credit: extra.credit } : {}),
  ...(extra.streak !== undefined ? { streak: extra.streak } : {}),
  message: String(message || '').slice(0, 280),
  until: nextBeijing0020(now),
  signIn: extra.signIn || (outcome === 'failed' && extra.expired ? 'expired' : 'kept'),
})

/**
 * 签到钩子。
 *
 * magpie 只在用户开了自动签到（或点了「立即签到」）时才会调用这里，所以默认
 * 用无头浏览器去点那一下；一天只点一次，点过了当天再问就只回读状态。
 * 每日签到状态只读查询之外，顺便只领「服务端已判定完成/达档」的新手任务奖励
 * （纯幂等领取接口 + 回查），绝不伪造任务进度、绝不碰拉新分享付费任务。
 */
export async function checkin(session, { browser, now } = {}) {
  const at = now ?? Date.now()
  try {
    try {
      await session.ready()
    } catch (error) {
      const text = String(error?.message || error)
      if (error?.signIn === 'expired' || (error instanceof ProviderError && error.signIn)) {
        return nonSettled('failed', `登录已失效：${error.message}`, { signIn: 'expired' }, at)
      }
      if (error?.code === 'captcha_required' || /风控|滑块|验证|captcha|频繁/i.test(text)) {
        return nonSettled('captcha', `签到前会话风控拦截：${text}`, { signIn: 'kept' }, at)
      }
      return nonSettled('failed', `会话准备失败：${text}`, { signIn: 'kept' }, at)
    }

    let state
    let detailRaw = null
    let group = ''
    try {
      const raw = await readDetailRaw(session)
      detailRaw = raw.detail
      group = raw.group
      state = readCheckin(detailRaw)
    } catch (error) {
      if (error?.signIn === 'expired' || (error instanceof ProviderError && error.signIn)) {
        return nonSettled('failed', `登录已失效：${error.message}`, { signIn: 'expired' }, at)
      }
      const text = String(error?.message || '')
      if (error?.code === 'captcha_required' || error?.status === 429 || error?.status === 403 || /风控|滑块|验证|captcha|频繁/i.test(text)) {
        const captcha = error?.code === 'captcha_required' || /滑块|验证|captcha/i.test(text)
        return nonSettled(captcha ? 'captcha' : 'failed', `查询签到被限流/风控拦截：${text}`, { signIn: 'kept' }, at)
      }
      if (/campaign not found/i.test(text)) {
        return nonSettled('inactive', '这个账号当前没有投放签到活动', { signIn: 'kept' }, at)
      }
      return nonSettled('failed', `查询签到状态失败：${text}`, { signIn: 'kept' }, at)
    }

    // 只领「服务端已判定完成/达档」的新手/成长任务奖励；401/403/429 时立即停手。
    let extra = null
    const runExtras = async (baseResult) => {
      try {
        const got = await claimReadyTasks(session, detailRaw, group, at)
        if (got?.notes?.length) detailRaw = null // 后续如需重读走 readState
        return mergeTaskNotes(baseResult, got)
      } catch (e) {
        if (e?.signIn === 'expired') return nonSettled('failed', `登录已失效：${e.message}`, { signIn: 'expired' }, at)
        const note = e?.code === 'captcha_required' ? '新手任务领取遇滑块风控已停手' : '新手任务领取遇限流已停手'
        return { ...baseResult, message: `${baseResult.message ? `${baseResult.message} | ` : ''}${note}`.slice(0, 300) }
      }
    }

    const credit = state.points !== undefined ? { credit: state.points } : {}
    const streak = state.streak !== undefined ? { streak: state.streak } : {}

    if (state.claimed) {
      return await runExtras({ outcome: 'done', ...credit, ...streak, message: `今天已签到${state.streak ? `，连续 ${state.streak} 天` : ''}` })
    }
    if (!state.found) return nonSettled('inactive', '活动里没有每日签到任务', { signIn: 'kept' }, at)
    if (!state.claimable) {
      return await runExtras(nonSettled('ineligible', '今日签到暂不可领：豆包按账号投放这个活动，你的账号当前没被投放', { streak: streak.streak, signIn: 'kept' }, at))
    }

    if (!browserCheckinEnabled()) {
      return await runExtras(nonSettled('ineligible', '今日未签。代签已关闭（DOUBAO_CHECKIN_BROWSER=off），请去豆包电脑版点一下', { streak: streak.streak, signIn: 'kept' }, at))
    }

    const key = accountKey(session)
    const day = localDay(at)
    const record = readDayRecord(key, { now: at })
    if (record?.clickedAt) {
      // 今天已经点过了：只回读状态，不重复点
      let after
      try { after = await readState(session) } catch { after = null }
      if (after?.claimed) {
        return await runExtras({ outcome: 'done', ...credit, ...(after.streak !== undefined ? { streak: after.streak } : streak), message: `今天已签到${after.streak ? `，连续 ${after.streak} 天` : ''}` })
      }
      return nonSettled('failed', '今天已经点过签到，豆包那边还没落账；不会重复提交', { signIn: 'kept' }, at)
    }

    const runner = browser ?? browserCheckin
    const result = await runner(session, {
      reserve: async () => { writeDayRecord(key, { day, clickedAt: new Date(at).toISOString() }) },
    })

    if (result?.status === 'claimed') {
      const got = result.credit ? { credit: result.credit } : credit
      const days = result.streak ? { streak: result.streak } : streak
      return await runExtras({ outcome: 'claimed', ...got, ...days, message: result.message || '签到成功' })
    }
    if (result?.status === 'done') return await runExtras({ outcome: 'done', ...credit, ...streak, message: result.message || '今天已签到' })
    if (result?.status === 'pending') {
      let after
      try { after = await readState(session) } catch { after = null }
      if (after?.claimed) {
        return await runExtras({ outcome: 'claimed', ...credit, ...(after.streak !== undefined ? { streak: after.streak } : streak), message: '签到成功' })
      }
      return nonSettled('failed', result.message || '点了签到但没等到回执，稍后会自动回查', { signIn: 'kept' }, at)
    }
    if (result?.status === 'inactive') {
      return nonSettled('ineligible', `${result.message || '活动页上没有可点的签到卡片'} 未签，请去豆包电脑版点一下`, { ...credit, ...streak, signIn: 'kept' }, at)
    }
    const msg = result?.message || '代签失败'
    if (/滑块|验证|风控|security|频繁|429/i.test(String(msg))) {
      return nonSettled(/滑块|验证/.test(String(msg)) ? 'captcha' : 'failed', String(msg), { signIn: 'kept' }, at)
    }
    return nonSettled('failed', String(msg), { signIn: 'kept' }, at)
  } catch (error) {
    const msg = String(error?.message || error)
    if (error?.signIn === 'expired') return nonSettled('failed', `登录已失效：${msg}`, { signIn: 'expired' }, at)
    if (error?.code === 'captcha_required' || /滑块|验证|captcha/i.test(msg)) return nonSettled('captcha', msg, { signIn: 'kept' }, at)
    return nonSettled('failed', msg, { signIn: 'kept' }, at)
  }
}

export const _internal = { DETAIL_PATH, campaignGroup, readState, accountKey, claimReadyTasks, taskConfirmed }
