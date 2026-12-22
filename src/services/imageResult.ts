import { h, Session } from 'koishi'
import { auditImage, AuditResult } from '../imageAudit'
import type { Runtime } from '../runtime'

// 返回拦截提示时，调用方只能发送提示，不能继续发送原图。
export async function reviewResult(runtime: Runtime, session: Session, dataUrl: string, recordUsage: () => void) {
  // 图片审核
  // 审核范围：总开关 → 私聊开关/群聊过滤 → 排除群列表。
  // excludedGroups 优先级高于 enabledGroups；空 enabledGroups 表示所有未排除的群。
  const enabledGroups = runtime.config.enabledGroups || []
  const excludedGroups = runtime.config.excludedGroups || []
  const shouldReview = Boolean(
    runtime.config.imageReviewEnabled &&
    (session.guildId
      ? !excludedGroups.includes(session.guildId) &&
        (!enabledGroups.length || enabledGroups.includes(session.guildId))
      : runtime.config.reviewPrivate === true)
  )

  if (shouldReview) {
    try {
      if (runtime.config.debugLog) {
        runtime.ctx.logger.info('[图片审核] 开始图片审核...')
      }
      const auditResult: AuditResult = await auditImage(runtime.ctx, dataUrl, runtime.config)

      if (!auditResult.pass) {
        // 审核未通过的警告日志保留
        runtime.ctx.logger.warn(`[图片审核] 审核未通过: ${auditResult.message}, 分数: ${auditResult.score}`)

        // 审核不通过也扣减使用次数
        recordUsage()

        // 如果启用了禁言功能，则禁言用户
        if (runtime.config.muteOnReviewFailed && session.guildId && session.userId) {
          try {
            // 将秒转换为毫秒，Koishi的muteGuildMember API通常需要毫秒单位
            const muteTimeMs = runtime.config.muteTime * 1000
            if (runtime.config.debugLog) runtime.ctx.logger.info(`禁言用户 ${session.username || session.userId} ${runtime.config.muteTime}秒 (${muteTimeMs}毫秒)`)

            try {
              await session.bot.muteGuildMember(session.guildId, session.userId, muteTimeMs)
              if (runtime.config.debugLog) runtime.ctx.logger.info('禁言成功')
            } catch (err) {
              runtime.ctx.logger.error(`禁言失败: ${err}`)
            }
            return h('at', { id: session.userId }) + ' ' + session.text('commands.novelai.messages.image-review-failed-muted', [runtime.config.muteTime])
          } catch (muteError) {
            runtime.ctx.logger.error(`禁言用户失败: ${muteError}, 平台: ${session.platform}, 错误类型: ${muteError?.constructor?.name}`)
          }
        }

        return session.text('commands.novelai.messages.image-review-failed')
      }

      if (runtime.config.debugLog) {
        runtime.ctx.logger.info(`[图片审核] 审核通过: ${auditResult.message}, 分数: ${auditResult.score}`)
      }
    } catch (error) {
      // 错误日志保留
      runtime.ctx.logger.error(`[图片审核] 审核出错: ${error}`)
      // 如果配置为审核失败时阻止，则不发送图片
      if (runtime.config.imageReviewFailAction === 'block') {
        return session.text('commands.novelai.messages.image-review-error')
      }
      // 否则继续发送图片
    }
  }
}

export function scheduleRecall(runtime: Runtime, session: Session, messageIds: string[]) {
  if (messageIds.length && runtime.config.recallTimeout) {
    runtime.ctx.setTimeout(() => {
      for (const id of messageIds) {
        session.bot.deleteMessage(session.channelId, id)
      }
    }, runtime.config.recallTimeout)
  }
}
