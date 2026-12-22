const { test } = require('node:test')
const assert = require('node:assert/strict')
const sharp = require('sharp')
const { App, Argv, h } = require('koishi')
const { registerNovelai } = require('../src/commands/novelai.ts')
const { registerRedraw } = require('../src/commands/redraw.ts')
const { generateImage } = require('../src/services/generateImage.ts')
const { runPreciseRefInteraction } = require('../src/interactions/preciseRef.ts')
const { settings } = require('../src/services/preciseReferenceV5.ts')
const { MembershipSystem } = require('../src/membershipSystem.ts')
const { QueueSystem } = require('../src/queueSystem.ts')
const { Config } = require('../src/config.ts')

const messageKey = key => `commands.novelai.messages.${key}`
const colors = ['red', 'blue', 'lime', 'teal', 'yellow', 'white']
const file = (color, width = 192, height = 192) =>
  sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer()
const captions = p => p.director_reference_descriptions.map(x => x.caption.base_caption)

async function fixture(model, params, count, overrides = {}) {
  const files = await Promise.all(Array.from({ length: count }, (_, i) => file(colors[i % colors.length])))
  const zip = new (require('adm-zip'))()
  zip.addFile('test.png', files[0] || await file('red'))
  const requests = [], refunds = [], deductions = [], log = [], sent = [], downloads = []
  const http = async (_, args) => {
    requests.push(args.data)
    return { data: zip.toBuffer(), headers: new Headers({ 'content-type': 'application/x-zip-compressed' }) }
  }
  http.file = async url => {
    downloads.push(url)
    const match = url.match(/mock-(\d+)\.png$/)
    const data = match ? files[Number(match[1])] : undefined
    if (!data) throw new Error('Reference image unavailable')
    return { data, mime: 'image/png' }
  }
  http.get = async () => ({ tier: 3, active: true, usage: { percent: 90 } })
  const config = Config({ type: 'token', token: 'test', endpoint: 'https://unused.invalid', model,
    membershipEnabled: false, pointsEnabled: true, opusQuotaAllowAnlas: false, imageReviewEnabled: false,
    debugLog: true, maxRetryCount: 0, showQueueInfo: false,
    ...overrides })
  const membershipSystem = {
    config,
    calculatePointsCost: MembershipSystem.prototype.calculatePointsCost,
    isNai5Model: MembershipSystem.prototype.isNai5Model,
    isNai5MediumModel: MembershipSystem.prototype.isNai5MediumModel,
    getNai5UsageWeight: MembershipSystem.prototype.getNai5UsageWeight,
    canUseDrawing: () => true, canUseNai5: () => true, getNai5DailyLimit: () => 0, getNai5OverageCount: () => 0,
    updateLastDrawTime() {}, incrementUsage() {}, releaseNai5Usage() {},
    deductPoints: async (_, amount) => (deductions.push(amount), 100),
    refundPoints: async (_, amount) => refunds.push(amount),
  }
  const runtime = { config, ctx: { http, logger: { info: msg => log.push(msg), warn() {}, error() {}, debug() {} } },
    useFilter: () => () => true, getToken: async () => 'test', thirdParty: () => !['token', 'login'].includes(config.type),
    useBackend: (...types) => () => types.includes(config.type), noImage: () => false, some: () => () => false,
    resolution: value => value, step: Number, tasks: {}, globalTasks: new Set(), userData: {}, membershipSystem }
  const options = { model, preciseRef: true, preciseRefParams: params, sampler: 'k_euler_ancestral', batch: 1, iterations: 1 }
  const images = Array.from({ length: count }, (_, i) => h.image('file:///mock-' + i + '.png'))
  const replies = [images, [h.text('开始')]]
  const s = {
    userId: 'test-user', user: { authority: 5 }, resolve: value => typeof value === 'function' ? value(s) : value,
    text: key => key, channelId: 'test-channel', stripped: { prefix: '', appel: false }, isDirect: true, elements: [],
    send: async value => (sent.push(value), ['test-message']),
    prompt: async callback => replies.length ? callback({ elements: replies.shift() }) : undefined,
  }
  runtime.queueSystem = new QueueSystem(runtime.ctx, config, (session, opts, input) => generateImage(runtime, session, opts, input), membershipSystem)
  return { runtime, s, options, requests, refunds, deductions, http, log, sent, replies, downloads }
}

function commandRunner(f) {
  const app = new App()
  app.plugin((ctx, config) => {
    registerNovelai(ctx, config, f.runtime)
    registerRedraw(ctx, config, f.runtime)
  }, f.runtime.config)
  return (text, attach = false) => {
    if (attach) {
      f.s.stripped.content = text
      app.emit('before-attach', f.s)
    }
    const argv = attach ? f.s.argv : Argv.parse(text)
    argv.session = f.s
    const command = app.$commander.resolveCommand(argv)
    assert.ok(command, `No command for ${text}`)
    assert.ok(!argv.error, argv.error)
    return command._actions[0](argv, ...argv.args)
  }
}

const upscaleKey = key => 'commands.novelai.upscale.messages.' + key

test('独立超分按原图像素计费，覆盖四档上限和超限', () => {
  const { upscaleCost } = require('../src/services/upscale.ts')
  for (const [index, limit] of [1048576, 1747627, 2446678, 3145728].entries()) {
    assert.equal(upscaleCost(limit), index + 1)
    assert.equal(upscaleCost(limit + 1), index === 3 ? 0 : index + 2)
  }
  assert.equal(upscaleCost(0), 0)
  assert.equal(upscaleCost(832 * 1216), 1)
})

