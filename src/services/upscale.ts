import { h, Session, trimSlash } from 'koishi'
import AdmZip from 'adm-zip'
import type { Runtime } from '../runtime'
import { DEFAULT_MAX_PIXELS, download, extractImages, NetworkError, Size } from '../utils'
import { reviewResult, scheduleRecall } from './imageResult'
import { collectSourceImage } from '../interactions/sourceImage'

// NovelAI 前端 757cf81，模块 391940 / 679472。独立超分按原图计价，无 Opus 免费档。
const limits = [1048576, 1747627, 2446678, 3145728]
export function upscaleCost(pixels: number) {
  if (!Number.isSafeInteger(pixels) || pixels <= 0) return 0
  return limits.findIndex(limit => pixels <= limit) + 1
}

async function requestUpscale(runtime: Runtime, token: string, png: Buffer, size: Size) {
  const { ctx, config } = runtime
  const data = new FormData()
  data.append('image', new Blob([new Uint8Array(png)], { type: 'image/png' }))
  data.append('request', new Blob([JSON.stringify({
    image: 'image', model: 'nai-diffusion-5-curated', declared_blur_sigma: 0,
  })], { type: 'application/json' }))
  const headers = new Headers(config.headers)
  headers.delete('content-type') // multipart 边界由 HTTP 客户端生成
  headers.set('Authorization', 'Bearer ' + token)
  const res = await ctx.http(trimSlash(config.endpoint) + '/ai/upscale', {
    method: 'POST', headers: Object.fromEntries(headers.entries()), data,
    responseType: 'arraybuffer', timeout: config.requestTimeout,
  })

  let output: Buffer = Buffer.from(res.data)
  if (output.subarray(0, 4).toString('hex') === '504b0304') {
    const entry = new AdmZip(output).getEntries().find(item => /^image.*\.png$/i.test(item.entryName))
    if (!entry || entry.header.size > 128 * 1024 * 1024) throw new Error('Invalid upscale archive')
    output = entry.getData()
  }
  const sharp = (await import('sharp')).default
  const meta = await sharp(output).metadata()
  if (meta.format !== 'png' || meta.width !== size.width * 2 || meta.height !== size.height * 2) {
    throw new Error('Invalid upscale output')
  }
  return 'data:image/png;base64,' + output.toString('base64')
}

export async function runUpscale(runtime: Runtime, session: Session<'authority'>, input: string, estimate = false) {
  const { ctx, config, membershipSystem: members, queueSystem: queue } = runtime
  const { userId } = session
  const msg = (key: string, params?: object) => session.text('commands.novelai.messages.' + key, params)
  const info = (key: string, params?: object) => session.text('commands.novelai.upscale.messages.' + key, params)
  const parsed = extractImages(input)
  if (parsed.input.trim()) return info('fixed')

  if (!estimate && config.membershipEnabled) {
    const allowed = members.canUseDrawing(userId, session)
    if (typeof allowed === 'string') return allowed
  }
  const original = await collectSourceImage(session, parsed.urls, estimate)
  if (original.error) return original.error
  let png: Buffer
  let size: Size
  let cost: number
  const charge = config.membershipEnabled && config.pointsEnabled
  try {
    const image = await download(ctx, original.url)
    const sharp = (await import('sharp')).default
    const source = sharp(Buffer.from(image.buffer))
    const { width, height, format, pages } = await source.metadata()
    if (!width || !height || !['png', 'jpeg'].includes(format) || pages > 1) return msg('unsupported-file-type')
    cost = upscaleCost(width * height)
    const maxPixels = session.resolve(config.maxPixels) ?? DEFAULT_MAX_PIXELS
    const limit = maxPixels < DEFAULT_MAX_PIXELS ? maxPixels - 1 : DEFAULT_MAX_PIXELS
    const side = session.resolve(config.maxResolution) || 0
    // 官网允许恰好 1536×2048。管理员另设的较小生成上限仍按严格小于检查原图。
    if (!cost || width * height > limit || (side && Math.max(width, height) > side)) {
      return info('too-large', { width, height, limit, side: side || '∞' })
    }
    const result = await source.rotate().png().toBuffer({ resolveWithObject: true })
    png = result.data
    size = result.info
  } catch (err) {
    return err instanceof NetworkError ? msg(err.message.slice(1), err.params) : msg('download-error')
  }

  const { width, height } = size
  const price = info('price', { width, height, outWidth: width * 2, outHeight: height * 2, cost })
  if (estimate) return charge ? price + '\n' + msg('enhance-points', { points: cost }) : price

  const check = queue.canAddTask(userId)
  if (!check.canAdd) {
    const [key, ...params] = check.message.split(':')
    return msg(key, params.map(Number))
  }
  queue.incrementUserTask(userId)
  let deducted = false
  let completed = false
  let slot: number | null = null
  let started: number
  try {
    if (charge) {
      if (await members.deductPoints(userId, cost) === -1) {
        return msg('points-insufficient', [members.getPoints(userId), cost])
      }
      deducted = true
    }
    const { totalWaiting, userQueue } = queue.getQueueStatus(userId)
    const position = config.showQueueInfo ? msg('queue-position', [totalWaiting + 1, userQueue]) + '\n' : ''
    await session.send(position + price + (deducted ? msg('points-deducted', [cost]) : ''))

    slot = await queue.acquireCustomSlot(60000, 'upscale')
    if (slot == null) throw new NetworkError('.queue-busy')
    started = Date.now()
    if (runtime.thirdParty()) throw new NetworkError('.unknown-error')
    const previous = (session as any).runtime
    let dataUrl: string
    try {
      ;(session as any).runtime = { ...previous, _forcedTokenIndex: slot }
      const token = await runtime.getToken(session)
      if (config.membershipEnabled) members.updateLastDrawTime(userId)
      dataUrl = await requestUpscale(runtime, token, png, size)
    } finally {
      ;(session as any).runtime = previous
    }
    const recordUsage = () => {
      completed = true
      if (config.membershipEnabled) members.incrementUsage(userId, 1)
    }
    const blocked = await reviewResult(runtime, session, dataUrl, recordUsage)
    if (blocked !== undefined) {
      if (!completed) throw new NetworkError('.image-review-error')
      return blocked
    }
    const ids = await session.send(h.image(dataUrl))
    if (!ids.length) throw new NetworkError('.unknown-error')
    recordUsage()
    scheduleRecall(runtime, session, ids)
  } catch (err) {
    // 请求可能已被服务端处理，不重试，也不把带令牌或图片的异常对象写入日志。
    let reason = err instanceof NetworkError ? msg(err.message.slice(1), err.params) : info('failed')
    if (err.response?.status === 402) reason = info('anlas')
    if (deducted && !completed) {
      await members.refundPoints(userId, cost)
      reason += msg('points-refunded', [cost])
    }
    return reason
  } finally {
    queue.userTasks[userId] = Math.max(0, queue.userTasks[userId] - 1)
    if (slot != null) queue.releaseCustomSlot(slot, Date.now() - started, completed ? '成功' : '失败', 'upscale')
  }
}
