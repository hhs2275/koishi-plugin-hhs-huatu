import { h, Session } from 'koishi'
import { extractImages } from '../utils'

function attached(session: Session) {
  return h.select(session.elements ?? [], 'img').map(el => el.attrs.src).filter(Boolean)
}

// 只收底图。精准参考图由后续 -P 交互单独收取，等待期间不占用绘图槽位。
export async function collectSourceImage(session: Session, fallback: string[], estimate = false) {
  const message = (key: string) => session.text('commands.novelai.messages.' + key)
  let urls = attached(session)
  if (!urls.length) urls = fallback
  if (!urls.length && session.quote) urls = extractImages(session.quote.content || '').urls
  if (!urls.length) {
    await session.send(message(estimate ? 'source-wait-estimate' : 'source-wait-image'))
    const reply = await session.prompt(s => attached(s), { timeout: 60000 })
    if (!reply) return { error: message('source-timeout') }
    if (!reply.length) return { error: message('source-no-image') }
    urls = reply
  }
  if (urls.length !== 1) return { error: message('too-many-images') }
  return { url: urls[0] }
}