test('放大预估支持紧贴图片和引用，未扣点、未取令牌、未发起超分', async () => {
  const f = await fixture('nai-v5-full', '', 1, { membershipEnabled: true })
  const run = commandRunner(f)
  const original = await file('blue', 1536, 2048)
  f.http.file = async () => ({ data: original, mime: 'image/png' })
  f.s.text = (key, params) => key + JSON.stringify(params)
  f.runtime.getToken = async () => assert.fail('unexpected login')
  const image = h.image('file:///mock-0.png')
  const price = await run('放大 --estimate' + image, true)
  assert.match(price, /"outWidth":3072,"outHeight":4096,"cost":4/)
  assert.match(price, /"points":4/)
  f.s.quote = { content: '图片说明 ' + image }
  assert.equal(await run('超分 --estimate', true), price)
  assert.deepEqual(f.deductions, [])
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.sent, [])
})

test('独立超分向专用接口提交原始宽高 PNG，取分配的令牌，结算一次且不占 V5 额度', async () => {
  const f = await fixture('nai-v5-full', '', 1, { membershipEnabled: true, token: ['', 'test'] })
  const zip = new (require('adm-zip'))()
  zip.addFile('meta.txt', Buffer.from('unused'))
  zip.addFile('image_0.png', await file('green', 384, 384))
  const used = [], slots = []
  f.runtime.getToken = async session => (slots.push(session.runtime._forcedTokenIndex), 'test')
  f.runtime.membershipSystem.incrementUsage = (...args) => used.push(args)
  f.runtime.ctx.http = Object.assign(async (url, args) => {
    f.requests.push({ url, args })
    return { data: zip.toBuffer() }
  }, { file: f.http.file })
  const run = commandRunner(f)
  f.s.messageId = 'same-id'
  assert.equal(await run('放大 -s 2'), undefined)
  assert.equal(f.sent[0], messageKey('source-wait-image'))
  assert.equal(await run('放大 -s 2'), undefined)
  assert.deepEqual(slots, [1])
  assert.equal(f.requests.length, 1)
  const [{ url, args }] = f.requests
  assert.match(url, /\/ai\/upscale$/)
  assert.equal(args.headers.authorization, 'Bearer test')
  assert.equal(args.headers['content-type'], undefined)
  assert.deepEqual(JSON.parse(await args.data.get('request').text()), {
    image: 'image', model: 'nai-diffusion-5-curated', declared_blur_sigma: 0,
  })
  assert.equal((await sharp(Buffer.from(await args.data.get('image').arrayBuffer())).metadata()).width, 192)
  assert.equal(f.sent.at(-1).type, 'img')
  assert.deepEqual(f.deductions, [1])
  assert.deepEqual(f.refunds, [])
  assert.deepEqual(used, [[f.s.userId, 1]])
  assert.equal(f.runtime.queueSystem.userTasks[f.s.userId], 0)
  assert.equal(f.runtime.queueSystem.processingTasks, 0)
  assert.equal(f.s.runtime, undefined)
})

test('超分在扣费前拒绝非官网倍率、额外参数、多图、超限及余额不足', async () => {
  const f = await fixture('nai-v5-full', '', 1, { membershipEnabled: true })
  const run = commandRunner(f)
  f.replies.length = 0
  assert.equal(await run('放大'), messageKey('source-timeout'))
  f.s.elements = [h.image('file:///mock-0.png')]
  for (const text of ['放大 -s 4', '放大 -r 512x512', '放大 -C', '放大 --estimat', '放大 sky']) {
    assert.equal(await run(text), upscaleKey('fixed'), text)
  }
  f.s.elements.push(f.s.elements[0])
  assert.equal(await run('放大'), messageKey('too-many-images'))
  f.s.elements.pop()
  f.runtime.config.maxPixels = 192 ** 2
  assert.equal(await run('放大'), upscaleKey('too-large'))
  f.runtime.config.maxPixels = 3145728
  f.runtime.membershipSystem.deductPoints = async () => -1
  f.runtime.membershipSystem.getPoints = () => 0
  assert.equal(await run('放大'), messageKey('points-insufficient'))
  assert.equal(f.runtime.queueSystem.userTasks[f.s.userId], 0)
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.deductions, [])
  assert.deepEqual(f.refunds, [])
})

test('独立超分排队超时、402 和无效响应均只退一次，释放并发槽', async () => {
  for (const failure of ['timeout', '402', 'bad']) {
    const f = await fixture('nai-v5-full', '', 1, { membershipEnabled: true })
    const queue = f.runtime.queueSystem
    f.s.elements = [h.image('file:///mock-0.png')]
    if (failure === 'timeout') queue.acquireCustomSlot = async () => null
    if (failure === '402') f.runtime.ctx.http = Object.assign(async () => {
      f.requests.push('402')
      throw Object.assign(new Error('402'), { response: { status: 402 } })
    }, { file: f.http.file })
    const message = await commandRunner(f)('novelai.upscale')
    const reason = failure === 'timeout' ? messageKey('queue-busy') : upscaleKey(failure === '402' ? 'anlas' : 'failed')
    assert.equal(message, reason + messageKey('points-refunded'))
    assert.deepEqual(f.deductions, [1])
    assert.deepEqual(f.refunds, [1])
    assert.equal(queue.userTasks[f.s.userId], 0)
    assert.equal(queue.processingTasks, 0)
    assert.equal(f.requests.length, failure === 'timeout' ? 0 : 1)
  }
})

test('超分遵守权限与会员限制，关闭点数时只预估官方费用', async () => {
  const f = await fixture('nai-v5-full', '', 1, { membershipEnabled: true, pointsEnabled: false, authLv: 6 })
  const run = commandRunner(f)
  f.s.elements = [h.image('file:///mock-0.png')]
  assert.equal(await run('放大'), 'internal.low-authority')
  f.s.user.authority = 6
  f.runtime.membershipSystem.canUseDrawing = () => 'cooldown'
  assert.equal(await run('放大'), 'cooldown')
  assert.equal(await run('放大 --estimate'), upscaleKey('price'))
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.deductions, [])
})

