// 局部重绘（Inpaint）多步交互流程：确认图片 -> 调暗原图 -> 等待用户涂白 -> 提取遮罩
import { h, Session } from 'koishi'
import { Runtime } from '../runtime'
import { ImageData } from '../types'
import { parseResolution, resolutionError } from '../config'
import { alignTo64, clampToNAILimit, darkenImage, download, extractImages, extractMaskWithAntiArtifact, NetworkError, Size } from '../utils'
import { calculateTaskPointsCost, getTaskDrawCount, STANDARD_MAX_PIXELS, STANDARD_MAX_STEPS } from '../services/points'

function inpaintSteps(runtime: Runtime, session: Session<'authority'>, options: any) {
  const { config, membershipSystem } = runtime
  return membershipSystem.isNai5MediumModel(options.model || config.model)
    ? 14 : options.steps ?? session.resolve(config.imageSteps)
}

function inpaintCostInfo(
  runtime: Runtime, session: Session<'authority'>, options: any, size: Size,
  steps: number, repeatCount = 1, standard = false,
) {
  const { config } = runtime
  if (!config.pointsEnabled || !config.membershipEnabled) return ''
  // -P 在局部重绘之后收图，此时还不知道参考图数量。
  const reference = options.preciseRef ? session.text('commands.novelai.messages.inpaint-reference-cost') : ''
  if (reference && standard) return reference
  const points = calculateTaskPointsCost(
    runtime, session, { ...options, steps }, size.width, size.height, true, 0,
    session.userId, options.model || config.model, getTaskDrawCount(options, repeatCount),
  ).total
  if (!standard) {
    if (reference && !points) return reference
    return session.text('commands.novelai.messages.inpaint-cost-info', [points]) + reference
  }
  // 常规尺寸与步数均在免费档内，无参考图时只有 NAI5 超额部分会扣点。
  return session.text(points > 0
    ? 'commands.novelai.messages.inpaint-standard-overage'
    : 'commands.novelai.messages.inpaint-standard-free', { points })
}

// 显式 -r、继承原图、重画共用同一条超限提示。只估算，不预占额度或扣点。
export function taskSizeError(runtime: Runtime, session: Session<'authority'>, options: any, size: Size, repeatCount = 1) {
  const { config } = runtime
  const error = resolutionError(session, config, size)
  if (!error) return
  if (!options.inpaint || !error.param?.recommended || !['token', 'login'].includes(config.type)) {
    return session.text(error.path, error.param)
  }

  // 已经是常规尺寸时直接沿用。否则像素上限一定高于常规档，从原图比例重新计算。
  const recommended = parseResolution(error.param.recommended)
  const same = recommended.width * recommended.height <= STANDARD_MAX_PIXELS
  let standard: Size = recommended
  if (!same) {
    // clampToNAILimit 用严格小于，常规档允许恰好 1024²。
    const normal = clampToNAILimit(size.width, size.height, STANDARD_MAX_PIXELS + 1, session.resolve(config.maxResolution))
    standard = { width: normal.recommendedWidth, height: normal.recommendedHeight }
  }

  const steps = inpaintSteps(runtime, session, options)
  const reducedSteps = steps > STANDARD_MAX_STEPS
    ? Math.min(STANDARD_MAX_STEPS, session.resolve(config.maxSteps) || STANDARD_MAX_STEPS)
    : undefined
  const stepOption = reducedSteps ? ' -t ' + reducedSteps : ''
  const command = '-r ' + standard.width + 'x' + standard.height + stepOption
  const cost = inpaintCostInfo(runtime, session, options, standard, reducedSteps ?? steps, repeatCount, true)
  if (same) {
    const label = session.text('commands.novelai.messages.inpaint-standard-same', { cost })
    return session.text(error.path, { ...error.param, recommended: error.param.recommended + stepOption + label })
  }
  return session.text(error.path, error.param) + '\n'
    + session.text('commands.novelai.messages.inpaint-standard', { command, cost })
}

/**
 * 等待用户发送一张图片，返回图片 URL。
 * - 返回 URL：收到带图消息
 * - 返回 ''：收到消息但没有图片（与超时区分，便于给出不同提示）
 * - 返回 undefined：超时
 */
async function promptForImage(session: Session<'authority'>, timeout: number): Promise<string | undefined> {
  const result = await session.prompt((s) => {
    // 官方推荐方式：从元素树取图，attrs.src 已反转义
    const [image] = h.select(s.elements ?? [], 'img')
    return image?.attrs.src ?? ''
  }, { timeout })
  return result as string | undefined
}

export interface InpaintInteractionResult {
  input: string
  error?: string
}

