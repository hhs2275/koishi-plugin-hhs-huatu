import { Session } from 'koishi'
import { modelMap } from '../config'
import type { Runtime } from '../runtime'
import type { ImageData } from '../types'
import { closestMultiple, DEFAULT_MAX_PIXELS, Size } from '../utils'
import { generationCost, inStandardRange, calculateTaskPointsCost, getTaskDrawCount } from './points'
import { isNovelAIV5MediumModel, isNovelAIV5Model } from './opusQuota'

// NovelAI 09caa75，模块 108295、875333、133262。倍率菜单按原图尺寸筛选。
export const presets = [
  [0.2, 0], [0.4, 0], [0.5, 0], [0.6, 0], [0.7, 0.1],
] as const

export function scales({ width, height }: Size, model: string) {
  const pixels = width * height
  const portrait = Math.min(width, height) === 832 && Math.max(width, height) === 1216
  const result = portrait ? ['1.5', '1'] : [2, 1.5, 1].filter(scale =>
    pixels * scale ** 2 <= DEFAULT_MAX_PIXELS && width * scale % 64 === 0 && height * scale % 64 === 0
  ).map(String)
  if (isNovelAIV5Model(model) && width % 64 === 0 && height % 64 === 0 && pixels > 0 && pixels < 0.8 * DEFAULT_MAX_PIXELS) result.unshift('max')
  return result
}

// Max 的计价尺寸按 32 对齐，不能用它替换请求中的底图尺寸。
export function maxSize(source: Size): Size {
  const w = Math.floor(source.width / 16) * 32
  const h = Math.floor(source.height / 16) * 32
  const ratio = Math.min(1, Math.sqrt(DEFAULT_MAX_PIXELS / (w * h)))
  let width = Math.round(w * ratio / 32) * 32
  let height = Math.round(h * ratio / 32) * 32
  if (width * height > DEFAULT_MAX_PIXELS) {
    width = Math.floor(w * ratio / 32) * 32
    height = Math.floor(h * ratio / 32) * 32
  }
  return { width, height }
}

export function validate(runtime: Runtime, session: Session, options: any) {
  const message = (key: string) => session.text('commands.novelai.messages.enhance-' + key)
  if (!['token', 'login'].includes(runtime.config.type)) return message('backend')
  if (options.inpaint) return message('inpaint')
  if (+options.batch !== 1 || +options.iterations !== 1) return message('single')
  if (options.enhanceScale != null && options.resolution) return message('conflict')
  const magnitude = String(options.magnitude ?? 3)
  if (!/^[1-5]$/.test(magnitude)) return message('level')
  const preset = presets[Number(magnitude) - 1]
  options.strength = Number(options.strength ?? preset[0])
  options.noise = Number(options.noise ?? preset[1])
  if (!(options.strength >= 0.01 && options.strength <= 0.99 && options.noise >= 0 && options.noise <= 0.99)) {
    return message('range')
  }
  const model = modelMap[options.model || runtime.config.model]
  const steps = Number(options.steps ?? session.resolve(runtime.config.enhanceSteps) ?? 23)
  options.steps = isNovelAIV5MediumModel(model) ? 14 : steps
  if (!Number.isInteger(options.steps) || options.steps < 1 || options.steps > Math.min(50, session.resolve(runtime.config.maxSteps) || 50)) {
    return message('steps')
  }
  if (options.enhanceScale != null) {
    options.enhanceScale = String(options.enhanceScale).toLowerCase().replace(/^([12]|1\.5)[x×]$/, '$1')
    if (!['1', '1.5', '2', 'max'].includes(options.enhanceScale)) return message('scale')
    if (options.enhanceScale === 'max' && !isNovelAIV5Model(model)) return message('max')
  }
}

// 将最终计价尺寸写到 resolution，重画和首次预扣共用。
export function resolveSize(session: Session, options: any, source: Size, model: string) {
  const { width, height } = source
  options._enhanceSource = { width, height }
  if (options.resolution) return
  const available = scales(source, model)
  const scale = options.enhanceScale ?? available[0]
  if (scale === 'max' && (width % 64 || height % 64)) return session.text('commands.novelai.messages.enhance-max')
  if (!available.includes(scale)) {
    return session.text('commands.novelai.messages.enhance-unavailable', {
      width, height, scales: [...available, '-r'].join(' / '),
    })
  }
  options.enhanceScale = scale
  if (scale === 'max') {
    options.resolution = maxSize(source)
    if (options.resolution.width < 32 || options.resolution.height < 32) {
      return session.text('commands.novelai.messages.enhance-max')
    }
  } else {
    options.resolution = {
      width: closestMultiple(Math.floor(width * Number(scale))),
      height: closestMultiple(Math.floor(height * Number(scale))),
    }
  }
}

export function enhancePrompt(prompt: string, model: string, scale: string) {
  if (scale === 'max' || (!isNovelAIV5Model(model) && !model?.startsWith('nai-diffusion-4-5-'))
    || prompt.includes('upscaled, blurry')) return prompt
  const pos = prompt.search(/(?:^|\s|[,.:[\]{}、。])text:(?!:)/i)
  const tag = ', -2::upscaled, blurry::,'
  return pos < 0 ? prompt + tag : prompt.slice(0, pos) + tag + prompt.slice(pos)
}

export async function prepareImage(image: ImageData, size: Size, model: string) {
  const sharp = (await import('sharp')).default
  const png = sharp(Buffer.from(image.buffer)).resize(size.width, size.height, { fit: 'fill' })
  if (!isNovelAIV5Model(model)) png.flatten({ background: 'white' })
  return (await png.png().toBuffer()).toString('base64')
}

export function paidCost(options: any, model: string) {
  const { width, height } = options.resolution
  return generationCost(width * height, options.steps, isNovelAIV5Model(model), isNovelAIV5MediumModel(model), options.strength)
}

export function estimate(runtime: Runtime, session: Session, options: any) {
  const { width, height } = options.resolution
  const { steps, strength, noise } = options
  const name = options.model || runtime.config.model
  const model = modelMap[name]
  const refs = options._preciseRefImages?.length ?? 0
  const paid = paidCost(options, model)
  const free = inStandardRange(width * height, steps)
  const anlas = free ? 5 * refs : paid + 5 * refs
  const message = (key: string, params: object) => session.text('commands.novelai.messages.enhance-' + key, params)
  const lines = [message('preview', { width, height, steps, strength, noise, scale: options.enhanceScale ?? '-r', anlas })]
  if (free && isNovelAIV5Model(model)) lines.push(message('exhausted', { paid: paid + 5 * refs }))
  if (runtime.config.pointsEnabled && runtime.config.membershipEnabled) {
    const cost = calculateTaskPointsCost(runtime, session, options, width, height, true, refs,
      session.userId, name, getTaskDrawCount(options))
    lines.push(message('points', { points: cost.total }))
  }
  return lines.join('\n')
}