test('SD WebUI 放大保留自选倍率、默认算法和裁剪开关', async () => {
  const f = await fixture('nai-v5-full', '', 1, { type: 'sd-webui', upscaler: 'Lanczos' })
  const run = commandRunner(f)
  f.s.elements = [h.image('file:///mock-0.png')]
  f.runtime.ctx.http = Object.assign(async (url, args) => {
    f.requests.push([url, args.data])
    return { data: { image: args.data.image } }
  }, { file: f.http.file })
  assert.equal(await run('放大 --estimate'), upscaleKey('nai-only'))
  assert.equal((await run('放大 -s 4 -C')).type, 'img')
  assert.equal(f.requests.length, 1)
  const [[url, payload]] = f.requests
  assert.match(url, /\/sdapi\/v1\/extra-single-image$/)
  assert.equal(payload.upscaler_1, 'Lanczos')
  assert.equal(payload.upscaling_resize, 4)
  assert.equal(payload.upscaling_crop, false)
  assert.deepEqual(f.deductions, [])
})

test('V5 组合与截图开关一致，字母可换序，so/os 不支持', () => {
  for (const pattern of ['sco', 'soc', 'cso', 'cos', 'osc', 'ocs', 'OCS']) {
    assert.deepEqual(settings(`${pattern},2,9`, 1), [{ mode: 'character&style', strength: 2 }])
  }
  for (const [patterns, expected] of [[['sc', 'cs'], 'character&style_anyoutfit'], [['co', 'oc'], 'character_mainoutfit'],
    [['s'], 'style'], [['c'], 'character'], [['o'], 'costume']]) {
    for (const pattern of patterns) assert.deepEqual(settings(pattern, 1), [{ mode: expected, strength: 1 }])
  }
  for (const input of ['so', 'os', 'ss', 'cs-any', 'unknown', 's,-1', 's,5.1', 's,2xx', 's,NaN', 's,Infinity']) {
    assert.equal(settings(input, 1), undefined, input)
  }
})

test('V5 支持中英文标点、末尾分号、按位置补默认，忽略保真度', () => {
  assert.deepEqual(settings('“c，0，99； ; o,5,ignored；”', 4), [
    { mode: 'character', strength: 0 }, { mode: 'character&style', strength: 1 },
    { mode: 'costume', strength: 5 }, { mode: 'character&style', strength: 1 },
  ])
  assert.deepEqual(settings(undefined, 1), [{ mode: 'character&style', strength: 1 }])
  assert.equal(settings('c,1;o,2;', 1), undefined)
})

for (const model of ['nai-v5-full', 'nai-v5-curated']) {
  test(`${model} 为每张参考图发送一条，保留照片和参数顺序`, async () => {
    const f = await fixture(model, 'c,0,9；s，5;o,2;ocs;oc,3;cs,1.5；', 6)
    assert.equal(await runPreciseRefInteraction(f.runtime, f.s, f.options), undefined)
    await generateImage(f.runtime, f.s, f.options, 'test image')
    assert.equal(f.requests.length, 1)
    const { model: id, action, parameters: p } = f.requests[0]
    assert.equal(id, model.replace('v5', 'diffusion-5'))
    assert.equal(action, 'generate')
    assert.equal(p.params_version, 4)
    assert.deepEqual(p.director_reference_strength_values, [0, 5, 2, 1, 3, 1.5])
    assert.deepEqual(p.director_reference_secondary_strength_values, Array(6).fill(0))
    assert.deepEqual(p.director_reference_information_extracted, Array(6).fill(1))
    assert.deepEqual(captions(p), ['character', 'style', 'costume', 'character&style', 'character_mainoutfit', 'character&style_anyoutfit'])
    const expectedColors = [[255, 0, 0], [0, 0, 255], [0, 255, 0], [0, 128, 128], [255, 255, 0], [255, 255, 255]]
    assert.equal(p.director_reference_images.length, colors.length)
    for (const [i, encoded] of p.director_reference_images.entries()) {
      const png = sharp(Buffer.from(encoded, 'base64'))
      const { width, height } = await png.metadata()
      assert.deepEqual([width, height], [1024, 1024])
      const rgb = await png.extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer()
      assert.deepEqual([...rgb], expectedColors[i])
      assert.ok(!f.log.some(line => line.includes(encoded)))
    }
  })
}

test('V4.5 保留旧尺寸、强度和保真度换算', async () => {
  const f = await fixture('nai-v4-5-full', 's,0.8,0.25', 1)
  assert.equal(await runPreciseRefInteraction(f.runtime, f.s, f.options), undefined)
  await generateImage(f.runtime, f.s, f.options, 'test image')
  const p = f.requests[0].parameters
  assert.equal(p.params_version, 3)
  assert.deepEqual(captions(p), ['style'])
  assert.deepEqual(p.director_reference_strength_values, [0.8])
  assert.deepEqual(p.director_reference_secondary_strength_values, [0.75])
  assert.equal((await sharp(Buffer.from(p.director_reference_images[0], 'base64')).metadata()).width, 1472)
})

test('精准参考张数配置默认 6 张，只接受正整数', () => {
  const config = { type: 'token', token: 'test' }
  assert.equal(Config(config).maxPreciseRefImages, 6)
  for (const limit of [0, -1, 1.5, Infinity]) {
    assert.throws(() => Config({ ...config, maxPreciseRefImages: limit }), /maxPreciseRefImages/)
  }
})

