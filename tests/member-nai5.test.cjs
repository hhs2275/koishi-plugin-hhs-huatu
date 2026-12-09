const { test } = require('node:test')
const assert = require('node:assert/strict')
const { App, Argv } = require('koishi')
const { registerMember } = require('../src/commands/member.ts')
const { MembershipSystem } = require('../src/membershipSystem.ts')

async function fixture(weekly) {
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  const card = { visitorId: '42', tier: 1, expiry: Date.now() + 86400000 }
  let row = { visitorId: '42', lastUsed: +yesterday, dailyUsage: 2, nai5DailyUsage: 2 }
  const config = { membershipEnabled: true, membershipAuthLv: 3, memberNai5DailyLimit: 2, nai5WeeklyBucketEnabled: weekly }
  const system = Object.assign(Object.create(MembershipSystem.prototype), {
    config, userData: Object.create(null), pendingNai5Usage: Object.create(null),
    ctx: {
      logger: { info() {}, error: assert.fail },
      database: {
        get: async table => table === 'hhs_huatu_user' ? [row] : [card],
        upsert: async (_, rows) => { row = { ...rows[0] } },
      },
    },
  })
  await system.loadUserDataFromDB()
  const app = new App()
  app.plugin(ctx => registerMember(ctx, config, { membershipSystem: system, userData: system.userData }))
  const run = async (input, authority = 3) => {
    const argv = Argv.parse(input)
    argv.session = {
      userId: 'admin', user: { authority }, stripped: { prefix: '', appel: false }, isDirect: true,
      text: key => key, resolve: value => typeof value === 'function' ? value(argv.session) : value,
    }
    const command = app.$commander.resolveCommand(argv)
    return argv.error || command._actions[0](argv, ...argv.args)
  }
  return { system, run, yesterday }
}

test('会员指令只允许管理员调整指定的有效会员', async () => {
  const { run, system } = await fixture(false)
  assert.match(await run('会员 --nai5 1'), /-u/)
  assert.match(await run('会员 -u 42 --nai5 5', 1), /没有权限/)
  assert.match(await run('会员 -u admin --nai5 5', 1), /没有权限/)
  assert.match(await run('会员 -u other --nai5 5'), /没有有效会员卡/)
  assert.match(await run('会员 -u 42 --nai5 0.01'), /一位小数/)
  assert.equal(system.getNai5QuotaInfo('42').balance, 2)
  system.config.memberNai5DailyLimit = 0
  assert.match(await run('会员 -u 42 --nai5 5'), /不限/)
  system.userData['42'].cards[0].expiry = 0
  assert.match(await run('会员 -u 42 --nai5 5'), /没有有效会员卡/)
})

test('每日调整同日可超限使用，扣减保护预占，跨日恢复档位额度', async () => {
  const { run, system, yesterday } = await fixture(false)
  assert.match(await run('会员 -u 42 --nai5 5'), /2 → 7/)
  await system.loadUserDataFromDB()
  assert.match(await run('会员 -u 42'), /已用 0 次，剩余 7 次/)
  assert.equal(system.getNai5OverageCount('42', 8), 1)
  system.incrementUsage('42', 1, 'nai-v5-full-medium')
  assert.match(await run('会员 -u 42 -n -1.2'), /6.4 → 5.2/)
  system.reserveNai5Usage('42', 1)
  assert.equal(system.getNai5OverageCount('42', 5), 1)
  assert.match(await run('会员 -u 42 --nai5 -20'), /5.2 → 1 次.*预占/)
  system.incrementUsage('42', 1, 'nai-v5-full')
  assert.equal(system.getNai5QuotaInfo('42').balance, 0)
  system.userData['42'].lastUsed = +yesterday
  assert.match(await run('会员 -u 42'), /已用 0 次，剩余 2 次/)
})

test('调整保留档位原有的小数限额，余额不足一张时仍按超额计费', async () => {
  const { run, system } = await fixture(false)
  system.config.memberNai5DailyLimit = 0.99
  assert.equal(system.getNai5OverageCount('42', 1), 1)
  assert.match(await run('会员 -u 42 --nai5 1'), /0.99 → 1.99/)
  assert.equal(system.getNai5OverageCount('42', 2), 1)
})

test('周额度的超额次数可跨日和重载，补桶受常规上限约束，扣减优先消耗超额', async () => {
  const { run, system, yesterday } = await fixture(true)
  assert.match(await run('会员 -u 42 --nai5 15'), /2 → 17/)
  await system.saveUserData()
  await system.loadUserDataFromDB()
  const user = system.userData['42']
  user.nai5BucketDay = +yesterday
  await system.addBucketDaysToAllMembers(7)
  assert.match(await run('会员 -u 42'), /17 \/ 常规上限 14/)
  assert.equal(system.getNai5OverageCount('42', 18), 1)
  system.incrementUsage('42', 1, 'nai-v5-full-medium')
  assert.equal(user.nai5Bucket, 14)
  assert.equal(user.nai5BucketBonus, 2.4)
  assert.match(await run('会员 -u 42 --nai5 -3'), /16.4 → 13.4/)
  assert.equal(user.nai5BucketBonus, 0)
  await system.addBucketDaysToAllMembers(7)
  assert.match(await run('会员 -u 42 --nai5 -100'), /14 → 0/)
  assert.equal(system.getNai5OverageCount('42', 1), 1)
})
