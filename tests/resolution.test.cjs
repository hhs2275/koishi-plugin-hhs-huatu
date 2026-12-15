const { test } = require('node:test')
const assert = require('node:assert/strict')
const { App, Argv, h } = require('koishi')
const sharp = require('sharp')
const { Config, resolution, resolutionError, parseResolution } = require('../src/config.ts')
const { clampToNAILimit } = require('../src/utils.ts')
const { registerNovelai } = require('../src/commands/novelai.ts')

const { MembershipSystem } = require('../src/membershipSystem.ts')
const { taskSizeError, runInpaintInteraction } = require('../src/interactions/inpaint.ts')
const messages = require('js-yaml').load(require('node:fs').readFileSync(require.resolve('../src/locales/zh-CN.yml'), 'utf8'))
const locale = new App().i18n
locale.define('zh-CN', messages)
const text = (key, params) => locale.text(['zh-CN'], [key], params)

function billing(config) {
  return Object.assign(Object.create(MembershipSystem.prototype), { config,
    getNai5OverageCount: () => 0, canUseDrawing: () => true, canUseNai5: () => true })
}

const defaults = () => Config({ type: 'token', token: 'test', model: 'nai-v5-full',
  membershipEnabled: false, pointsEnabled: false, showQueueInfo: false })
const session = { text, resolve: value => typeof value === 'function' ? value(session) : value }

test('默认取消单边上限，像素上限严格小于 3145728，格式错误与超限分开处理', () => {
  const config = defaults()
  assert.equal(config.maxResolution, 0)
  assert.equal(config.maxPixels, 3145728)
  assert.equal(resolution('1344x2240', session, config).height, 2240)
  assert.throws(() => resolution('1536x2048', session, config), /messages.size-exceeded/)
  for (const bad of ['0x512', '512x', 'hello', 'constructor']) {
    assert.throws(() => parseResolution(bad), /messages.invalid-resolution/)
  }
  for (const sep of ['x', 'X', '×', '*']) {
    assert.deepEqual(parseResolution('545' + sep + '519'), { width: 576, height: 512, custom: true })
  }
  assert.deepEqual(parseResolution('竖图'), parseResolution('portrait'))
})

test('推荐值满足单边与像素限制，可直接交给 -r，极端比例也不会推荐零尺寸', () => {
  const config = defaults()
  for (const maxResolution of [0, 1920, 999, 64]) {
    config.maxResolution = () => maxResolution
    for (const [width, height] of [[1472, 2304], [2304, 1472], [1792, 1792], [64, 99999936], [1408, 2240]]) {
      const error = resolutionError(session, config, { width, height })
      const size = resolution(error.param.recommended, session, config)
      assert.ok(size.width * size.height < config.maxPixels)
      for (const side of [size.width, size.height]) {
        assert.ok(side >= 64 && side % 64 === 0)
        if (maxResolution) assert.ok(side <= maxResolution)
      }
      if (width === height) assert.equal(size.width, size.height)
    }
  }
  assert.throws(() => resolution('512x512', session, { ...config, maxPixels: 4096 }), /invalid-size-limits/)
  assert.equal(clampToNAILimit(1536, 2048, 3145729).clamped, false)
})

test('nai5 -M 对齐继承的尺寸，推荐值可重新提交，手动超限在下载前提示', async () => {
  const config = defaults()
  const app = new App()
  const data = await sharp({ create: { width: 1450, height: 2300, channels: 3, background: 'blue' } }).png().toBuffer()
  let downloads = 0
  const previews = []
  const runtime = {
    membershipSystem: billing(config),
    ctx: { logger: console, http: { file: async () => { downloads++; return { data, mime: 'image/png' } } } },
    config, useBackend: () => () => true, useFilter: () => () => true, some: () => () => false,
    thirdParty: () => false, step: Number, resolution: (source, s) => resolution(source, s, config),
    queueSystem: { canAddTask: () => ({ canAdd: true }), incrementUserTask() {}, getQueueStatus: () => ({}),
      saveLastTask() {}, addTask: task => task.options.resolution },
  }
  app.plugin(ctx => registerNovelai(ctx, config, runtime))
  const elements = [h.image('file:///test.png')]
  const run = async command => {
    const argv = Argv.parse(command)
    argv.session = { ...session, elements, isDirect: true, stripped: { prefix: '', appel: false },
      send: async msg => previews.push(String(msg).split('<img')[0]), prompt: async fn => fn({ elements }) }
    const cmd = app.$commander.resolveCommand(argv)
    assert.ok(!argv.error)
    return cmd._actions[0](argv, ...argv.args)
  }
  const first = await run('nai5 -M sky')
  assert.deepEqual(first.split('\n'), [
    '当前尺寸 1472x2304，总像素数必须小于 3145728。',
    '分辨率优先 -r 1344x2240。',
    '常规尺寸 -r 768x1280。',
  ])
  assert.doesNotMatch(first, /0 点/)
  const old = await run('nai5 -M -r 1408x2240 sky')
  assert.match(old, /常规尺寸 -r 768x1280/)
  assert.equal(downloads, 1)
  for (const [, flag, w, h] of first.matchAll(/(-r (\d+)x(\d+))/g)) {
    assert.deepEqual(await run('nai5 -M ' + flag + '\nsky'), { width: +w, height: +h })
  }
  config.pointsEnabled = config.membershipEnabled = true
  const priced = await run('nai5 -M -r 1472x2304 sky')
  assert.deepEqual(priced.split('\n').slice(1), [
    '分辨率优先 -r 1344x2240，预计 87 点。',
    '常规尺寸 -r 768x1280，预计 0 点。',
  ])
  assert.match(await run('nai5 -M sky -u blurry -r 1472x2304'), /常规尺寸 -r 768x1280，预计 0 点/)
  runtime.membershipSystem.getNai5DailyLimit = () => 0
  config.imageSteps = 36
  assert.match(await run('nai5 -M sky'), /-r 768x1280 -t 28，预计 0 点/)
  await run('nai5 -M -r 768x1280 -t 28 sky')
  assert.match(previews.at(-1), /当前尺寸 768x1280，预计 0 点。$/)
  assert.doesNotMatch(previews.at(-1), /常规尺寸/)
  await run('nai5m -M -r 768x1280 -t 36 sky')
  assert.match(previews.at(-1), /当前尺寸 768x1280，预计 0 点。$/)
  assert.doesNotMatch(previews.at(-1), /常规尺寸/)
  config.imageSteps = 28
  config.maxResolution = 1920
  const side = await run('nai5 -r 1344x2240 sky')
  assert.match(side, /不能超过 1920/)
  assert.doesNotMatch(side, /常规尺寸/)
  assert.match(await run('nai5 -M sky'), /\n分辨率优先 -r 1216x1920，预计 [1-9]\d* 点。\n常规尺寸 -r 768x1280，预计 0 点/)
})