test('V5 可提交超过 6 张参考图，重画遵守新的配置上限', async () => {
  const f = await fixture('nai-v5-full', undefined, 9, { maxPreciseRefImages: 8 })
  f.s.text = (key, params) => params?.max ? `${key}:${params.max}` : key
  const run = commandRunner(f)
  const params = 'c,1;s,2;o,3;sc,4;co,5;c,2;o,3;sc,4'
  await run(`nai5 test image -P -p "${params}"`)
  assert.equal(f.sent[0], `${messageKey('preciseref-wait-image')}:8`)
  assert.equal(f.downloads.length, 8)
  assert.equal(f.requests.length, 1)
  const payload = f.requests[0].parameters
  assert.equal(payload.director_reference_images.length, 8)
  assert.deepEqual(payload.director_reference_strength_values, [1, 2, 3, 4, 5, 2, 3, 4])

  f.runtime.config.maxPreciseRefImages = 7
  assert.equal(await run('重画'), `${messageKey('preciseref-limit')}:7`)
  assert.equal(f.requests.length, 1)
})

test('收图遵守较低的配置上限，超出上限的 V5 参数组会提前提示', async () => {
  const f = await fixture('nai-v4-5-full', undefined, 3, { maxPreciseRefImages: 2 })
  assert.equal(await runPreciseRefInteraction(f.runtime, f.s, f.options), undefined)
  assert.equal(f.options._preciseRefImages.length, 2)
  assert.equal(f.downloads.length, 2)

  const denied = await fixture('nai-v5-full', 'c,1;s,2;o,3', 0, { maxPreciseRefImages: 2 })
  denied.s.prompt = () => assert.fail('不应进入收图流程')
  assert.equal(await runPreciseRefInteraction(denied.runtime, denied.s, denied.options), messageKey('preciseref-limit'))
  assert.deepEqual(denied.sent, [])
})

test('从 Koishi 指令入口拦截第三方后端、Medium、V5 局部重绘和非法模式', async () => {
  for (const [type, message, key] of [
    ['sd-webui', 'nai5 test image -P -p "o,2"', 'preciseref-v5-backend'],
    ['token', 'nai5m test image -M -P', 'charref-model-unsupported'],
    ['token', 'nai5c test image -M -P', 'preciseref-v5-inpaint'],
    ['token', 'nai5 test image -P -p "os,2"', 'preciseref-v5-params'],
  ]) {
    const f = await fixture('nai-v5-full', undefined, 0, { type, membershipEnabled: true })
    f.s.prompt = () => assert.fail('不应进入收图流程')
    assert.equal(await commandRunner(f)(message), messageKey(key))
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.deductions, [])
  }
})

test('失败图片可补发；按成功张数匹配，取消和多余组都不入队', async () => {
  const f = await fixture('nai-v5-full', 'c,2;o,3', 2)
  f.replies.unshift([h.image('file:///missing.png')])
  assert.equal(await runPreciseRefInteraction(f.runtime, f.s, f.options), undefined)
  assert.deepEqual(f.options._preciseRefImages.map(ref => ref.url), ['file:///mock-0.png', 'file:///mock-1.png'])
  for (const [reply, params, expected] of [
    [[h.text('cancel')], '', '已取消精准参考任务。'],
    [null, '-p "c,1;o,2"', messageKey('preciseref-v5-extra-params')],
  ]) {
    const denied = await fixture('nai-v5-full', undefined, 1, { membershipEnabled: true })
    if (reply) denied.replies.splice(1, 1, reply)
    assert.equal(await commandRunner(denied)(`nai5 test image -P ${params}`), expected)
    assert.deepEqual(denied.requests, [])
    assert.deepEqual(denied.deductions, [])
  }
})

test('V5、V4.5 都沿用每张参考图、每张生成结果加 5 点', async () => {
  for (const command of ['nai5', 'nai5c', 'nai4-5']) {
    const f = await fixture('nai-v5-full', undefined, 2, { membershipEnabled: true, maxIterations: 2 })
    const run = commandRunner(f)
    await run(`${command} test image -P -i 2`)
    assert.equal(f.sent[0], messageKey('preciseref-wait-image'), command)
    assert.deepEqual(f.deductions, [20], command)
    assert.equal(f.requests.length, 2, command)
    assert.ok(f.requests.every(r => r.parameters.director_reference_images.length === 2))
    assert.deepEqual(f.refunds, [])
  }
})

test('现有 Opus 额度开关仍只拦截额度耗尽的 V5 任务', async () => {
  for (const [percent, allowAnlas, allowed] of [[90, false, true], [0, false, false], [0, true, true]]) {
    const f = await fixture('nai-v5-full', undefined, 1, { membershipEnabled: true, opusQuotaAllowAnlas: allowAnlas })
    f.http.get = async () => ({ tier: 3, active: true, usage: { percent } })
    const result = await commandRunner(f)('nai5 test image -P')
    assert.deepEqual(f.deductions, [5])
    assert.equal(f.requests.length, Number(allowed))
    assert.deepEqual(f.refunds, allowed ? [] : [5])
    if (!allowed) assert.equal(result, messageKey('opus-quota-exhausted'))
  }
})

test('V5 图生图请求与参考图分离', async () => {
  const f = await fixture('nai-v5-full', 'o,2', 1)
  const original = await file('gold', 416, 608)
  const read = f.http.file
  f.http.file = async url => url === 'file:///original.png' ? { data: original, mime: 'image/png' } : read(url)
  f.options._imageUrls = ['file:///original.png']
  assert.equal(await runPreciseRefInteraction(f.runtime, f.s, f.options), undefined)
  await generateImage(f.runtime, f.s, f.options, 'test image')
  assert.equal(f.requests[0].action, 'img2img')
  assert.deepEqual(captions(f.requests[0].parameters), ['costume'])
  assert.notEqual(f.requests[0].parameters.image, f.requests[0].parameters.director_reference_images[0])
})

