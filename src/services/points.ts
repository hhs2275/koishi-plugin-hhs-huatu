import { Session } from 'koishi'
import type { Runtime } from '../runtime'

// 常规档的两个边界均可取等号，供点数计算和局部重绘建议共用。
export const STANDARD_MAX_PIXELS = 1024 * 1024
export const STANDARD_MAX_STEPS = 28

export function inStandardRange(pixels: number, steps: number) {
  return pixels <= STANDARD_MAX_PIXELS && steps <= STANDARD_MAX_STEPS
}

// 官网构建 09caa75 的计价模块 391940。Medium 的 14 步是请求参数，
// 计价使用 23 步的未取整值除以 1.75，最后才按强度向上取整。
export function generationCost(pixels: number, steps: number, v5: boolean, medium: boolean, strength = 1, smea = false, dyn = false) {
  const base = (n: number) => 2.951823174884865e-6 * pixels + 5.753298233447344e-7 * pixels * n
  let cost = medium ? base(23) / 1.75 : Math.ceil(base(steps))
  if (dyn) cost *= 1.4
  else if (smea) cost *= 1.2
  if (v5) cost *= 1.5
  return Math.max(Math.ceil(cost * strength), 2)
}

/**
 * 根据生成目标尺寸、步数、采样优化选项等计算本次任务的点数消耗。
 * 与调用方原有的启用开关（pointsEnabled / membershipEnabled）无关，
 * 由调用方自行判断是否需要计算。
 */
export function calculatePointsCost(
  runtime: Runtime,
  session: Session,
  options: any,
  width: number,
  height: number,
  isImg2Img: boolean,
  preciseRefCount: number = 0,
  chargeOpusFreeRange: boolean = false,
): number {
  const steps = options.steps ?? session.resolve(isImg2Img ? runtime.config.imageSteps : runtime.config.textSteps) ?? 23
  const { batch = 1, iterations = 1 } = options
  const total = batch * iterations
  const resolvedSmeaDyn = options.smeaDyn ?? runtime.config.smeaDyn ?? false
  const resolvedSmea = (options.smea ?? runtime.config.smea) || resolvedSmeaDyn

  return runtime.membershipSystem.calculatePointsCost({
    width,
    height,
    steps,
    smea: resolvedSmea,
    smeaDyn: resolvedSmeaDyn,
    strength: options.strength,
    isImg2Img,
    preciseRefCount,
    chargeOpusFreeRange,
    model: options.model,
  }) * total
}

/**
 * nai5 日限内按 Opus 免费档计费；超出部分跳过免费档，按 Anlas 估算扣点。
 * 非 nai5 或未启用日限时，全部按免费档规则计算。
 */
function getUnitPointsCost(
  runtime: Runtime,
  session: Session,
  options: any,
  width: number,
  height: number,
  isImg2Img: boolean,
  preciseRefCount: number,
  chargeOpusFreeRange: boolean = false,
  model?: string,
): number {
  const steps = options.steps ?? session.resolve(isImg2Img ? runtime.config.imageSteps : runtime.config.textSteps) ?? 23
  const resolvedSmeaDyn = options.smeaDyn ?? runtime.config.smeaDyn ?? false
  const resolvedSmea = (options.smea ?? runtime.config.smea) || resolvedSmeaDyn

  return runtime.membershipSystem.calculatePointsCost({
    width,
    height,
    steps,
    smea: resolvedSmea,
    smeaDyn: resolvedSmeaDyn,
    strength: options.strength,
    isImg2Img,
    preciseRefCount,
    chargeOpusFreeRange,
    model: model ?? options.model,
  })
}

export function calculateTaskPointsCost(
  runtime: Runtime,
  session: Session,
  options: any,
  width: number,
  height: number,
  isImg2Img: boolean,
  preciseRefCount: number = 0,
  userId?: string,
  model?: string,
  drawCount: number = 1,
): { total: number; perImage: number[]; freeCount: number; overageCount: number } {
  const uid = userId || session.userId
  const resolvedModel = model ?? options.model
  const count = Math.max(1, drawCount)
  const unitFree = getUnitPointsCost(runtime, session, options, width, height, isImg2Img, preciseRefCount, false, resolvedModel)
  const perImage: number[] = []

  // 常规档的 V5 基础生成才使用本地 V5 额度。参考图附加费单独计算。
  const steps = runtime.membershipSystem.isNai5MediumModel(resolvedModel)
    ? 14 : options.steps ?? session.resolve(isImg2Img ? runtime.config.imageSteps : runtime.config.textSteps) ?? 23
  if (!runtime.membershipSystem.isNai5Model(resolvedModel) || !inStandardRange(width * height, steps)) {
    return { total: unitFree * count, perImage: Array(count).fill(unitFree), freeCount: 0, overageCount: 0 }
  }

  const overageCount = runtime.membershipSystem.getNai5OverageCount(uid, count, resolvedModel)
  const freeCount = count - overageCount
  const unitOverage = overageCount > 0
    ? getUnitPointsCost(runtime, session, options, width, height, isImg2Img, preciseRefCount, true, resolvedModel)
    : unitFree

  for (let i = 0; i < freeCount; i++) perImage.push(unitFree)
  for (let i = 0; i < overageCount; i++) perImage.push(unitOverage)

  return {
    total: unitFree * freeCount + unitOverage * overageCount,
    perImage, freeCount, overageCount,
  }
}

export function getTaskDrawCount(options: any, extraCount: number = 1): number {
  const { batch = 1, iterations = 1 } = options || {}
  return Math.max(1, extraCount) * batch * iterations
}