export async function runInpaintInteraction(
  runtime: Runtime,
  session: Session<'authority'>,
  options: any,
  input: string,
): Promise<InpaintInteractionResult> {
  const ctx = runtime.ctx
  const config = runtime.config
      if (options.inpaint) {
        try {
          // 1. 提取输入中的图片URL，并从 input 中移除图片元素只保留提示词
          //    优先使用 action 阶段从 session.elements 提取的 URL（官方方式），字符串兜底
          let imgUrl: string
          const extracted = extractImages(input)
          input = extracted.input
          imgUrl = options._imageUrls?.[0] || extracted.urls[0]

          // 2. 如果没有图片，提示用户发送并等待
          if (!imgUrl) {
            await session.send(session.text('commands.novelai.messages.inpaint-wait-image'))
            const imgSrc = await promptForImage(session, 60000)
            if (imgSrc === undefined) {
              return { input, error: session.text('commands.novelai.messages.inpaint-timeout') }
            }
            if (!imgSrc) {
              return { input, error: session.text('commands.novelai.messages.inpaint-no-mask') }
            }
            imgUrl = imgSrc
          }

          // 2. 下载原图（带重试：如果下载失败，提示用户重新发送参考图）
          let image: ImageData
          try {
            image = await download(ctx, imgUrl)
          } catch (err) {
            ctx.logger.warn(`[Inpaint] 参考图下载失败: ${err}`)
            await session.send(session.text('commands.novelai.messages.inpaint-image-download-failed'))
            const retryUrl = await promptForImage(session, 60000)
            if (retryUrl === undefined) {
              return { input, error: session.text('commands.novelai.messages.inpaint-timeout') }
            }
            if (!retryUrl) {
              return { input, error: session.text('commands.novelai.messages.inpaint-no-mask') }
            }
            imgUrl = retryUrl
            image = await download(ctx, imgUrl)
          }

          // 3. 优先使用 -r，否则继承原图尺寸并向上对齐。
          const source = options.resolution ?? await require('sharp')(Buffer.from(image.buffer)).metadata()
          const alignedWidth = alignTo64(source.width)
          const alignedHeight = alignTo64(source.height)
          const size = { width: alignedWidth, height: alignedHeight }

          // 4. 检查尺寸并预估点数
          const error = taskSizeError(runtime, session, options, size)
          if (error) return { input, error }

          const costInfo = inpaintCostInfo(runtime, session, options, size, inpaintSteps(runtime, session, options))

          const darkenResult = await darkenImage(image, 0.5, alignedWidth, alignedHeight)

          // 5. 发送调暗后的图片给用户
          await session.send(h('', [
            h.text(session.text('commands.novelai.messages.inpaint-step1', [alignedWidth, alignedHeight, costInfo])),
            h.image(darkenResult.dataUrl)
          ]))

          // 6. 等待用户发送涂白的图片（在队列外等待，不占用资源）
          // ⚠️ 此时函数暂停执行，darkenResult 被闭包保留
          const maskSrc = await promptForImage(session, 120000)
          if (maskSrc === undefined) {
            return { input, error: session.text('commands.novelai.messages.inpaint-timeout') }
          }

          // 7. 确认蒙版图片
          if (!maskSrc) {
            return { input, error: session.text('commands.novelai.messages.inpaint-no-mask') }
          }
          let maskUrl = maskSrc

          // 8. 下载用户涂白的图片（带重试：如果蒙版图下载失败，提示用户重新发送）
          let maskImageData: ImageData
          try {
            maskImageData = await download(ctx, maskUrl)
          } catch (err) {
            ctx.logger.warn(`[Inpaint] 蒙版图下载失败: ${err}`)
            await session.send(session.text('commands.novelai.messages.inpaint-mask-download-failed'))
            const retryMaskUrl = await promptForImage(session, 120000)
            if (retryMaskUrl === undefined) {
              return { input, error: session.text('commands.novelai.messages.inpaint-timeout') }
            }
            if (!retryMaskUrl) {
              return { input, error: session.text('commands.novelai.messages.inpaint-no-mask') }
            }
            maskUrl = retryMaskUrl
            maskImageData = await download(ctx, maskUrl)
          }

          // 9. 使用防伪影算法提取遮罩
          const maskBase64 = await extractMaskWithAntiArtifact(
            maskImageData,
            darkenResult.alignedWidth,
            darkenResult.alignedHeight
          )

          // 重画会清理 _alignedWidth/Height，保留实际尺寸供重新校验和计费。
          options.resolution = size

          // 10. 重画复用 URL，首次生成直接使用处理好的图片和遮罩。
          options._originalUrl = imgUrl
          options._maskUrl = maskUrl
          options._maskBase64 = maskBase64
          options._originalBase64 = darkenResult.originalBuffer.toString('base64')
          options._alignedWidth = alignedWidth
          options._alignedHeight = alignedHeight

          if (config.debugLog) {
            ctx.logger.info(`[Inpaint] 交互完成，成功提取遮罩，尺寸: ${darkenResult.alignedWidth}x${darkenResult.alignedHeight}，mask大小: ${maskBase64.length} 字节`)
          }
        } catch (err) {
          ctx.logger.error(err)
          if (err instanceof NetworkError) {
            return { input, error: session.text(err.message, err.params) }
          }
          return { input, error: session.text('commands.novelai.messages.inpaint-error') }
        }
      }
  return { input }
}