test('nai5 -e 按底图放大并对齐，扣点、重画与请求一致，底图过期退款', async () => {
  const f = await fixture('nai-v5-full', undefined, 0, { membershipEnabled: true })
  const source = await file('gold', 832, 1216)
  let reads = 0
  f.http.file = async () => { reads++; return { data: source, mime: 'image/png' } }
  const reserved = [], released = []
  Object.assign(f.runtime.membershipSystem, {
    getNai5DailyLimit: () => 10,
    reserveNai5Usage: (_, n) => reserved.push(n),
    releaseNai5Usage: (_, n) => released.push(n),
  })
  f.s.elements = [h.image('file:///original.png')]
  const run = commandRunner(f)
  await run('nai5 -e -E 1 -z 1.5 -t 28 sky')
  assert.equal(f.requests.length, 1)
  const saved = f.runtime.queueSystem.getLastTask(f.s.userId).options
  assert.equal(reads, 1)
  assert.equal(saved._enhanceImage, undefined)
  assert.equal(saved._reservedNai5, undefined)
  assert.equal(saved._nai5FreeCount, undefined)
  assert.deepEqual(saved.resolution, { width: 1280, height: 1856 })
  const cost = f.runtime.membershipSystem.calculatePointsCost({
    width: 1280, height: 1856, steps: 28, strength: 0.2, isImg2Img: true, model: 'nai-v5-full',
  })
  assert.equal(cost, 14)
  f.s.elements = []
  const redraw = async () => {
    const done = new Promise(resolve => { f.s.bot = { sendMessage: (_, msg) => resolve(msg) } })
    await run('重画')
    return done
  }
  await redraw()
  assert.equal(reads, 2)
  assert.deepEqual(f.deductions, [cost, cost])
  assert.equal(f.requests.length, 2)
  for (const { action, parameters: p } of f.requests) {
    assert.equal(action, 'img2img')
    const { width, height } = await sharp(Buffer.from(p.image, 'base64')).metadata()
    assert.deepEqual([width, height], [1280, 1856])
    assert.equal(p.upscaled_enhance, undefined)
    assert.equal(p.extra_noise_seed, p.seed - 1)
    assert.match(p.v4_prompt.caption.base_caption, /-2::upscaled, blurry::/)
    assert.deepEqual([p.width, p.height, p.strength, p.noise], [1280, 1856, 0.2, 0])
  }
  f.http.file = async () => { throw new Error('expired') }
  assert.equal(await redraw(), messageKey('download-error'))
  assert.equal(f.requests.length, 2)
  assert.deepEqual(f.refunds, [cost])
  assert.deepEqual(reserved, [])
  assert.deepEqual(released, [])
  assert.equal(f.runtime.queueSystem.userTasks[f.s.userId], 0)
})

test('图片紧贴 -e 开关时仍按一张底图解析，兼容旧版 512x768 和仅反向提示词', async () => {
  const f = await fixture('nai-v5-full', undefined, 0)
  const source = await file('green', 512, 768)
  f.http.file = async () => ({ data: source, mime: 'image/png' })
  f.s.elements = [h.image('file:///old.png')]
  const run = commandRunner(f)
  await run('nai5 -z 1.5 -e<img src="file:///old.png"/> -u blurry', true)
  const p = f.requests[0].parameters
  assert.deepEqual([p.width, p.height], [768, 1152])
  assert.match(p.negative_prompt, /blurry/)
})

test('V4.5 --enhance 支持仅附图、-u 后参数和自定义目标尺寸，普通图生图不受影响', async () => {
  const f = await fixture('nai-v4-5-full', undefined, 0)
  const source = await file('blue', 1024, 1024)
  f.http.file = async () => ({ data: source, mime: 'image/png' })
  f.s.elements = [h.image('file:///square.png')]
  const run = commandRunner(f)
  f.runtime.config.enhanceSteps = 25
  await run('nai4-5 --enhance')
  await run('nai4-5 sky -u blurry -e -r 1000x1000 -N 0.35 -n 0.1 <img src="file:///square.png"/>')
  await run('nai4-5 sky')
  assert.deepEqual(f.requests.map(({ parameters: p }) => [p.width, p.height, p.strength, p.noise]), [
    [1536, 1536, 0.5, 0], [1024, 1024, 0.35, 0.1], [832, 1216, 0.7, 0.2],
  ])
  assert.equal(f.requests[0].parameters.steps, 25)
  assert.equal(f.requests[2].parameters.steps, 28)
  assert.match(f.requests[1].parameters.negative_prompt, /blurry/)
  assert.doesNotMatch(f.requests[1].parameters.negative_prompt, /-e\b|square.png|<img/)
})

test('增强缺图、多图、组合冲突、无效图片和超限均在预扣与入队前返回', async () => {
  const f = await fixture('nai-v5-full', undefined, 0, { membershipEnabled: true })
  const run = commandRunner(f)
  assert.equal(await run('nai5 -e'), messageKey('source-no-image'))
  assert.equal(await run('nai5 -e -M sky'), messageKey('enhance-inpaint'))
  f.s.elements = [h.image('file:///a.png'), h.image('file:///b.png')]
  assert.equal(await run('nai5 -e sky'), messageKey('too-many-images'))
  f.s.elements.pop()
  assert.equal(await run('nai5 -e sky -u blurry -M'), messageKey('enhance-inpaint'))
  assert.equal(await run('nai5 -e -N 1.2 sky'), messageKey('enhance-range'))
  assert.equal(await run('nai5 sky -u blurry --enhance -n 1.2'), messageKey('enhance-range'))
  assert.equal(f.downloads.length, 0)
  assert.equal(await run('nai5 -e sky'), messageKey('download-error'))
  f.http.file = async () => ({ data: Buffer.from('invalid'), mime: 'image/png' })
  assert.equal(await run('nai5 -e sky'), messageKey('download-error'))
  const source = await file('blue', 1536, 2048)
  f.http.file = async () => ({ data: source, mime: 'image/png' })
  assert.equal(await run('nai5 -e sky'), messageKey('size-exceeded'))
  assert.equal(f.runtime.queueSystem.getLastTask(f.s.userId), undefined)
  assert.deepEqual(f.deductions, [])
  assert.deepEqual(f.requests, [])
})

