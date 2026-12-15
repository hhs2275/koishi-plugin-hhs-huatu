const { test } = require('node:test')
const assert = require('node:assert/strict')
const { App, Argv, h } = require('koishi')
const sharp = require('sharp')
const { Config, resolution, resolutionError, parseResolution } = require('../src/config.ts')
const { clampToNAILimit } = require('../src/utils.ts')
const { registerNovelai } = require('../src/commands/novelai.ts')

const defaults = () => Config({ type: 'token', token: 'test', model: 'nai-v5-full',
  membershipEnabled: false, pointsEnabled: false, showQueueInfo: false })
const session = { resolve: value => typeof value === 'function' ? value(session) : value }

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
  const runtime = {
    ctx: { logger: console, http: { file: async () => { downloads++; return { data, mime: 'image/png' } } } },
    config, useBackend: () => () => true, useFilter: () => () => true, some: () => () => false,
    thirdParty: () => false, step: Number, resolution: (source, s) => resolution(source, s, config),
    queueSystem: { canAddTask: () => ({ canAdd: true }), incrementUserTask() {}, getQueueStatus: () => ({}),
      saveLastTask() {}, addTask: task => task.options.resolution },
  }
  app.plugin(ctx => registerNovelai(ctx, config, runtime))
  const elements = [h.image('file:///test.png')]
  const run = async text => {
    const argv = Argv.parse(text)
    argv.session = { ...session, elements, isDirect: true, stripped: { prefix: '', appel: false },
      text: (key, params) => ({ key, params }), send: async () => [], prompt: async fn => fn({ elements }) }
    const cmd = app.$commander.resolveCommand(argv)
    assert.ok(!argv.error)
    return cmd._actions[0](argv, ...argv.args)
  }
  const first = await run('nai5 -M sky')
  assert.equal(first.key, 'commands.novelai.messages.size-exceeded')
  assert.deepEqual(first.params, { width: 1472, height: 2304, limit: 3145728, recommended: '1344x2240' })
  const old = await run('nai5 -M -r 1408x2240 sky')
  assert.equal(old.params.recommended, first.params.recommended)
  assert.equal(downloads, 1)
  assert.deepEqual(await run('nai5 -M -r ' + first.params.recommended + '\nsky'), { width: 1344, height: 2240 })
  config.maxResolution = 1920
  const side = await run('nai5 -r 1344x2240 sky')
  assert.equal(side.key, 'commands.novelai.messages.side-exceeded')
  assert.equal(side.params.limit, 1920)
  assert.equal((await run('nai5 -M sky')).params.recommended, '1216x1920')
})
