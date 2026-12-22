# hhs-huatu 开发指南

本仓库维护 Koishi 插件 `koishi-plugin-hhs-huatu`，由 `novelai-bot` 二次开发。主要功能是 NovelAI 绘图、局部重绘、精准参考、导演工具，以及会员、点数和队列管理。代码中还保留了其他绘图后端。先确认本次任务涉及的后端和模型。

## 开始工作

1. 在插件目录运行 `git status --short --branch` 和 `git log -3 --oneline`。插件有独立的 Git 历史。在 Koishi 工作区内操作时，用 `git -C external/hhs-huatu …` 明确指定仓库，保留已有改动。
2. 如果插件根目录存在 `HANDOFF.md`，先读其中的项目现状、待核实事项和验证范围。该文件仅在维护者本机保存，其他克隆缺少它时可正常工作。
3. 按任务查阅下表中的源码和对应测试。配置默认值以 `src/config.ts` 的 Schema 为准，部署时可能另有覆盖。区分本地实测、代码行为和外部 API 契约。
4. 教程网站在独立项目维护。旧 `docs/` 已停用，不在这里创建、恢复或更新它，也不要重新引入网站构建依赖。插件用户能看到的指令、选项、配置变化按需同步到 `readme.md`。

## 面向用户写使用说明

- `readme.md` 的功能介绍、指令帮助和机器人提示面向使用插件的人。先写能做什么、发什么指令、如何发图，再说明用户需要知道的限制、点数消耗和失败处理。示例应能直接照着用。
- 默认机器人已配置好。不要在功能说明中重复登录、授权令牌、后端类型或接口实现，例如“使用 NovelAI 令牌或登录后端时”。只有服务差异会改变用户操作或可用功能时，才简短说明具体差异。搭建、鉴权和配置步骤集中放在管理员配置区。
- 面向用户用“消耗点数”“预估点数”等说法。涉及官方账户时明确写 Anlas，区分插件点数和官方消耗。

## 从哪里开始读

| 要改的行为 | 入口与关联文件 |
| --- | --- |
| 加载、服务和热更新 | `src/index.ts` 注册语言、命令，连接运行时、队列与生成函数。`src/runtime.ts` 组装会员服务、鉴权与配置监听。Koishi 需要提供 `http` 和 `database`，翻译服务可选。 |
| 模型、选项和提示词 | `src/config.ts` 中的 `modelMap`、`Config`、`parseInput`，`src/commands/novelai.ts` 中的快捷别名、命令选项和 `-u` 后选项提取，`src/types.ts` 中的请求和数据类型。 |
| 主绘图与重画 | `src/commands/novelai.ts`、`src/commands/redraw.ts` 分别负责新指令和复用历史任务。两处都涉及权限、尺寸、费用与入队。 |
| 独立超分 | `src/commands/novelai.ts` 分流 SD WebUI 和 NovelAI。`src/services/upscale.ts` 处理 NovelAI 的原图计价、预估、槽位与退款。超分和绘图共用 `src/services/imageResult.ts` 的审核与撤回逻辑。 |
| 局部重绘和精准参考 | `src/interactions/inpaint.ts`、`src/interactions/preciseRef.ts` 负责收图。`src/utils.ts` 包含下载、对齐、蒙版、角色解析和 V4.5 参考图处理。V5 参考图走 `src/services/preciseReferenceV5.ts`。 |
| 请求和发图 | `src/services/generateImage.ts` 负责模型协议、请求、错误处理、审核和发送。`src/imageAudit.ts` 提供腾讯云和 API4AI 审核。 |
| 队列和导演工具 | `src/queueSystem.ts` 管理并发、用户任务计数、冷却与上次任务。`src/commands/queue.ts` 提供查询和重置。导演工具由 `src/commands/director.ts` 调度、`src/services/director.ts` 发请求。 |
| 会员与费用 | `src/commands/member.ts` 处理命令权限，`src/membershipSystem.ts` 管理会员卡、权益、存储、配额和点数。`src/services/points.ts` 按任务拆分费用。 |
| 官方账户 | `src/services/opusQuota.ts` 查询订阅、判断 Opus 额度。`src/commands/account.ts` 区分管理员账户详情和普通用户的配额查询。 |