test('官网普通倍率、Max 计价尺寸及提示词规则', () => {
  const { scales, maxSize, enhancePrompt } = require('../src/services/enhance.ts')
  const { generationCost } = require('../src/services/points.ts')
  const v5 = 'nai-diffusion-5-full', v45 = 'nai-diffusion-4-5-full'
  assert.deepEqual(scales({ width: 1216, height: 832 }, v5), ['max', '1.5', '1'])
  assert.deepEqual(scales({ width: 512, height: 768 }, v45), ['2', '1.5', '1'])
  assert.deepEqual(scales({ width: 1536, height: 1728 }, v5), ['1'])
  assert.deepEqual(maxSize({ width: 1216, height: 832 }), { width: 2144, height: 1440 })
  assert.deepEqual(maxSize({ width: 1024, height: 1024 }), { width: 1760, height: 1760 })
  assert.deepEqual(maxSize({ width: 512, height: 768 }), { width: 1024, height: 1536 })
  const text = enhancePrompt('sky, Text: Happy', v45, '2')
  assert.ok(text.indexOf('upscaled, blurry') >= 0 && text.indexOf('upscaled, blurry') < text.indexOf('Text:'))
  assert.equal(enhancePrompt(text, v45, '2'), text)
  assert.equal(enhancePrompt('sky', v5, 'max'), 'sky')
  const table = (v5, medium) => [0.2, 0.4, 0.5, 0.6, 0.7].map(s => generationCost(1280 * 1856, 28, v5, medium, s))
  assert.deepEqual(table(false, false), [10, 19, 23, 28, 33])
  assert.deepEqual(table(true, false), [14, 28, 35, 42, 49])
  assert.deepEqual(table(true, true), [7, 14, 17, 20, 24])
})

test('V5 Max 使用原图发请求、按 32 对齐计价，预览不扣费，重画复核底图与上限', async () => {
  const f = await fixture('nai-v5-full', undefined, 0, { membershipEnabled: true })
  const img = await file('red', 832, 1216)
  f.http.file = async () => ({ data: img, mime: 'image/png' })
  f.s.elements = [h.image('file:///original.png')]
  const spent = []
  f.runtime.membershipSystem.incrementUsage = (_, count, model, free) => spent.push([count, free])
  f.s.text = (key, params) => key + (params ? JSON.stringify(params) : '')
  const run = commandRunner(f)
  assert.equal(await run('nai5 -e -z max -N 0.99 -t 50'), messageKey('enhance-cost-limit'))
  const preview = await run('nai5 --estimate --enhance-scale max --magnitude 3 sky')
  assert.match(preview, /"width":1440,"height":2144/)
  assert.match(preview, /"anlas":38/)
  assert.match(preview, /"points":38/)
  assert.equal(f.runtime.queueSystem.getLastTask(f.s.userId), undefined)
  assert.deepEqual(f.deductions, [])
  assert.deepEqual(f.requests, [])
  await run('nai5 -e sky')
  const { parameters: p, input } = f.requests[0]
  assert.deepEqual([p.width, p.height, p.n_samples, p.upscaled_enhance, p.strength], [832, 1216, 1, true, 0.5])
  assert.equal(p.steps, 23)
  assert.doesNotMatch(input, /upscaled, blurry/)
  assert.deepEqual(f.deductions, [38])
  assert.deepEqual(spent, [[1, 0]])
  f.s.elements = []
  f.runtime.config.maxResolution = 1920
  assert.match(await run('重画'), /side-exceeded/)
  f.runtime.config.maxResolution = 0
  const redraw = async () => {
    const done = new Promise(resolve => { f.s.bot = { sendMessage: (_, msg) => resolve(msg) } })
    await run('重画')
    return done
  }
  await redraw()
  assert.equal(f.requests[1].parameters.upscaled_enhance, true)
  f.http.file = async () => ({ data: await file('blue', 512, 768), mime: 'image/png' })
  assert.equal(await redraw(), messageKey('enhance-changed'))
  assert.deepEqual(f.refunds, [38])
  assert.equal(f.requests.length, 2)
})

test('增强与放大先等图再预估，等待与预估均不占用额度、点数或令牌', async () => {
  for (const cmd of ['放大 --estimate', 'nai5 -e --estimate', 'nai5 sky -u blurry --estimate']) {
    const f = await fixture('nai-v5-full', '', 1, { membershipEnabled: true })
    const queue = f.runtime.queueSystem
    const idle = () => {
      assert.deepEqual(f.deductions, [])
      assert.deepEqual(f.requests, [])
      assert.equal(queue.getLastTask(f.s.userId), undefined)
      assert.equal(queue.processingTasks, 0)
      assert.equal(queue.userTasks[f.s.userId] || 0, 0)
    }
    f.runtime.getToken = async () => assert.fail('unexpected login')
    f.runtime.membershipSystem.reserveNai5Usage = () => assert.fail('unexpected reservation')
    f.s.prompt = async (callback, options) => {
      assert.equal(options.timeout, 60000)
      assert.deepEqual(f.sent, [messageKey('source-wait-estimate')])
      idle()
      return callback({ elements: [h.image('file:///mock-0.png')] })
    }
    const result = await commandRunner(f)(cmd)
    assert.match(result, /upscale.messages.price|enhance-preview/)
    assert.deepEqual(f.downloads, ['file:///mock-0.png'])
    idle()
  }
})

