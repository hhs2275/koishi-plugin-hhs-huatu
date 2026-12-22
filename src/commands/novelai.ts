// novelai 主绘图命令（含快捷别名、选项解析）与 upscale 子命令
import { Context, h, Session, trimSlash } from 'koishi'
import { Config, defaultResolution, modelMap, models, parseResolution, resolutionError, sampler, scheduler, upscalers } from '../config'
import * as v5Reference from '../services/preciseReferenceV5'
import { ImageData, StableDiffusionWebUI } from '../types'
import * as enhance from '../services/enhance'
import { runUpscale } from '../services/upscale'
import { collectSourceImage } from '../interactions/sourceImage'
import { download, extractImages, forceDataPrefix, getImageSize, NetworkError } from '../utils'
import { Runtime } from '../runtime'
import { runInpaintInteraction, taskSizeError } from '../interactions/inpaint'
import { runPreciseRefInteraction } from '../interactions/preciseRef'
import { calculateTaskPointsCost, getTaskDrawCount } from '../services/points'
function extractOptionsFromUndesired(undesired: string): { cleanedUndesired: string; extractedOptions: any } {
  const extractedOptions: any = {}
  let cleanedUndesired = undesired.trim()

  // 定义选项模式，按优先级排序（更具体的模式在前）
  const optionPatterns = [
    { pattern: /(?:^|\s)(?:-E|--magnitude)(?:\s+|=)(\S+)/g, key: 'magnitude' },
    { pattern: /(?:^|\s)(?:-z|--enhance-scale)(?:\s+|=)(\S+)/g, key: 'enhanceScale' },
    { pattern: /(?:^|\s)--estimate(?=\s|$)/g, key: 'estimate', value: true },
    // 带引号的选项（优先级最高）
    { pattern: /-K\s+["']([^"']*)["']/g, key: 'chars' },
    { pattern: /-m\s+["']([^"']*)["']/g, key: 'model' },
    { pattern: /-s\s+["']([^"']*)["']/g, key: 'sampler' },
    { pattern: /-r\s+["']([^"']*)["']/g, key: 'resolution' },
    { pattern: /-o\s+["']([^"']*)["']/g, key: 'output' },
    { pattern: /-C\s+["']([^"']*)["']/g, key: 'scheduler' },

    // 不带引号的选项
    { pattern: /-K\s+(\S+)/g, key: 'chars' },
    { pattern: /-m\s+(\w+)/g, key: 'model' },
    { pattern: /-s\s+(\w+)/g, key: 'sampler' },
    { pattern: /-r\s+(\S+)/g, key: 'resolution' },
    { pattern: /-o\s+(\w+)/g, key: 'output' },
    { pattern: /-O\s*/g, key: 'override', value: true },
    { pattern: /-x\s+(\d+)/g, key: 'seed' },
    { pattern: /-t\s+(\d+)/g, key: 'steps' },
    { pattern: /-c\s+([\d.]+)/g, key: 'scale' },
    { pattern: /-R\s+([\d.]+)/g, key: 'rescale' },
    { pattern: /(?:^|\s)(?:-n|--noise)\s+(\S+)/g, key: 'noise' },
    { pattern: /(?:^|\s)(?:-N|--strength)\s+(\S+)/g, key: 'strength' },
    { pattern: /(?:^|\s)(?:-e|--enhance)(?=\s|$)/g, key: 'enhance', value: true },
    { pattern: /(?:^|\s)(?:-M|--inpaint)(?=\s|$)/g, key: 'inpaint', value: true },
    // Variety+ 纯开关：裸 -v 即开启；兼容旧写法 "-v <数值>"（数值一并吞掉，不再使用）。
    // 前瞻要求 -v 前是行首/空白、后不能紧跟词字符，避免误吞 "-very" 之类文本；
    // "-v 1girl" 中的 "1girl" 因数字组后瞻失配而完整保留。
    { pattern: /(?:^|\s)-v(?:\s+[\d.]+(?=\s|$))?(?![\w-])/g, key: 'variety', value: true },
    { pattern: /-H\s*/g, key: 'hiresFix', value: true },
    { pattern: /-S\s*/g, key: 'smea', value: true },
    { pattern: /-d\s*/g, key: 'smeaDyn', value: true },
    { pattern: /-C\s+(\w+)/g, key: 'scheduler' },
    { pattern: /-D\s*/g, key: 'decrisper', value: true },
    { pattern: /-T\s*/g, key: 'noTranslator', value: true },
    { pattern: /-i\s+(\d+)/g, key: 'iterations' },
    { pattern: /-b\s+(\d+)/g, key: 'batch' },

  ]

  // 提取选项
  for (const { pattern, key, value } of optionPatterns) {
    const matches = [...cleanedUndesired.matchAll(pattern)]
    for (const match of matches) {
      if (value !== undefined) {
        extractedOptions[key] = value
      } else if (match[1]) {
        extractedOptions[key] = match[1]
      }
      // 从 undesired 中移除这个选项
      cleanedUndesired = cleanedUndesired.replace(match[0], '').trim()
    }
  }

  // 清理多余的空白和可能残留的引号（含工作站使用的中文引号 “ ” 与 ‘ ’）
  cleanedUndesired = cleanedUndesired.replace(/\s+/g, ' ').trim()
  cleanedUndesired = cleanedUndesired.replace(/^["'“‘]|["'”’]$/g, '').trim()

  return { cleanedUndesired, extractedOptions }
}


function usesEnhance(options: Record<string, unknown>) {
  return options.enhance || options.magnitude != null || options.enhanceScale != null || options.estimate
}

export function registerNovelai(ctx: Context, config: Config, runtime: Runtime) {
  const { membershipSystem, queueSystem, useFilter, useBackend, thirdParty, noImage, some, step } = runtime
  const recentCommandMessages = new Map<string, number>()
  const commandDedupWindow = 30_000

  // 某些适配器在重连或消息回执异常时，可能会把同一条消息重复投递。
  // 只使用消息 ID 去重，避免把用户连续发送的相同绘图指令误判为重复。
  const isDuplicateCommand = (session: Session): boolean => {
    const messageId = session.messageId
    if (!messageId) return false

    const now = Date.now()
    for (const [key, timestamp] of recentCommandMessages) {
      if (now - timestamp > commandDedupWindow) recentCommandMessages.delete(key)
    }

    const key = [session.platform, session.selfId, session.channelId, session.userId, messageId].join(':')
    if (recentCommandMessages.has(key)) {
      ctx.logger.warn(`检测到重复绘图消息，已忽略：messageId=${messageId}`)
      return true
    }

    recentCommandMessages.set(key, now)
    return false
  }

  // nai4-5 / nai4-5c 别名只认 ASCII 连字符（-），但用户可能输入其他 Unicode 横杠
  // （如 U+2011 ‑、U+2013 –、U+FF0D － 等）。这里在命令解析前把指令首词中的横杠归一化，
  // 使这些变体也能命中别名，同时保持原有的指令触发语义（群聊无前缀/@ 依然不会触发）。
  ctx.before('attach', (session) => {
    session.stripped.content = session.stripped.content.replace(
      /^(\S*?nai4)[\u2010-\u2015\u2212\uFE63\uFF0D](5c?)(?=\s|$)/i,
      '$1-$2',
    )
    // 部分适配器把图片紧接在开关后，Koishi 会把 -e<img .../> 当成组合短选项。
    if (session.stripped.content.includes('<img')) {
      if (/^\S*?(?:放大|超分|upscale|拡大|agrandir|vergrößern)(?=\s|<img)/i.test(session.stripped.content)) {
        session.stripped.content = session.stripped.content.replace(/(\S)(?=<img\b)/g, '$1 ')
      }
      const name = session.stripped.content.split(/\s/, 1)[0].replace(/^[^\w]+/, '').toLowerCase()
      if (Object.hasOwn(cmd._aliases, name)) {
        session.stripped.content = session.stripped.content.replace(/(\s(?:-e|--enhance|--estimate|(?:-E|-z|-N|-n|--magnitude|--enhance-scale)\s+[^\s<]+))(?=<img\b)/g, '$1 ')
      }
    }
  })

  const cmd = ctx.command('novelai [prompts...]')
    .alias('nai')
    .alias('imagine')
    .alias('nai4', { options: { model: 'nai-v4-full' } })
    .alias('nai4c', { options: { model: 'nai-v4-curated-preview'} })
    .alias('nai4-5c', { options: { model: 'nai-v4-5-curated'} })
    .alias('nai4-5', { options: { model: 'nai-v4-5-full' } })
    .alias('nai5c', { options: { model: 'nai-v5-curated'} })
    .alias('nai5', { options: { model: 'nai-v5-full' } })
    .alias('nai5m', { options: { model: 'nai-v5-full-medium' } })
    .userFields(['authority'])
    .shortcut('imagine', { i18n: true, fuzzy: true })
    .shortcut('enhance', { i18n: true, fuzzy: true, options: { enhance: true } })
    .option('enhance', '-e', { hidden: some(thirdParty, noImage) })
    .option('magnitude', '-E <level:string>', { hidden: some(thirdParty, noImage) })
    .option('enhanceScale', '-z, --enhance-scale <factor:string>', { hidden: some(thirdParty, noImage) })
    .option('estimate', '--estimate', { hidden: some(thirdParty, noImage) })
    .option('model', '-m <model>', { type: models, hidden: thirdParty })
    .option('resolution', '-r <resolution>', { type: parseResolution })
    .option('output', '-o', { type: ['minimal', 'default', 'verbose'] })
    .option('override', '-O')
    .option('sampler', '-s <sampler>')
    .option('seed', '-x <seed:number>')
    .option('steps', '-t <step>', { type: step })
    .option('scale', '-c <scale:number>')
    .option('rescale', '-R <rescale:number>')
    .option('noise', '-n <noise:number>', { hidden: thirdParty })
    .option('strength', '-N <strength:number>')
    .option('variety', '-v') // NovelAI Variety+：纯开关，值由插件按模型与分辨率自动计算；官网无此开关的模型（v5 等）忽略
    .option('hiresFix', '-H', { hidden: () => config.type !== 'sd-webui' })
    .option('hiresFixSteps', '<step>', { type: step, hidden: () => config.type !== 'sd-webui' })
    .option('smea', '-S', { hidden: () => config.model !== 'nai-v3' })
    .option('smeaDyn', '-d', { hidden: () => config.model !== 'nai-v3' })
    .option('scheduler', '-C <scheduler:string>', {
      hidden: () => config.type === 'naifu',
      type: ['token', 'login'].includes(config.type)
        ? scheduler.nai
        : config.type === 'sd-webui'
          ? scheduler.sd
          : config.type === 'stable-horde'
            ? scheduler.horde
            : [],
    })
    .option('decrisper', '-D', { hidden: thirdParty })
    .option('undesired', '-u <undesired:text>')
    .option('noTranslator', '-T', { hidden: () => !ctx.translator || !config.translator })
    .option('iterations', '-i <iterations:posint>', { fallback: 1, hidden: () => config.maxIterations <= 1 })
    .option('batch', '-b <batch:posint>', { fallback: 1, hidden: () => config.maxIterations <= 1 })
    .option('chars', '-K <chars>')
    .option('inpaint', '-M', { hidden: thirdParty })
    .option('preciseRef', '-P', { hidden: thirdParty, params: { max: config.maxPreciseRefImages } })
    .option('preciseRefParams', '-p <params:string>', { hidden: thirdParty })  // 精准参考参数

    .action(async ({ session, options, root }, ...prompts) => {
      if (isDuplicateCommand(session)) return

      // Koishi 会把引用内容追加为末尾参数，-u 还会把它直接拼到反向提示词后。
      // 增强单独从引用取图，不能把引用里的文字和选项当成本次指令。
      const quote = root && session.quote?.content ? h.unescape(session.quote.content) : ''
      if (quote && options.undesired?.endsWith(quote)) {
        const own = options.undesired.slice(0, -quote.length)
        if (usesEnhance(options) || usesEnhance(extractOptionsFromUndesired(own).extractedOptions)) {
          options.undesired = own
        }
      } else if (quote && prompts.at(-1) === quote && usesEnhance(options)) {
        prompts.pop()
      }

      // 将 prompts 数组转换为字符串
      let input = prompts.join(' ')

      // 从元素树提取图片 URL（官方推荐方式，attrs.src 已反转义），
      // 供 generateImage / inpaint 等后续流程使用，并随 options 保存供重画复用
      let imageUrls = h.select(session.elements ?? [], 'img').map(el => el.attrs.src)

      // 处理可能被错误包含在 undesired 中的其他选项
      if (options.undesired) {
        // -u 读取剩余全文，先取出末尾的图片，避免把链接当作选项或反向提示词。
        const negative = extractImages(options.undesired)
        if (!imageUrls.length && negative.urls.length) {
          imageUrls = [...extractImages(input).urls, ...negative.urls]
        }
        const { cleanedUndesired, extractedOptions } = extractOptionsFromUndesired(negative.input)
        options.undesired = cleanedUndesired

        // 将提取的选项合并到 options 中
        if (extractedOptions.resolution !== undefined) {
          extractedOptions.resolution = parseResolution(extractedOptions.resolution)
        }
        Object.assign(options, extractedOptions)

        // 调试日志
        if (config.debugLog) {
          ctx.logger.info(`[Undesired Debug] 原始 undesired: ${options.undesired}`)
          ctx.logger.info(`[Undesired Debug] 清理后 undesired: ${cleanedUndesired}`)
          ctx.logger.info(`[Undesired Debug] 提取的选项: ${JSON.stringify(extractedOptions)}`)
        }
      }

      // 调试日志（受配置控制）
      if (config.debugLog) {
        ctx.logger.info(`[Characters Debug] 接收到的 prompts 数组: ${JSON.stringify(prompts)}`)
        ctx.logger.info(`[Characters Debug] 接收到的 input: ${input}`)
        ctx.logger.info(`[Characters Debug] 接收到的 options: ${JSON.stringify(options)}`)
      }

      if (usesEnhance(options)) options.enhance = true
      if (!input?.trim() && !options.enhance) {
        return session.execute('help novelai')
      }

      // 检查会员状态和使用次数限制
      if (config.membershipEnabled) {
        const userId = session.userId
        const canUse = membershipSystem.canUseDrawing(userId, session)

        if (typeof canUse === 'string') {
          return canUse // 返回错误消息
        }

        const canUseNai5 = membershipSystem.canUseNai5(userId, session, options.model || config.model)
        if (typeof canUseNai5 === 'string') {
          return canUseNai5
        }
      }

      const userId = session.userId

      // 在任何上传交互前拦截不支持的 V5 组合（尤其是 -P -M）。
      if (options.preciseRef) {
        const error = v5Reference.usageError(modelMap[options.model || config.model], config.type, options.inpaint)
        if (error) return session.text(error)
      }
      // 增强的尺寸和强度同时参与计费、重画与实际请求，必须在预扣前确定。
      let enhanceImage: ImageData
      if (options.enhance) {
        const invalid = enhance.validate(runtime, session, options)
        if (invalid) return invalid
        if (session.user.authority < session.resolve(config.authLv)
          || (config.defaultPromptSw && session.user.authority < session.resolve(config.authLvDefault))) {
          return session.text('internal.low-authority')
        }
        if (!useFilter(config.features.image)(session)) return session.text('commands.novelai.messages.invalid-content')
        const extracted = extractImages(input)
        input = extracted.input.trim()
        if (!options.estimate && !input && (options.override || !session.resolve(config.basePrompt))) {
          return session.text('commands.novelai.messages.expect-prompt')
        }
        const source = await collectSourceImage(session, imageUrls.length ? imageUrls : extracted.urls, options.estimate)
        if (source.error) return source.error
        imageUrls = [source.url]
        try {
          enhanceImage = await download(runtime.ctx, imageUrls[0])
          const { width, height } = getImageSize(enhanceImage.buffer)
          if (!width || !height) return session.text('commands.novelai.messages.download-error')
          const error = enhance.resolveSize(session, options, { width, height }, modelMap[options.model || config.model])
          if (error) return error
        } catch (err) {
          if (err instanceof NetworkError) return session.text('commands.novelai.messages' + err.message, err.params)
          return session.text('commands.novelai.messages.download-error')
        }
      } else if (!options.inpaint) {
        options.resolution ??= defaultResolution(session, config)
      }
      if (imageUrls.length) {
        ; (options as any)._imageUrls = imageUrls
      }
      if (options.resolution) {
        const error = taskSizeError(runtime, session, options, options.resolution)
        if (error) return error
      }
      // 官网计价模块对单张基础费用超过 140 Anlas 的参数返回无效。
      if (options.enhance && enhance.paidCost(options, modelMap[options.model || config.model]) > 140) {
        return session.text('commands.novelai.messages.enhance-cost-limit')
      }
      const inpaintResult = await runInpaintInteraction(runtime, session, options, input)
      if (inpaintResult.error) return inpaintResult.error
      input = inpaintResult.input

      const preciseRefError = await runPreciseRefInteraction(runtime, session, options)
      if (preciseRefError) return preciseRefError
      if (options.estimate) return enhance.estimate(runtime, session, options)

      // 检查用户是否可以添加任务
      const canAddResult = queueSystem.canAddTask(userId)
      if (!canAddResult.canAdd) {
        const [msgKey, ...params] = canAddResult.message.split(':')
        return session.text(`commands.novelai.messages.${msgKey}`, params.map(p => parseInt(p) || p))
      }

      const { width: resWidth, height: resHeight } = options.resolution

      // ========== 点数计算与预扣 ==========
      let pointsCost = 0
      let nai5Overage = false
      if (config.pointsEnabled && config.membershipEnabled) {
        // 确定是否图生图（用于步数与计费判断）
        // 优先从 session.elements（适配器解析好的元素树，不触发字符串解析）判断，
        // 同时兼容文本中手写的 <img> 标记，避免 `>_<` 导致 h.parse 误判
        const isImg2Img = imageUrls.length > 0
          || /<img\b[^>]*?>/i.test(input || '')
          || !!options.inpaint

        // 确定精准参考图片数量
        const preciseRefCount = (options as any)?._preciseRefImages?.length || 0
        const drawCount = getTaskDrawCount(options)
        const resolvedModel = options.model || config.model

        // Medium 请求固定 14 步，计价使用独立公式。
        if (membershipSystem.isNai5MediumModel(resolvedModel)) {
          options.steps = 14
        }

        // nai5 日限内走 Opus 免费档；超出后按 Anlas 估算扣点（标准分辨率也会扣）
        const cost = calculateTaskPointsCost(
          runtime, session, options, resWidth, resHeight, isImg2Img, preciseRefCount,
          userId, resolvedModel, drawCount,
        )
        pointsCost = cost.total
        nai5Overage = cost.overageCount > 0
        if (membershipSystem.isNai5Model(resolvedModel)) {
          ; (options as any)._nai5FreeCount = cost.freeCount
          if (cost.freeCount > 0 && membershipSystem.getNai5DailyLimit(userId) > 0) {
            const reserveCount = Math.round(membershipSystem.getNai5UsageWeight(resolvedModel) * cost.freeCount * 10) / 10
            membershipSystem.reserveNai5Usage(userId, reserveCount)
            ; (options as any)._reservedNai5 = reserveCount
          }
        }

        if (pointsCost > 0) {
          const result = await membershipSystem.deductPoints(userId, pointsCost)
          if (result === -1) {
            if ((options as any)._reservedNai5) membershipSystem.releaseNai5Usage(userId, (options as any)._reservedNai5)
            delete (options as any)._reservedNai5
            const currentPoints = membershipSystem.getPoints(userId)
            return session.text('commands.novelai.messages.points-insufficient', [currentPoints, pointsCost])
          }
          // 存储已扣除的点数到 options，以便失败时退还
          ; (options as any)._deductedPoints = pointsCost
        }
      }

      // 先增加用户任务计数，再显示队列信息
      queueSystem.incrementUserTask(userId, 1)

      // 修改队列信息显示逻辑，显示添加任务后的数量
      const { totalWaiting, userQueue } = queueSystem.getQueueStatus(userId)
      const totalWithCurrent = totalWaiting + 1  // +1 表示包含当前即将添加的任务

      const showQueue = (totalWithCurrent > 0 || userQueue > 0) && config.showQueueInfo
      if (showQueue || pointsCost > 0 || nai5Overage) {
        if (showQueue) {
          ctx.logger.debug(`队列信息 - 总队列: ${totalWithCurrent}, 用户队列: ${userQueue}`)
        }

        const queueMsg = showQueue
          ? session.text('commands.novelai.messages.queue-position', [totalWithCurrent, userQueue])
          : ''
        const pointsInfo = (pointsCost > 0)
          ? session.text('commands.novelai.messages.points-deducted', [pointsCost])
          : ''
        const overageInfo = nai5Overage
          ? session.text(membershipSystem.isNai5BucketEnabled()
            ? 'commands.novelai.messages.nai5-bucket-exhausted'
            : 'commands.novelai.messages.nai5-overage-charged')
          : ''
        const charged = queueMsg ? queueMsg + pointsInfo : pointsInfo.replace(/^[,，、]\s*/, '')
        const notice = [charged, overageInfo].filter(Boolean).join('\n').trim()
        if (notice) await session.send(notice)

        // 在发送队列信息后立即更新lastDrawTime，而不是等到图片生成完成
        if (config.membershipEnabled) {
          membershipSystem.updateLastDrawTime(userId)
        }
      }

      // 保存用户最后一次任务
      queueSystem.saveLastTask(userId, session, options, input, pointsCost)

      // 添加任务到队列并处理
      return queueSystem.addTask({
        session,
        // 首次生成复用已校验的底图，重画历史只保留 URL。
        options: enhanceImage ? { ...options, _enhanceImage: enhanceImage } : options,
        input,
        isRedraw: false,
        resolve: () => { },  // 这些会被 addTask 方法重写
        reject: () => { }
      })
    })

  ctx.accept(['model', 'sampler'], (config) => {
    const getSamplers = () => {
      switch (config.type) {
        case 'sd-webui':
          return sampler.sd
        case 'stable-horde':
          return sampler.horde
        default:
          return { ...sampler.nai, ...sampler.nai3, ...sampler.nai4 }
      }
    }

    cmd._options.model.fallback = config.model
    cmd._options.sampler.fallback = config.sampler
    cmd._options.sampler.type = Object.keys(getSamplers())
  }, { immediate: true })

  const sdOnly = { hidden: () => config.type !== 'sd-webui' }
  ctx
    .intersect(useBackend('sd-webui', 'token', 'login'))
    .intersect(useFilter(config.features.upscale))
    .command('novelai.upscale [images...]', { captureQuote: false })
    .alias('放大', '超分', 'upscale')
    .userFields(['authority'])
    .shortcut('upscale', { i18n: true, fuzzy: true })
    .option('estimate', '--estimate', { hidden: thirdParty })
    .option('scale', '-s <scale:number>', { fallback: 2, ...sdOnly })
    .option('resolution', '-r <resolution>', { type: parseResolution, ...sdOnly })
    .option('crop', '-C, --no-crop', { value: false, ...sdOnly })
    .option('upscaler', '-1 <upscaler>', { type: upscalers, ...sdOnly })
    .option('upscaler2', '-2 <upscaler2>', { type: upscalers, ...sdOnly })
    .option('visibility', '-v <visibility:number>', sdOnly)
    .option('upscaleFirst', '-f', sdOnly)
    .action(async ({ session, options }, ...args) => {
      const input = args.join(' ')
      if (!thirdParty()) {
        if (isDuplicateCommand(session)) return
        if (session.user.authority < session.resolve(config.authLv)) return session.text('internal.low-authority')
        if (options.scale !== 2 || Object.keys(options).some(key => key !== 'scale' && key !== 'estimate')) {
          return session.text('commands.novelai.upscale.messages.fixed')
        }
        return runUpscale(runtime, session, input, options.estimate)
      }
      if (options.estimate) return session.text('commands.novelai.upscale.messages.nai-only')
      if (options.resolution) {
        const error = resolutionError(session, config, options.resolution)
        if (error) return session.text(error.path, error.param)
      }
      const source = await collectSourceImage(session, extractImages(input).urls)
      if (source.error) return source.error
      let image: ImageData
      try {
        image = await download(runtime.ctx, source.url)
      } catch (err) {
        if (err instanceof NetworkError) {
          return session.text(err.message, err.params)
        }
        ctx.logger.error(err)
        return session.text('commands.novelai.messages.download-error')
      }

      const payload: StableDiffusionWebUI.ExtraSingleImageRequest = {
        image: image.dataUrl,
        resize_mode: options.resolution ? 1 : 0,
        show_extras_results: true,
        upscaling_resize: options.scale,
        upscaling_resize_h: options.resolution?.height,
        upscaling_resize_w: options.resolution?.width,
        upscaling_crop: options.crop ?? true,
        upscaler_1: options.upscaler ?? config.upscaler,
        upscaler_2: options.upscaler2 ?? 'None',
        extras_upscaler_2_visibility: options.visibility ?? 1,
        upscale_first: options.upscaleFirst ?? false,
      }

      try {
        const { data } = await runtime.ctx.http<StableDiffusionWebUI.ExtraSingleImageResponse>(trimSlash(config.endpoint) + '/sdapi/v1/extra-single-image', {
          method: 'POST',
          timeout: config.requestTimeout,
          headers: {
            ...config.headers,
          },
          data: payload,
        })
        return h.image(forceDataPrefix(data.image))
      } catch (e) {
        ctx.logger.warn(e)
        return session.text('commands.novelai.messages.unknown-error')
      }
    })
}