## 修改绘图流程时要保持的行为

### 参数、图片和后端

- 从指令别名追到插件模型名，再通过 `modelMap` 找到请求模型 ID。修改模型时同时检查 Schema、快捷指令、后端分支、选项组合、费用及帮助。先看 `token` / `login` 分支是否适用，避免把 NovelAI 限制套到 SD WebUI 等其他后端。
- 参数解析时只报告格式问题。Koishi 转换选项时会丢失错误参数，需要显示具体上限和推荐值的提示由命令动作调用 `resolutionError`。`-u` 后提取的 `-r` 也要解析成尺寸对象。
- `-r` 就近对齐到 64 的倍数。`-M` 未指定尺寸时继承原图并向上对齐。统一使用 `clampToNAILimit` 检查总像素和可选单边上限。推荐值应能再次通过相同配置下的 `-r` 校验。
- `-e` 增强由 `src/services/enhance.ts` 处理。`-E` 为五档预设，`-z` 为倍率，`--estimate` 只做预估，不预占、不入队。普通倍率对齐到 64。V5 Max 的 `resolution` 为按 32 对齐的计价尺寸，请求发送底图尺寸和 `upscaled_enhance`。首次生成与重画均按计价尺寸校验和结算。相关测试在 `tests/precise-reference.test.cjs`。
- `-M` 超限由 `taskSizeError` 分行展示分辨率优先、常规尺寸及各自点数。调暗图与超限提示共用 `inpaintSizeLines`，调暗图末行的常规方案仅供下次使用，不能改变当前图和蒙版尺寸。常规档使用 `src/services/points.ts` 的像素和步数上限（含等号）。估算点数与蒙版预览共用 `inpaintCostInfo`，只做估算，不扣点或预占。不要把本地 0 点写成官方免费。
- `-M` 和 `-P` 在入队前完成交互，避免等待用户时占用 Token。优先从 `session.elements` 取图片。区分图生图底图、蒙版和精准参考图，避免互相串用。
- V5 精准参考只允许 Full 和 Curated 的 `token` / `login` 请求，排除 Medium 和 `-M` 组合。V4.5 与 V5 的参数、图片预处理和保真度语义不同。改动时覆盖首次生成和重画。
- 独立超分 `放大` 按原图像素分四档，最高 3,145,728（含），不套用图生图的 64 对齐和 Opus 免费条件。预估不取令牌，正式请求用 `acquireCustomSlot` 分配令牌并在 `finally` 释放。成功或审核拦截计普通用量，不覆盖重画历史。超分和 SD WebUI 回归测试在 `tests/precise-reference.test.cjs`。
- 增强、放大及其预估通过 `src/interactions/sourceImage.ts` 收一张底图。优先同条附图、其次引用图、最后等待 60 秒。Koishi 会将引用内容追加为参数，增强须避免引用文本进入提示词或被 `-u` 解析为选项。收完底图后再开始 `-P` 交互，等图期间不扣点、不预占、不入队。
- 用户消息优先复用 `src/locales/` 的键。新增或修改消息时检查 `src/index.ts` 实际加载的语言，保持占位符名称和参数一致。

### 并发与重画

- 普通绘图通过 `QueueSystem.addTask` 入队。重画拆成单独任务，共用 `processQueue` 派发。每个任务通过 `session.runtime._forcedTokenIndex` 取得分配的 Token。索引 0 有效，空行会跳过，池内槽位与配置数组下标可能不同。
- 每个槽位同一时刻只运行一个任务。导演工具通过 `acquireCustomSlot` 申请，超时要结束任务并处理退款，在 `finally` 中配对释放已取得的槽位。配置热更新时保留执行中的占用状态。
- `saveLastTask` 保存的是进程内副本。局部重绘保留原图和蒙版 URL、实际 `resolution`，剔除大图 Base64 和临时对齐字段。V5 精准参考有 URL 时重画需要重新取图。考虑链接失效、重复次数、独立会话及当前配置变化。
- 生成请求的重试规则见 `isRetryableTransportError`。收到 HTTP 错误或客户端超时后不盲目重发，服务端可能仍在生成。排查并发可查 `logTaskLifecycle` 的成对派发和释放记录。