test('增强与放大超时、发文字或发多图时结束任务，不扣点不占队列', async () => {
  for (const cmd of ['nai5 -e', '超分', 'nai5 --estimate', '放大 --estimate']) {
    const f = await fixture('nai-v5-full', '', 2, { membershipEnabled: true })
    const run = commandRunner(f)
    assert.equal(await run(cmd), messageKey('too-many-images'))
    assert.equal(await run(cmd), messageKey('source-no-image'))
    assert.equal(await run(cmd), messageKey('source-timeout'))
    assert.equal(f.sent.length, 3)
    assert.deepEqual(f.downloads, [])
    assert.deepEqual(f.deductions, [])
    assert.deepEqual(f.requests, [])
    assert.equal(f.runtime.queueSystem.processingTasks, 0)
    assert.equal(f.runtime.queueSystem.getLastTask(f.s.userId), undefined)
  }
})

test('增强优先用当前附图，其次取引用图，不把引用说明或参数拼入提示词', async () => {
  const f = await fixture('nai-v5-full', '', 2)
  const run = commandRunner(f)
  f.s.quote = { content: 'caption -N 0.9 ' + h.image('file:///mock-1.png') }
  f.s.prompt = async () => assert.fail('unexpected prompt')
  f.s.elements = [h.image('file:///mock-0.png')]
  await run('nai5 -e sky ' + f.s.elements[0], true)
  f.s.elements = []
  await run('nai5 sky -u blurry -e', true)
  assert.deepEqual(f.downloads, ['file:///mock-0.png', 'file:///mock-1.png'])
  assert.equal(f.requests.length, 2)
  for (const req of f.requests) {
    assert.equal(req.parameters.strength, 0.5)
    assert.doesNotMatch(req.input + req.parameters.negative_prompt, /caption|mock-/)
  }
  assert.equal(f.runtime.queueSystem.getLastTask(f.s.userId).options.undesired, 'blurry')
})

test('后发增强底图与 -P 精准参考分开收取，重画历史仍保存底图', async () => {
  const f = await fixture('nai-v5-curated', '', 2)
  const [images] = f.replies
  f.replies.splice(0, 1, [images[0]], [images[1]])
  await commandRunner(f)('nai5c -e -z 1 -P sky')
  assert.deepEqual(f.sent.slice(0, 2), [messageKey('source-wait-image'), messageKey('preciseref-wait-image')])
  assert.deepEqual(f.downloads, ['file:///mock-0.png', 'file:///mock-1.png'])
  const saved = f.runtime.queueSystem.getLastTask(f.s.userId)
  assert.deepEqual(saved.options._imageUrls, ['file:///mock-0.png'])
  assert.equal(f.requests.length, 1)
  assert.notEqual(f.requests[0].parameters.image, f.requests[0].parameters.director_reference_images[0])
})

test('增强五档、长选项、-u 后参数、2 倍和限制检查', async () => {
  const f = await fixture('nai-v4-5-full', undefined, 0, { membershipEnabled: true })
  const img = await file('blue', 512, 768)
  f.http.file = async () => ({ data: img, mime: 'image/png' })
  f.s.elements = [h.image('file:///original.png')]
  const run = commandRunner(f)
  for (const [cmd, key] of [
    ['nai4-5 -e -z max', 'max'], ['nai5 -e -z 3', 'scale'], ['nai5 -E 6', 'level'],
    ['nai5 -e -z 1 -r square', 'conflict'], ['nai5 -e -b 2', 'single'],
    ['nai5 -e -N 0', 'range'], ['nai5 -e -n 1', 'range'],
  ]) assert.equal(await run(cmd), messageKey('enhance-' + key), cmd)
  assert.deepEqual(f.deductions, [])
  for (const level of [1, 2, 3, 4, 5]) {
    await run('nai4-5 sky -u blurry --enhance-scale 2x --magnitude ' + level)
  }
  assert.deepEqual(f.requests.map(r => [r.parameters.strength, r.parameters.noise]),
    [[0.2, 0], [0.4, 0], [0.5, 0], [0.6, 0], [0.7, 0.1]])
  assert.deepEqual(f.requests.map(r => r.parameters.width), Array(5).fill(1024))
  await run('nai4-5 -e --magnitude 5 -N 0.3 -z 1')
  assert.equal(f.requests.at(-1).parameters.strength, 0.3)
  assert.equal(f.requests.at(-1).parameters.noise, 0.1)
})

test('Medium 增强固定 14 步、独立计价，付费不占额度，常规档按 0.6 预占', async () => {
  const f = await fixture('nai-v5-full-medium', undefined, 0, { membershipEnabled: true })
  const img = await file('red', 832, 1216)
  f.http.file = async () => ({ data: img, mime: 'image/png' })
  f.s.elements = [h.image('file:///original.png')]
  const reserved = [], counts = []
  Object.assign(f.runtime.membershipSystem, {
    getNai5DailyLimit: () => 10,
    reserveNai5Usage: (_, n) => reserved.push(n),
    incrementUsage: (_, count, model, free) => counts.push(free),
    isNai5BucketEnabled: () => false,
  })
  const run = commandRunner(f)
  assert.equal(await run('nai5m -e -z 2'), messageKey('enhance-unavailable'))
  await run('nai5m -e -z 1.5 -E 1 -S -d -t 28')
  await run('nai5m -e -z max -E 1')
  await run('nai5m -e -z 1')
  f.runtime.membershipSystem.getNai5OverageCount = () => 1
  await run('nai5m -e -z 1')
  assert.deepEqual(reserved, [0.6])
  assert.deepEqual(counts, [0, 0, 1, 0])
  assert.deepEqual(f.deductions, [7, 9, 8])
  assert.equal(f.requests[0].parameters.steps, 14)
  assert.equal(f.requests[0].parameters.sm_dyn, false)
})