test('调暗图末尾显示常规方案，维持本次尺寸和计费参数，等待涂白图片', async () => {
  const config = { ...defaults(), membershipEnabled: true, pointsEnabled: true }
  const data = await sharp({ create: { width: 1280, height: 2048, channels: 3, background: 'blue' } }).png().toBuffer()
  const runtime = {
    config, membershipSystem: billing(config),
    ctx: { logger: console, http: { file: async () => ({ data, mime: 'image/png' }) } },
  }
  const sent = []
  const s = { ...session, send: async msg => sent.push(msg), prompt: async () => undefined }
  const opts = { inpaint: true, model: 'nai-v4-5-full', _imageUrls: ['file:///source.png'] }
  const result = await runInpaintInteraction(runtime, s, opts, 'sky')
  assert.equal(result.error, text('commands.novelai.messages.inpaint-timeout'))
  assert.equal(sent.length, 1)
  assert.deepEqual(String(sent[0]).split('<img')[0].split('\n').slice(-2), [
    '当前尺寸 1280x2048，预计 50 点。',
    '常规尺寸 -r 768x1280，预计 0 点（下次重绘可用）。',
  ])
  const [img] = h.select([sent[0]], 'img')
  const preview = await sharp(Buffer.from(img.attrs.src.split(',')[1], 'base64')).metadata()
  assert.deepEqual([preview.width, preview.height], [1280, 2048])
  assert.equal(opts.resolution, undefined)
  assert.equal(opts.steps, undefined)

  await runInpaintInteraction(runtime, s, { ...opts, resolution: parseResolution('832x1216'), steps: 36 }, 'sky')
  assert.match(String(sent[1]), /当前尺寸 832x1216，预计 [1-9]\d* 点。\n常规尺寸 -r 832x1216 -t 28，预计 0 点/)
})

test('横图常规推荐也符合自定义像素限制且可直接复用', () => {
  const config = { ...defaults(), maxPixels: 2000000 }
  const runtime = { config, membershipSystem: billing(config) }
  const result = taskSizeError(runtime, session, { inpaint: true }, { width: 2304, height: 1472 })
  const sizes = [...result.matchAll(/-r (\d+x\d+)/g)].map(m => resolution(m[1], session, config))
  assert.equal(sizes.length, 2)
  assert.ok(sizes[0].width * sizes[0].height > 1048576)
  assert.deepEqual(sizes[1], { width: 1280, height: 768, custom: true })
})

test('常规档包含 1024²，步数建议可复制，NAI5 超额或精准参考不承诺 0 点', () => {
  const config = { ...defaults(), membershipEnabled: true, pointsEnabled: true }
  const membershipSystem = billing(config)
  const runtime = { config, membershipSystem }
  const size = { width: 2048, height: 2048 }
  const suggest = (opts = {}, count = 1) => taskSizeError(runtime, session, { inpaint: true, ...opts }, size, count)
  assert.match(suggest(), /常规尺寸 -r 1024x1024，预计 0 点/)
  assert.match(suggest({ steps: 36 }), /-r 1024x1024 -t 28，预计 0 点/)
  assert.doesNotMatch(suggest({ steps: 36, model: 'nai-v5-full-medium' }), /-t /)
  assert.match(suggest({ preciseRef: true, model: 'nai-v4-5-full' }), /精准参考另计点数/)
  membershipSystem.getNai5OverageCount = (_, count) => Math.max(0, count - 1)
  assert.match(suggest({ batch: 2 }), /免费额度不足，预计 [1-9]\d* 点/)
  assert.match(suggest({}, 2), /免费额度不足，预计 [1-9]\d* 点/)
  const repeat = taskSizeError(runtime, session, { inpaint: true }, { width: 1472, height: 2304 }, 2)
  assert.match(repeat, /分辨率优先 -r 1344x2240，预计 174 点。/)
  const refs = suggest({ preciseRef: true, model: 'nai-v4-5-full', _preciseRefImages: [{}, {}] })
  assert.match(refs, /常规尺寸 -r 1024x1024，预计 10 点。/)
  config.maxResolution = 999
  const small = suggest({ steps: 32 })
  assert.equal(small.match(/-r /g).length, 1)
  assert.match(small, /\n常规尺寸 -r 960x960 -t 28，预计 0 点。$/)
  config.maxPixels = 4096
  assert.doesNotMatch(suggest(), /-r /)
})