### 会员、点数与官方额度

- `hhs_huatu_user` 保存用户数据，`hhs_huatu_membership_cards` 保存多张会员卡。权益按有效卡的最高等级计算，关闭分级时有效会员按 Lv1 处理。修改字段要检查类型、建表、加载、迁移、写回与旧用户数据。
- 分清本地每日次数或周额度、插件点数、官方 Opus 用量及 Anlas。`opusQuotaAllowAnlas` 控制 V5 的 Opus 额度检查，不能保证请求免费。本地点数是估算值。
- 计算张数用 `getTaskDrawCount`，逐图计费用 `calculateTaskPointsCost`。重画按当前额度重算并分配到各子任务。V5 Medium 请求固定 14 步，计价使用 23 步未取整基础价除以 1.75，再乘倍率和强度。仅常规档基础生成按免费张数预占及结算本地 V5 额度，Medium 每张占 0.6 次。检查小数、跨日、并发和超额部分。
- 修改失败处理时分别检查 `_deductedPoints`（已扣点数）、`_reservedNai5`（预占额度）、`_nai5FreeCount`（按免费额度结算的张数）。释放预占不会自动退款。检查提前返回、抛异常、部分成功和重画兜底，防止漏退或重复退。当前审核拦截也计使用次数。
- 真实生成、付费 API、对外传图和生产数据写入需要用户授权。测试优先用合成图片、模拟 HTTP 和隔离数据。不要把令牌、代理密钥、用户图片、私有配置或完整请求体写进文档、提交或调试输出。

## 验证与交付

- 在插件根目录执行 `npm test`。`package.json` 显式列出测试文件，新增测试文件时一并更新。测试使用 `tsx`、`node:test` 和本地模拟服务。
- 修改尺寸看 `tests/resolution.test.cjs`，修改参考图、重画或 Opus 检查看 `tests/precise-reference.test.cjs`，修改会员配额看 `tests/member-nai5.test.cjs`。覆盖改动的失败路径。
- 在 Koishi 工作区根目录执行 `yarn build hhs-huatu`，Windows 也可用 `.\node_modules\.bin\yakumo.cmd build hhs-huatu`。确认产物 `lib/index.js` 和 `lib/index.d.ts`。插件的 `tsconfig.json` 设置了 `emitDeclarationOnly`，仅运行 `tsc` 不能刷新运行时 JS。
- 直接改 `src/`，保留 `data/` 里运行时使用的资源。`lib/` 和 `dist/` 是生成目录。依赖变化用宿主工作区的 Yarn 管理，单独检查主仓库的 `yarn.lock` 差异。
- 完成后查看 `git diff --check`、`git status --short` 和实际差异，包括未跟踪文件。说明验证范围及未验证项。提交、推送、发版按用户要求执行，区分插件和宿主仓库。

## 维护两份文档

- 架构、业务约束、构建方法或测试入口有实质变化时，修订本文件对应段落。保留设计原因，移除过期描述，不按日期追加开发日志。用户明确制定的规则需要用户同意才修改。
- 完成实质性开发后，若本地有 `HANDOFF.md`，更新其现状、验证结果、未决问题和依据。删去已解决的待办，区分事实与推测。纯咨询、只读检查或没有状态变化时无需改写。
- `HANDOFF.md` 只留本地，使用本仓库 `.git/info/exclude` 中的 `/HANDOFF.md` 规则。写入前用 `git check-ignore -v -- HANDOFF.md` 确认，禁止强制暂存或发布。没有本地交接文件时，不要求其他贡献者创建。
- 交付时简述实际更新的文档。不要把临时调查、完整对话或未经确认的开发计划写进项目说明。