test('常规增强与精准参考共用时保留附加费，重画两次仅预占可用的免费张数', async () => {
  const f = await fixture('nai-v5-curated', undefined, 1, { membershipEnabled: true })
  const source = await file('green', 832, 1216)
  const read = f.http.file
  f.http.file = async url => url === 'file:///enhance.png' ? { data: source, mime: 'image/png' } : read(url)
  f.s.elements = [h.image('file:///enhance.png')]
  const reserved = [], usage = []
  Object.assign(f.runtime.membershipSystem, {
    getNai5DailyLimit: () => 10,
    getNai5OverageCount: (_, count) => Math.max(0, count - 1),
    reserveNai5Usage: (_, count) => reserved.push(count),
    incrementUsage: (_, count, model, free) => usage.push(free),
  })
  const run = commandRunner(f)
  await run('nai5c -z 1 -P sky')
  assert.deepEqual(f.deductions, [5])
  assert.notEqual(f.requests[0].parameters.image, f.requests[0].parameters.director_reference_images[0])
  f.s.elements = []
  let n = 0
  const done = new Promise(resolve => { f.s.bot = { sendMessage: () => { if (++n === 2) resolve() } } })
  await run('重画 2')
  await done
  assert.deepEqual(f.deductions, [5, 5 + 5 + 13])
  assert.deepEqual(reserved, [1, 1])
  assert.deepEqual(usage, [1, 1, 0])
  assert.deepEqual(f.refunds, [])
})

test('预估按 Opus 与本地额度分别显示，额度保护触发后不生成并退回预扣', async () => {
  const f = await fixture('nai-v5-full', undefined, 1, { membershipEnabled: true })
  f.s.elements = [h.image('file:///mock-0.png')]
  f.s.text = (key, params) => key + (params ? JSON.stringify(params) : '')
  f.runtime.membershipSystem.getNai5OverageCount = () => 1
  f.runtime.membershipSystem.isNai5BucketEnabled = () => false
  let queries = 0
  f.http.get = async () => { queries++; return { tier: 3, active: true, usage: { percent: 0 } } }
  const run = commandRunner(f)
  const preview = await run('nai5 -e sky -u blurry -z 1 --estimate')
  assert.match(preview, /"anlas":0/)
  assert.match(preview, /"paid":2/)
  assert.match(preview, /"points":2/)
  assert.equal(queries, 0)
  assert.deepEqual(f.deductions, [])
  assert.equal(await run('nai5 -e -z 1 sky'), messageKey('opus-quota-exhausted'))
  assert.deepEqual(f.deductions, [2])
  assert.deepEqual(f.refunds, [2])
  assert.equal(f.requests.length, 0)
  assert.equal(queries, 1)
})

test('局部重绘共用生成前退款逻辑，重画蒙版过期时只退款和释放预占一次', async () => {
  const f = await fixture('nai-v5-full', undefined, 1, { membershipEnabled: true })
  const released = []
  f.runtime.membershipSystem.releaseNai5Usage = (_, n) => released.push(n)
  const options = {
    model: 'nai-v5-full', inpaint: true, resolution: { width: 192, height: 192 },
    _originalUrl: 'file:///mock-0.png', _maskUrl: 'file:///expired.png',
    _deductedPoints: 12, _reservedNai5: 1,
  }
  const result = await generateImage(f.runtime, f.s, options, 'sky')
  assert.equal(result, messageKey('inpaint-url-expired'))
  assert.deepEqual(f.downloads, [options._originalUrl, options._maskUrl])
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.refunds, [12])
  assert.deepEqual(released, [1])
  assert.equal(options._deductedPoints, 0)
  assert.equal(options._reservedNai5, 0)
})

test('重画复用上次模式、每任务只重新读取一次，失效时提示并退款', async () => {
  const f = await fixture('nai-v5-full', undefined, 1, { membershipEnabled: true, maxIterations: 2 })
  const run = commandRunner(f)
  await run('nai5 test image -P -p "ocs,2,7" -i 2')
  const saved = f.runtime.queueSystem.getLastTask(f.s.userId).options
  assert.equal(saved._preciseRefImages[0].base64, undefined)
  assert.equal(saved._preciseRefParams, 'ocs,2,7')
  const redraw = async () => {
    const afterRedraw = new Promise(resolve => { f.s.bot = { sendMessage: () => resolve() } })
    await run('重画')
    await afterRedraw
  }
  await redraw()
  assert.equal(f.downloads.length, 2)
  assert.equal(f.requests.length, 4)
  assert.deepEqual(f.requests.slice(2).map(r => captions(r.parameters)), [['character&style'], ['character&style']])
  assert.deepEqual(f.requests[3].parameters.director_reference_strength_values, [2])
  assert.deepEqual(f.deductions, [10, 10])
  f.http.file = async () => { throw new Error('Reference image expired') }
  await redraw()
  assert.equal(f.requests.length, 4)
  assert.ok(f.sent.some(text => typeof text === 'string' && text.includes(messageKey('preciseref-v5-redraw-image'))))
  assert.deepEqual(f.refunds, [10])
})

test('V5 重画竖图按官网尺寸分档并沿用默认参考模式', async () => {
  const f = await fixture('nai-v5-full', undefined, 0)
  const portrait = await file('gold', 416, 608)
  f.http.file = async () => ({ data: portrait, mime: 'image/png' })
  f.options._preciseRefImages = [{ url: 'file:///redraw-reference.png' }]
  await generateImage(f.runtime, f.s, f.options, 'test image')
  const p = f.requests[0].parameters
  assert.deepEqual(captions(p), ['character&style'])
  assert.deepEqual(p.director_reference_strength_values, [1])
  const meta = await sharp(Buffer.from(p.director_reference_images[0], 'base64')).metadata()
  assert.deepEqual([meta.width, meta.height], [832, 1216])
})
