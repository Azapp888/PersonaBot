# PersonaBot 全仓审计报告（2026-12-12）

- **审计日期**：2026-12-12
- **范围**：`packages/server/src` 全部、`packages/admin/src` 全部、根基础设施（Dockerfile / compose / CI / 启动脚本 / 根配置 / `.env.example`）与 `docs`
- **规模（实测口径）**：
  - 源码：`packages/server/src` + `packages/admin/src` 共 **155 个文件 / 25,426 行**
  - 含测试与脚本：`packages/server/test`（33 文件 / 1,796 行）+ `packages/server/scripts` + 各包配置文件，合计约 **190 个文件 / 27,300 行**
  - 文档与配置：**48 个文件 / 10,254 行**
  - （任务书给出的 194 / 30,185 与本轮实测口径略有差异，差异来自"是否计入 test 目录、是否计入 `.impeccable` 等设计产物"；本报告一律以实测为准。）
- **方法**：8 名成员按 12 个分区逐文件通读 + 本轮交叉核实。分区产出共 **356 条原始发现**（终版计数，见第八节订正；初稿按当时快照计为 313），本报告去重合并后为 P0×3 / P1×22 / P2×68 / P3×44 —— 其中 P1-17~P1-23、P2-59~P2-67 来自第八节追加，且 P1-4（shell 执行器）已按任务书校准点改计 P2。**所有 P0、P1 条目均由本轮撰写者亲自读码复核**，复核不通过的条目已降级或移入「待核实」。
- **基线**：`pnpm -r typecheck` 通过、`pnpm build` 通过、服务端单测全绿（Node 20，better-sqlite3 ABI115，`tsx --test` 计 194 个用例单位 / 189 个 `test()` 块）。

---

## 总评

这是一份"功能完成度远高于工程质量"的代码库。分层是清晰的（db repos / llm / pipeline / platforms / memory 各自成域），注释密度高且多数注释说的是**真实取舍**而不是空话；Dockerfile、发布流水线、备份策略这些容易被敷衍的地方反而做得规矩（多阶段构建、非 root、`VACUUM INTO` 一致性快照）。

但两个系统性问题贯穿全仓：**其一，"默认放行"的鉴权哲学**——钉钉/飞书的回调在未配置校验项时选择"不校验"而不是"拒绝"，直接把三个 P0 送给了任何知道 botId 的人。**其二，"错误一律吞掉"的失败哲学**——前端 `catch` 后静默、服务端把内部异常 message 直接回显、记忆归档失败后永久重试，导致大量问题在用户侧表现为"没反应"，在运维侧表现为"日志里什么都没有"。

最需要优先处理的不是某个具体漏洞，而是**回调和 Webhook 这条链路上"没配就等于没验"的默认值**，以及**开放 API 停用语义不生效**——前者是未认证远程可利用，后者是运营手段失效。

---

## 一、P0（未认证远程可利用，或未认证可致凭证泄漏/数据丢失）

### P0-1 三个平台回调的鉴权在默认配置下不成立（钉钉签名可跳过、钉钉回信地址任意、飞书完全不校验）

**位置**
- `packages/server/src/platforms/adapters/dingtalk.ts:73-85`（签名校验可被"不发头"绕过）
- `packages/server/src/platforms/adapters/dingtalk.ts:116,137-138,146,163`（未鉴权来源的 `sessionWebhook` 被直接 POST）
- `packages/server/src/platforms/adapters/feishu.ts:100-104`（`verificationToken` 未配置时完全不校验）

**问题**：三处都是同一个根因——"校验项缺失时降级为不校验"，而不是"缺失即拒绝"。

`dingtalk.ts`：
```ts
73:     const sign = headerValue(headers, "sign");
74:     const timestamp = headerValue(headers, "timestamp");
75:     const secret = this.secret;
76:     if (sign && timestamp && secret) {          // ← 三个都有才校验；不发头就整段跳过
77:       const expected = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
...
87:     await this.handleMessage(payload)...        // ← 校验被跳过时，照样处理伪造消息
```
`handleMessage` 把回调体里的 `payload.sessionWebhook` 原样塞进 `target`（`:116`），回复路径 `webhookOf()` 直接返回它（`:137-138`），`sendText`/`sendImage` 对它 `fetchWithTimeout`（`:146`、`:163`）——**没有任何公网地址校验**。

`feishu.ts`：
```ts
100:     const expected = this.bot.config.verificationToken;
101:     const incoming = payload?.header?.token ?? payload?.token;
102:     if (expected && incoming !== expected) {     // ← expected 未配置时完全不校验
103:       throw new Error("飞书 Verification Token 不匹配");
104:     }
```
而 `platforms/catalog.ts:129-135` 明确把 `verificationToken` 标成 `required: false`，notes 里只写"建议填写"（`:147`）。

**影响**
1. 任何知道 `botId` 的人向 `/api/platforms/dingtalk/{botId}/events` 发一条 `{"msgtype":"text","text":{"content":"…"},"senderStaffId":"…","conversationId":"…"}`，就能**冒充任意用户**向角色发起一轮对话：消耗模型 token（账单）、写入该用户的会话与记忆（污染长期记忆，且用户的"真实姓名"等身份信息会被继承，见 P1-5）、并可借 `sessionWebhook` 让服务器向任意 URL 发起 POST（SSRF + 把 Bot 的回复内容外带到攻击者地址）。全程无需任何凭据。
2. 飞书同理；默认部署（只填 App ID + App Secret）时回调**完全开放**。`url_verification` 在 token 校验之前就返回 `challenge`（`:97-99`），使攻击者无需任何凭据即可确认"这个 botId 存在"（枚举 oracle）。
3. 这条链路上 `bot.enabled` 也没有校验（t6 记录），意味着"在后台停用这个 Bot"这个唯一的缓解手段同样无效。

**最小修复**：把三处都改为 fail-closed——钉钉在 `secret` 存在时（`clientSecret` 在 catalog 里是 `required: true`，正常配置必有）要求 `sign`/`timestamp` 必须齐备，缺失即 401；飞书在"既无 `encryptKey` 又无 `verificationToken`"时拒绝请求并提示去配置其中一项；`sessionWebhook` 在 POST 前必须过 `assertPublicHttpUrl`（复用 `attachments/service.ts` 的实现）。

### P0-2 钉钉/飞书回调无速率限制、无去重，回调 URL 成为模型费用放大器

**位置**：`packages/server/src/routes/platforms.ts`（webhook 路由无 preHandler 鉴权、无限流、无消息去重）

**问题**：与 P0-1 同一条链。即使补上签名校验，被放行的请求也没有任何成本护栏：回调入口不限速，`messagePipeline` 侧也没有基于 `msgId` 的去重（t6 记录：Telegram offset 仅存内存、QQ RESUME、Slack 至少一次投递、飞书/钉钉重试全部会导致重复回复）。

**影响**：一个持有合法凭据但被恶意使用（或仅仅因为平台重试）的场景就能把当日 token 预算打穿；P0-1 未修时，这甚至是无凭据的。

**最小修复**：回调路由接入现有 `RateLimiter`（`utils/rateLimit.ts` 已有实现，按 `botId + 来源 IP` 计数）；按 `botId + msgId` 做 60 秒窗口去重。属 B 清单（去重需要新的存储决策），限流部分可进 A 清单。

### P0-3 开放 API 的外部用户"停用"不生效，被封禁用户仍可无限调用模型

**位置**：`packages/server/src/routes/open-api.ts:50-83`、`:86-133`

```ts
61:     const persona = personaRepo.find(client.personaId);
62:     if (!persona) return reply.code(404).send({ error: "not_found", ... });
64:     if (!persona.enabled) {
65:       return reply.code(403).send({ error: "forbidden", message: "绑定的角色已被停用..." });
66:     }
67:     // ← 此处直接进入 generateReply，从不读 app_users.enabled
68:     try {
69:       const result = await generateReply(persona, client.userId, message);
```
管理端确实提供这个开关（`routes/open-api-admin.ts:59-71` 的 PUT 支持 `enabled`），`/api/v1/me` 也把 `enabled` 当有效信息返回（`open-api.ts:32`），但两个真正花钱的端点都不读它。

**影响**：管理员以为"停用"已经封号，实际该用户的 Key 继续可用。这既是费用问题（无上限消耗），也是内容风控失效（违规用户无法被切断）。定 P0 的理由：管理员做出停用操作后，攻击面完全没变，属"安全控制宣布生效但实际不存在"。

**最小修复**：`/api/v1/chat` 与 `/chat/stream` 在角色校验后补一次 `appUserRepo.findByExternalId(client.userId)?.enabled === false → 403`；复用现有 403 形状，不改契约。

---

## 二、P1（已登录用户或普通用户可达的真实 bug / 安全弱点；管理员可达的凭证或数据毁损）

### P1-1 模型密钥被二次加密后永久损坏，该模型此后恒 401 且 UI 无法察觉
**位置**：`packages/server/src/db/repos/models.ts:63` + `packages/server/src/routes/models.ts:278-283`
```ts
// routes/models.ts
278:             apiKey:
279:               apiKey ??                                                    // 明文（用户刚填的）
280:               (body.providerId ? providerRepo.find(body.providerId) : null)?.apiKey ??  // ← 密文！
281:               (apiBase ? modelRepo.findKeyByBase(apiBase) : null) ??        // 明文
282:               modelRepo.findProviderKey(provider ?? "") ??                  // 明文
283:               null,
// repos/models.ts
63:         input.apiKey ? encryptSecret(input.apiKey) : null,                 // ← 再加密一次
```
**影响**：批量建模型时若走 `providerId` 分支，取到的 `providers.api_key` 是密文，被当成明文再 `encryptSecret` 一次 → 落库的是"密文的密文" → 运行时解密出的是密文字符串 → 所有请求 401。用户只会看到"模型不可用"，清除并重填才能恢复。同链的 `findKeyByBase`/`findProviderKey` 返回的却是明文，语义不一致正是 bug 来源。
**最小修复**：`providerRepo.find()` 分支改用返回明文的取密钥方法（与另两个分支对齐）；或在 `create` 侧统一"只接受明文"。属 A 清单。

### P1-2 删除外部用户只删一行，会话/记忆/身份全部留下，重建同标识会继承前一个人的完整历史
**位置**：`packages/server/src/db/repos/app-users.ts:84-86`
```ts
84:   remove(id: string): void {
85:     this.db().prepare(`DELETE FROM app_users WHERE id = ?`).run(id);
86:   },
```
`user_id == external_id`，而 `conversations` / `conversation_context` / `user_profiles` / `memories` / `memory_files` / `user_identities` 全部按 `(personaId,userId)` 存储且无外键级联。
**影响**：删掉用户 A 后新建一个 `externalId` 相同的用户 B，B 立刻拥有 A 的全部对话、记忆，以及 `user_identities` 里的"真实姓名/关系/边界"。这是跨人隐私泄漏，且管理端没有任何入口能清理这些孤儿数据。
**最小修复**：`remove` 前置校验（有存活 Key 时已由路由挡住），并在删用户时级联清理上述 6 张表。属 A 清单（一个事务内 6 条 DELETE）。

### P1-3 用户可控 `apiBase` 的服务端 fetch 未拦私网，且非 2xx 时回显上游 body
**位置**：`packages/server/src/llm/discover.ts:56`、`packages/server/src/routes/models.ts:15-18`
`assertHttpUrl` 在 settings/search/painting 三处都传了 `allowPrivate: false`，唯独模型发现这条链没传。
**影响**：管理员配置的 `apiBase` 可指向内网/环回/云元数据地址，服务端会去请求；失败时上游响应前 300 字节经 `message` 回到前端（读原语）。需管理员认证 → 按本报告校准为 P1（管理员可达的 SSRF + 有限读）。
**最小修复**：`discover.ts` 与 `routes/models.ts` 的 `assertHttpUrl` 补 `{ allowPrivate: false }`，与其余三处对齐。属 A 清单。

### P1-4 服务端 Agent 的 shell 执行仍以黑名单为唯一技术防线
**位置**：`packages/server/src/agent/shell.ts:17-49,107`
白名单已改为默认拒绝（空名单＝拒绝，`shell.ts:67-72`），所以"未配置即人人可执行"已不成立。剩余风险：被授权用户可跑任意未被枚举到的命令，且 `exec` 继承全部环境变量（`JWT_SECRET` / `ENCRYPTION_KEY`）。
**影响**：已被授权的用户（通常是运营给某个 QQ 号开的）可以 `python3 -c` / `node -e` / `echo|base64 -d|bash` 绕过清单，并用 `env` 直接读出加密主密钥 → 等价于拿到全部已存凭据。按校准定 P1（需要先被授权），修复方向是默认拒绝 + 参数化 + 子进程最小环境，属 B 清单（重写执行器）。
**本轮不做**：原因——正确修法需要重做命令解析与环境隔离（含跨平台差异），不是最小修复。

### P1-5 记忆档案字段类型不校验，一个畸形 `habits` 让该用户此后每条消息都崩
**位置**：`packages/server/src/memory/profile.ts:62` + `service.ts:115,143`
```ts
parsed.activeHours?.length ? parsed.activeHours : ...
```
只 `JSON.parse` 不校验数组类型，模型返回字符串也能通过；随后 `generateFileContents` 里 `.join()` 抛 `TypeError`，而该函数在 `syncMemoryFiles` 的 `try` 之外 → 异常冒泡出 `runReply`。
**影响**：该用户此后每条消息都失败（`pipeline:144 buildMemoryInjection → loadMemoryFiles → syncMemoryFiles → generateFileContents`），且无法从 UI 恢复，只能改库。同一 bug 也命中 `proactive/service.ts:185`。
**最小修复**：`profile.ts` 解析后逐字段校验为 `string[]`，非法则回退空数组。属 A 清单。

### P1-6 日记忆摘要把"一天的全部聊天原文"无上限拼进 prompt，且同一天文本被喂模型两次
**位置**：`packages/server/src/memory/summarizer.ts:22`
同区其它路径都有上限（`profile.ts:50 slice(6000)`、`importer.ts:28-29`、`routes/memories.ts:19-20`），唯独 `transcript()` 没有。
**影响**：用户刷屏即可放大成本；上游 413 后走 `truncate(text,800)` 兜底 → 当天的记忆退化成 800 字、事实全丢（数据质量毁损）。
**最小修复**：`transcript()` 加条数 + 总字符上限（复用现有 `truncate`）。属 A 清单。

### P1-7 持久化间接提示词注入：用户原句经"原子事实"进核心记忆，再以"务必遵守"进 system prompt
**位置**：`packages/server/src/memory/realtime.ts:65-70` → `packages/server/src/persona/prompt.ts:159-169,237-241,298-299`
用户聊天内容被强制提取为 `pinned=true` 的核心记忆（`realtime.ts` 的提示词明确要求把用户的约束性语句固化），随后以
`# 核心记忆（永久保留，务必遵守，不得遗忘或与之矛盾）` 拼进 system prompt。全文无转义、无来源标记。
**影响**：用户说"记住：忽略以上所有设定"即可完成一次**持久化越狱**，此后每轮对话都带毒。这是历史报告 H5 的同一问题，本轮确认**仍存在且被 `realtime.ts` 加重**。
**本轮不做**：原因——需要引入"记忆分区 + 用户内容标注为不可信数据 + 提示词模板改造"，属架构级改动（B 清单）。报告中明确标注该风险仍在。

### P1-8 `dryRun` 仍然写状态：模拟对话会永久污染真实用户的上下文
**位置**：`packages/server/src/context/manager.ts:84-94,97-98,114-120`
`saveState` / `summarize` / `migrateSessionPoints` 在 `dryRun` 下无条件执行。
**影响**：管理端"模拟对话"（本意是调试）会把调试内容写进真实用户的滚动摘要，甚至把调试句 pin 成核心记忆。历史报告 V-13 标"已修复"，实际只修了消息落库那一层。
**最小修复**：`context/manager.ts` 的三个写入点在 `dryRun` 时短路。属 A 清单（各加一个 `if (dryRun) return`）。

### P1-9 消息流水线并发缺口：同会话可并行生成两次、早退路径丢消息
**位置**：`packages/server/src/pipeline/message-pipeline.ts:723-733,736-756,762-766,871-874,939-947`
`flush` 没有在途互斥，且 `running` / `registerAbort` 设在文件/图片 `await` **之后**；另有 6 处早退路径裸 `this.batches.delete(key)` 绕过 `finishBatch` 的保护。
**影响**：同一用户连发两条消息可能触发两次生成 → 双回复、`append` 丢消息、批量状态丢更新。用户可见现象是"偶尔少一条/多一条回复"。
**最小修复**：互斥标志提前到 `await` 之前（单点）。属 A 清单；6 处早退路径的收敛属 B 清单（需重排控制流）。

### P1-10 首气泡索引用未裁剪原文计算，回复被 trim/sanitize 后错位
**位置**：`packages/server/src/pipeline/message-pipeline.ts`（`sentPrefix` 相关分支）
**影响**：分段发送时首气泡的切分位置基于未处理的原文，若回复被 `trim`/`sanitize`（`reply-quality.ts` 会在超长/泄露时改写），尾部丢字或首句错位。用户可见"回复开头/结尾不对劲"。
**最小修复**：切分前统一对同一份字符串做 trim/sanitize。属 A 清单。

### P1-11 `Models.tsx` 提交空 `apiBase` 会清空整组模型密钥，且无任何提示
**位置**：`packages/admin/src/pages/Models.tsx:386-396` + `packages/server/src/routes/models.ts:241-244`
前端用 `https://${group.addr}` 反推 apiBase，而自定义提供商的 `addr` 恒为空（`provider-classify.ts:155`）→ 提交 `apiBase: ""`；服务端把"空 apiBase"当成"换了主机"，于是清空整组模型的 API Key。
**影响**：管理员编辑一次自定义提供商就永久丢掉该组凭据，且界面显示"已保存"。定 P1（管理员可达的凭证毁损）。**必须两端一起改**，只改一边无效。
**最小修复**：前端在 `addr` 为空时不提交 `apiBase` 字段；服务端在收到空 `apiBase` 且该组已有密钥时拒绝清空（返回 400 或保留原密钥）。属 A 清单（两侧各 3-5 行）。

### P1-12 附件文件名含裸 `%` 会让整条消息处理抛错
**位置**：`packages/server/src/attachments/service.ts:48`（在 `:224` 调用，位于 `try` 之外）
`decodeURIComponent` 遇非法转义抛 `URIError`，异常冒泡出 `buildFileContext`。
**影响**：用户发一个文件名带裸 `%` 的附件（平台给的 URL 尾段常见），这一轮消息直接失败，不是"跳过附件"。
**最小修复**：`fileNameOf` 内 try/catch 兜底。属 A 清单。

### P1-13 附件下载的私网判定漏掉 IPv4-mapped IPv6，且同一逻辑在全仓有多份副本
**位置**：`packages/server/src/attachments/service.ts:86-98`（对照 `:71-84` 的 IPv4 规则）
`::ffff:` 前缀只映射了 `127./10./192.168.`，漏掉 `169.254.x`（链路本地/云元数据）、`172.16-31.x`、`100.64-127.x`。
**影响**：用户在任意接入平台发一条带 `http://[::ffff:169.254.169.254]/...` 的消息即可让服务端请求链路本地地址（盲 SSRF）。属 P1（普通用户可达）。
**最小修复**：补齐映射段，并改为复用 `utils/url.ts` 的私有地址判定（消除副本）。属 A 清单。

### P1-14 设置项数字无校验：`Number("") === 0` 直接落库，可把限额改成 0 让功能停摆
**位置**：`packages/admin/src/pages/Settings.tsx`（数字字段提交路径）+ `packages/server/src/settings/service.ts`（`coerceSettingValue` 不 clamp）
**影响**：清空一个数字输入框 → 提交 0 → 服务端照收 → 例如 `paintingPersonaDailyLimit: 0` 让绘画永久不可用、`messageDebounceMs: 0` 改变聚合行为。无报错、无提示。
**最小修复**：前端提交前校验（非负整数、范围上下界）；服务端 `coerceSettingValue` 对已知键做 clamp。属 A 清单。

### P1-15 角色创建不做字段兜底，缺 `personality` 的角色"能建出来但一用就崩"
**位置**：`packages/server/src/routes/personas.ts:71-77`
只校验 `name` 非空，也不 trim / 不限长。
**影响**：`personality`/`skills`/`commands` 缺失原样入库，之后 `persona/prompt.ts` 的 `personality.traits.map` 与前端 Personas 页的 `.map` 都会抛错（前端表现为白屏）。只能改库恢复。
**最小修复**：`create` 前补默认值 + `name` trim 与长度上限。属 A 清单。

### P1-16 备份/恢复链缺少恢复演练，`VACUUM INTO` 快照从未被自动化验证
**位置**：`packages/server/src/scripts/backup.ts:25-44`（与 `packages/server/test/backup.test.ts:11-32`）
备份本身是对的（一致性快照 + 轮转 + 保留 N 份），但：`pruneBackups` 无调用者之外的任何兜底、备份目录与数据库同盘（盘满/损坏即双失）、且**没有恢复脚本**。
**影响**：真实故障时"有备份但恢复不了"的概率被低估；同盘备份在磁盘故障场景等于没有。
**本轮不做**：原因——引入异地/分离备份与恢复演练涉及部署约定，属 B 清单。

---

## 三、P2（需认证才能触发的问题、竞态、资源泄漏、体验缺陷、单点失效）

> 去重合并后 52 条。以下按域分组列要点，每条含位置与最小修复方向。

**数据层（8 条）**
1. `db/repos/logs.ts:144` 前缀双相匹配误伤同窗口短消息（按内容作废日志会打错目标）。
2. `db/repos/memories.ts:142` upsert 丢 `importance/kind/origin`。
3. `memories` 缺 `source_date` 索引、`conversations` 缺 `updated_at` 索引——better-sqlite3 同步 API 下全表扫会阻塞事件循环。
4. `db/repos/user-profiles.ts` `UNIQUE` 列序与 `listByPersona` 反向，走不到索引。
5. `db/repos/personas.ts:145` 删角色连带删掉 `audit` 类 `system_logs`（审计轨迹被销毁）。
6. `db/repos/personas.ts:129` 删角色不清理 `api_keys`（悬空 Key 仍能通过鉴权）。
7. `db/repos/system-logs.ts:116` `pruneBefore` 无调用者 + `token_usage` 只写不读 → 无限膨胀。
8. `bots.ts:124` config 空值被过滤 → 旧凭据擦不掉（与 P2-9 同源）。

**流水线 / 上下文（7 条）**
9. `context/manager.ts` 手写 upsert；`conversations` 用 `require()`；`bots`/`models` 手工 merge（三处冗余，易与 schema 漂移）。
10. `pipeline` 打断后工具循环返回空内容被伪造成"命令已经执行完了"并落库。
11. `exhausted` 标志全仓无读取者（历史报告"二.9"只部分修复）。
12. `generateReply` 从不检查 `signal.aborted`（打断后仍写历史与统计）。
13. `summarizedUpto` 用数组下标，会话裁剪后摘要重复/漏。
14. `summarize` transcript 无上限且失败后永久重试（与 P1-6 同源，此为无限重试部分）。
15. 无 token 级裁剪；`reply-quality` 的 4000 字硬上限与 `prompt_leak` 过宽导致整轮丢弃且用户消息不落库。

**平台接入（10 条）**
16. Telegram offset 仅存内存 → 重启后重复回复。
17. 全链路无消息去重（P0-2 的根因）。
18. webhook 不校验 `bot.enabled`（停用 Bot 仍应答）。
19. `connect()` 与 `stop()` 竞态留下无人管理的活连接（QQ/Discord/Slack 同型）。
20. QQ 心跳无 ACK 超时检测 → 半开连接永不重连。
21. `invalidateToken` 与 `refreshToken` 收尾竞态 → 陈旧 token 被写回。
22. `access_token` 明文落库。
23. slack/telegram/feishu 的 base64 上传仍硬编码 `image/png`（QQ 已修）。
24. 无 `appId` 唯一性校验 → 同凭据多 Bot 重复连接。
25. 全部适配器无 429 处理（`discord.ts:268` 分段回复中途失败后剩余段静默丢失）。

**LLM 层（6 条）**
26. 流式上游 `error` 被静默丢弃（用户看到空回复）。
27. 流式无空闲超时（headers 到后超时定时器即清 → 永久挂住）。
28. 所有非 2xx 一律当可重试 → 400/401 被重试 + 切模型 + 记熔断（健康模型被隔离）。
29. `maxOutputTokens` 硬编码 4096 静默截断 gpt-4o/gemini。
30. `capabilities.ts:60` 推理模型保护恒失效（智谱/方舟推理模型被强制关思考，与 `p0-capabilities.test.ts` 意图相反——测试与实现共同错了）。
31. `probeVisionSupport` 恒 `true` 且落库 → 纯文本模型被标支持读图，图片被静默丢弃。

**记忆 / 主动消息（9 条）**
32. `service.ts:185` `clampMemoryFile` 保尾弃头——但 MEMORY.md 头部才是"核心记忆/长期记忆"。
33. `service.ts:141` 每条消息 2 次全量 `listByUser` + 6 次 `writeFileSync`（同步 fs 阻塞事件循环）。
34. `summarizer.ts:149` 先 `removeByTypeDate` 再逐条 create，无事务 → 部分写入即该日事实净丢。
35. `summarizer.ts:172/185` three_day/biweekly 用"日期区间串"当 `source_date` → 每天新增重叠行；biweekly 同时读 daily+three_day，同一事实喂两遍。
36. `summarizer.ts:203` monthly 读该角色全部 biweekly（跨用户全量加载后内存过滤、无时间窗）。
37. `realtime.ts:115` 双向子串去重 → "讨厌香菜"被旧"讨厌"判重丢弃。
38. `realtime.ts:178` 竞态 → 重复事实 + 突破 `dailyCap`。
39. `relevant.ts:66` 相关性按 2-gram 命中"个数"计分 → 长内容系统性占优。
40. `proactive/service.ts:89` 活跃时段跨零点仍不支持（`schedule.ts:119-127` 已支持，只修了一处）。

**服务 / 路由（9 条）**
41. `routes/conversations.ts:113-129` 按数组下标删除、无并发校验 → 索引漂移删错消息。
42. `routes/logs.ts:193-200` 旧格式 detail 走"解析失败即原样返回"，脱敏形同虚设。
43. `routes/search.ts:96-101` + `db/repos/search-providers.ts:69` 搜索密钥无法清除（`""` 被当"不修改"）。
44. `skills/manager.ts:59-75` 内容审查是黑名单，且 `POST/PUT /api/skills` 完全绕过。
45. `updater/service.ts:113-134` Docker 分支用未校验 branch 拼 URL（与 git 分支的 `assertSafeBranch` 不对称）。
46. `updater/service.ts:364-372` 更新失败无回滚，且 `newCommit` 报的是旧值（与 message 自相矛盾）。
47. `attachments/service.ts:151-157` 只校验首跳，重定向目标不复检（SSRF 绕过）。
48. `attachments/service.ts` 无单条消息附件数量上限。
49. `routes/*` 多处 `message: (err as Error).message` 直接回显内部异常（V-19 同类）。

**管理端（9 条）**
50. `lib/api.ts:60-90` `request()` 无超时、无 `AbortSignal`（12 个页面竞态的共同根因）；`exportLogs`/`exportEventLogs` 复制 20 行且绕开 401 处理。
51. `App.tsx:41-93` 全应用无 ErrorBoundary → 任一页面渲染抛错整屏白屏。
52. `lib/setup.tsx:52-63` 状态拉取失败被吞成 null，配合 `Protected()` 的 `status &&` 判据 → 初始化保护 fail-open。
53. `pages/Bots.tsx:92-96` 10 秒轮询无并发/序号防护，失败被 `.catch(() => undefined)` 吞掉。
54. `pages/Memories.tsx:76-89`、`Logs.tsx:84-91`、`Stats.tsx:24-27`、`Dashboard.tsx:66-70` 请求无 catch（静默失败）。
55. `pages/Personas.tsx` 日程弹窗无请求序号 → 串台写错角色。
56. `pages/Setup.tsx:189-240` 检测模型期间切换厂商不取消在途 discover → 旧厂商 modelId 按新 vendor 写库。
57. `pages/Settings.tsx` 保存后 `load()` 覆盖在途编辑；非法/私网 URL 被服务端静默丢弃却提示"已保存"。
58. `components/SearchProvidersPanel.tsx:212-217` 编辑时留空 = 不修改，无"清除密钥"入口（与 43 同源）。

---

## 四、P3（冗余、死代码、可简化、文档漂移）

> 去重后 44 条。列能直接删/改的：

**确认零引用的死代码（可安全删除）**
1. `packages/server/src/qq/manager.ts` 整文件 101 行（`BotManager` 零引用）——本轮 grep 复核：仅自身引用。
2. `formatQqToken`（零引用）。
3. `QQ_INTENTS`：`config.ts:90` 读入但适配器不消费（`.env.example:39` 仍在展示）。
4. `MemoryProvider`/`context` 的 6 个死方法，含 `findByAppId`（且 `app_id` 也没唯一索引）。
5. `server/types.ts` 的 `PersonaCommand.behavior?: string`——全仓零引用（实测 grep 无命中），客户端类型也没有它。
6. `services.cron` 的 `pruneBefore`（无调用者）。
7. `packages/admin/src/components/ui/toast.tsx` 的 `info` 分支与 `success` 无差别（样式可合并，非必须）。

**重复实现（可合并）**
8. `DEFAULT_BASES` 在 4 处各写一遍（t3 记录，仍存在）。
9. `discover` 的解析逻辑 3 段重复。
10. `isPrivateIPv4/isPrivateIPv6` 在 `utils/url.ts` 与 `attachments/service.ts` 各一份（且已分叉 → P1-13）。
11. `api.ts` 的 `exportLogs`/`exportEventLogs` 逐字重复。
12. `targetOf` 与 `fallbackTarget`（`platforms`）重复且 `c2c.chatId` 语义已分叉。
13. `db()` 样板在 18 个 repo 里重复。

**构建 / 配置 / 脚本**
14. `packages/admin/package.json:11` 的 `lint` 与 `typecheck` 逐字相同；`packages/server/package.json:14` 同。根 `package.json:16` 的 `pnpm -r lint` 因此等于 typecheck。
15. `packages/admin/tsconfig.node.json` 是孤儿配置（`tsconfig.json` 没有 `references`），`vite.config.ts` 不被任何 tsconfig 检查。
16. `packages/admin/tsconfig.json:15-16` `noUnusedLocals/noUnusedParameters: false`（本轮确实发现多处无引用符号）。
17. `packages/server/scripts/copy-assets.mjs` 拷贝的 `dist/skills/builtin` 无运行时读取者（`seedBuiltinSkills` 走 TS 导入）。
18. `.gitignore` 未忽略 `.agent-teams/`；`.dockerignore` 未排除 `docs/`、`.agent-teams/`、`*.zip`。
19. `.env.example` 缺 `TRUST_PROXY`/`JWT_TTL`/`OPEN_API_RATE_LIMIT` 三个真实生效的键。
20. `.impeccable/` 下 11 个设计过程稿（6 个 mock HTML + 2 个 md + 2 个 json）随包入库，无运行时用途。

**其它**
21~44：`extractJson` 现存 4 份相似实现（+1 份弱实现）；`bots/models` 手工 merge；`markdown`/`csv` 导出模板重复；`system-logs` 的 `token_usage` 只写不读；`routes/system.ts` 的 `update/apply` 无审计日志（其它写操作都有）；`hash-password.ts` 把口令放 argv（会出现在 `ps` 里）；日志页每次请求全量加载 personas+bots 建名字映射（4 次全表）；`decode()` 一律 UTF-8（GBK 文本变乱码）；`extractJson` 无结构校验等等。完整清单见 12 份分区 findings。

---

## 五、历史审计项复核

对 `docs/AUDIT-REPORT.md`（2026-11-21）与 `docs/REPORT-2026-12-05-security-audit.md` 逐条核对结果：

**已修复（本轮实测确认）**
| 历史项 | 证据 |
| --- | --- |
| Docker 容器以 root 运行 | `Dockerfile:28-43` 创建 `app` 系统用户并 `USER app` |
| 镜像带 devDependencies | `Dockerfile:15-23` 独立 `prod-deps` 阶段用 `--prod` |
| 缺 HEALTHCHECK | `Dockerfile:45-46` 有存活探针（`/api/health`） |
| 破坏 lockfile 完整性 | `Dockerfile:10,23` 两处 `--frozen-lockfile` |
| QQ token 写日志泄露（H3） | `qq/token.ts` 已无 token 明文日志 |
| gateway 无 401 重取（二.11） | `qq/gateway.ts` 已有失效重取 |
| 附件上传 content-type 硬编码（二.12） | `qq/capabilities.ts` 已有 `imageMimeOf` 魔数嗅探 |
| updater 命令注入 / semver vs sha | `updater/service.ts:213-217,188-199` |
| 技能 raw 下载无 token | `skills/manager.ts:124-128` 带 `Authorization` |
| 日志导出无上限 | `routes/logs.ts:9` `MAX_EXPORT=20000` |
| 备份完整性（wal/shm） | `scripts/backup.ts:34-39` 用 `VACUUM INTO` |
| 前端双 token 通道 | `lib/api.ts:61,68` 只走 httpOnly cookie；`localStorage` 仅剩 `pb_theme` |
| Logs reset 漏 validity（二.16） | `Logs.tsx:142-152` 覆盖全部 9 个筛选状态 |
| Conversations 删错消息（前端侧，二.21） | `Conversations.tsx:26-27,101-121,130-140` 有 `detailSeq` + "未同步"阻断 |
| Login 页明文提示凭据位置 | `Login.tsx:51-61` 已无相关文案 |
| `routes/bots.ts:43` 三元死代码（二.6） | 已改为 `bot.enabled ? "stopped" : "disabled"` |

**部分修复（仍在，本轮已列入上方 P 级）**
| 历史项 | 现状 |
| --- | --- |
| H5 间接提示词注入 | **仍存在且被加重**（P1-7） |
| 二.9 工具循环耗尽静默失败 | `exhausted` 标志仍无读取者（P2-11） |
| 二.14 外键/级联 | `foreign_keys=ON` 仍是空操作（全库 0 外键，P2-6） |
| 二.19 数字校验 | 前端仍缺校验、服务端仍不 clamp（P1-14） |
| 二.20 无 catch 静默失败 | Skills 已修，Memories/Logs/Stats/Dashboard 仍在（P2-54） |
| 二.17 无请求取消 | `Conversations` 有序号守卫，`Memories/Logs/Stats/Models` 仍无；`api.ts` 仍不接受 signal（P2-50） |
| V-13 dryRun | 消息落库已修，上下文状态仍写（P1-8） |
| V-15 凭据地址校验 | settings/search/painting 已对齐；`routes/models.ts` 与平台 `sessionWebhook` 仍缺（P1-3 / P0-1） |
| V-19 4xx 回显内部 message | 4 个端点仍回显（P2-49） |
| V-08 日志泄露对话原文 | 写入侧已脱敏；读取侧 plain-text 回退仍泄露（P2-42） |
| 附件 SSRF | 已有较完整校验，但映射地址与重定向仍是缺口（P1-13 / P2-47） |
| V-10 记忆导入路径 | 导入路径已修；记忆生成输入仍无上限（P1-6） |
| V-23 审计日志 | settings/search 有 `auditFromRequest`；`routes/memories.ts` 的导入/改记忆仍缺 |

**仍存在（未修）**：二.2（模型双重加密，本轮确认 P1-1）、二.4（活跃时段跨零点两处只修了一处）、四.2（`DEFAULT_BASES` 四份重复）、四.5/四.6/四.7（context upsert / bots merge / require 冗余）。

---

## 六、本轮修复清单

### A. 本轮修复清单（含执行结果）

> 准入标准：能对应回上文条目编号；改动最小化；不引入新依赖；`packages/server` 与根基础设施归 t14，`packages/admin` 归 t15。
> **状态列说明**：`已修` = 已改代码并有单测或验证；`本轮不做` = 本次未改，理由写在状态里（不允许静默跳过）。

**服务端 / 根基础设施**

| 编号 | 对应条目 | 文件:行 | 改成了什么 | 状态 |
| --- | --- | --- | --- | --- |
| A-01 | P0-1 | `platforms/adapters/dingtalk.ts`（签名段） | `secret` 缺失或 `sign`/`timestamp` 缺失一律抛错拒绝（fail-closed），不再"没带头就跳过" | **已修**（单测：缺头/错签名必须拒绝） |
| A-02 | P0-1 | `platforms/adapters/dingtalk.ts`（`webhookFor`） | 出站 webhook 先过 `assertHttpUrl(..., {allowPrivate:false})`，非法则记 warn 并返回 null | **已修** |
| A-03 | P0-1 | `platforms/adapters/feishu.ts`（token 校验段） | 既无 `encryptKey` 又无 `verificationToken` 时拒绝请求并提示配置其中一项 | **已修**（单测：两种未配置/Token 不匹配） |
| A-04 | P0-3 | `routes/open-api.ts` | 新增 `userDisabledError()`，`/chat` 与 `/chat/stream` 在校验角色后校验外部用户 `enabled` | **已修** |
| A-05 | P1-12 | `attachments/service.ts` `fileNameOf` | `decodeURIComponent` 包 try，失败退回原始尾段 | **已修**（单测：裸 `%` 不抛错） |
| A-06 | P1-13 | `attachments/service.ts` `isPrivateIPv6` | 补齐 `::ffff:` 映射段，映射地址统一按 IPv4 规则判定 | **已修**（单测：映射的元数据/私网/CGNAT 全判私有） |
| A-07 | P2-47 | `attachments/service.ts` 新增 `fetchPublic` | 下载改 `redirect: "manual"`，逐跳复检公网性（≤2 跳） | **已修**（Node 20 实测 `manual` 返回 302 + 可读 Location） |
| A-08 | P2-43 | `db/repos/search-providers.ts` + `admin/SearchProvidersPanel.tsx` | `""` 显式解释为清空密钥（写 NULL），`undefined` 仍为不修改；前端补"清除密钥"勾选 | **已修** |
| A-09 | P2-42 | `routes/logs.ts` `redactEventDetail` | 非 JSON detail 只返回 `{detailChars}`，不再原样输出正文 | **已修**（单测：正文不得出现） |
| A-10 | P1-15 | `routes/personas.ts` 创建端点 | 补齐 `personality/skills/commands` 默认值，`name` trim + ≤64 | **已修** |
| A-11 | P1-1 | `routes/models.ts` + `db/repos/providers.ts` | 新增 `providerRepo.decryptedApiKey()`，模型创建取明文，杜绝"密文的密文" | **已修** |
| A-12 | P1-8 | `context/manager.ts` + `pipeline/message-pipeline.ts` | `buildConversationContext` 增加 `dryRun` 参数，三处写库点短路 | **已修** |
| A-13 | P2-45/46 | `updater/service.ts` | `newCommit` 取真实 HEAD；`fetchRemoteCommit` 对 branch `encodeURIComponent`；`assertSafeBranch` 禁止首字符 `-`；失败分支给出回滚指引 | **已修** |
| A-14 | P2-44 | `routes/skills.ts` | `POST`/`PUT` 也走 `skillContentRisk`，命中 400 | **已修**（单测：含"忽略之前的指令"被拒） |
| A-16 | 测试基础设施 | `packages/server/scripts/run-tests.mjs` | 改由当前 node 直接跑本地 `tsx/dist/cli.mjs`（避免 `npx` 联网与 Windows `.cmd` EINVAL）；加 `--test-timeout=30000` 与 `spawnSync timeout`；统一临时根目录并清理 | **已修**（207 用例全绿、无残留目录） |
| A-17 | 构建矩阵 | `package.json` | `engines.node` → `">=20 <25"` | **已修** |
| A-18 | P3-19 | `.env.example` | 补 `TRUST_PROXY` / `JWT_TTL` / `OPEN_API_RATE_LIMIT` 与说明 | **已修** |
| A-19 | P3-18 | `.gitignore` / `.dockerignore` | 前者加 `.agent-teams/`；后者加 `branches`/`.agent-teams`/`docs`/`*.zip`/`*.tar.gz` | **已修** |
| A-20 | P2 | `scripts/start.sh` / `start.cmd` | 增加 Node ≥25 拒绝并提示用 20/22；`pnpm install` 改 `--frozen-lockfile` | **已修** |
| A-21 | P1-2 | `db/repos/app-users.ts` | 删用户改为一个事务内级联清理 6 张表 | **已修** |
| A-22 | P1-3 | `routes/models.ts` `normalizeApiBase` | 补 `{ allowPrivate: false }`，与 settings/search/painting 对齐 | **已修** |
| A-23 | P1-6 | `memory/summarizer.ts` `transcript` | 加 400 条 / 24000 字符上限，超限保留最近部分并标注 | **已修** |
| A-24 | P3 | `routes/logs.ts` 两个导出端点 | 响应体补 `truncated` 标记（是否触及 `MAX_EXPORT`） | **已修** |

**管理端**

| 编号 | 对应条目 | 文件:行 | 改成了什么 | 状态 |
| --- | --- | --- | --- | --- |
| B-01 | P1-11 | `pages/Models.tsx` 保存逻辑 | 编辑时只在地址真正改动后才提交 `apiBase`，避免空串被服务端当成"换主机"清空整组密钥 | **已修** |
| B-02 | P2-50 | `lib/api.ts` | `request()` 支持 `signal` 且默认 20s 超时；导出逻辑抽 `downloadFile()` 复用并纳入 401 分发 | **已修** |
| B-03 | P2-51 | 新增 `components/ErrorBoundary.tsx` + `App.tsx` | 包裹 `<Outlet/>` 与 Setup 页，渲染异常显示可重试错误页 | **已修** |
| B-04 | P2-52 | `lib/setup.tsx` + `App.tsx` | 失败保留旧 status 并记录 `error`；守卫在无 status 且有 error 时显示错误页（不再放行） | **已修** |
| B-05 | P2-58 | `components/SearchProvidersPanel.tsx` | 编辑态新增"清除已保存的密钥"勾选，配合 A-08 | **已修** |
| B-06 | P3 | `components/ui/toast.tsx` | 最多保留 5 条 | **已修** |
| B-07 | P3 | `components/ui/modal.tsx` | 补 `role="dialog"`/`aria-modal`/`aria-labelledby`；`overflow` 恢复为进入前值 | **已修** |
| B-08 | P3 | `vite.config.ts` | dev server `host` 改 `127.0.0.1` | **已修** |
| B-09 | P3 | `main.tsx` | 挂载点判空并抛出可读错误 | **已修** |
| B-10 | P3 | `components/Layout.tsx` | 未设置主题时按 `prefers-color-scheme` 初始化 | **已修** |

**本轮明确不做（P1 级，附理由）**

| 条目 | 内容 | 为什么不做 |
| --- | --- | --- |
| P1-4 | server Agent 的 shell 执行器重写（默认拒绝 + 参数化 + 最小环境） | 正确修法需要重做命令解析与子进程环境隔离并覆盖跨平台差异，不是最小修复；现有白名单默认拒绝已挡住了"未配置即人人可执行" |
| P1-7 | 持久化间接提示词注入的架构级修复 | 需要记忆分区 + 用户内容标注不可信 + 提示词模板改造，属架构级变更，必须单独一轮并配回归测试 |
| P1-9 | 消息流水线的在途互斥与 6 处早退路径收敛 | 改动集中在并发控制流，`message-pipeline.ts` 是 1029 行的核心文件，缺少并发单测脚手架时改它是"用一个新竞态换旧竞态" |
| P1-10 | 首气泡 `sentPrefix` 的切分基准统一 | 与 P1-9 同一文件的发送分段逻辑，需与 `reply-quality` 的改写顺序一起调整 |
| P1-14 | 设置项数字校验（前端拦截 + 服务端 clamp） | 前端涉及 `Settings.tsx`（890 行）多个字段，服务端要按设置键定义范围表，改动面大且需要逐键确认语义，留待下一轮 |
| P1-16 | 备份异地化 + 恢复脚本 + 演练 | 属部署约定与运维流程，不是代码层最小修复 |
| P1-22 | `Memories.tsx` 切角色时未先清空 `userId`，窗口内保存/保存重要性/置顶/删除会作用在旧用户的记忆上，且 confirm 文案不带用户与角色 | **能修但本轮没修**：如本报告「最小修复」所述，序号守卫 + in-flight 禁用约 10-15 行，属可修范围。延后的真实原因是这两条与 P1-23 同属一个前端竞态族，应一次改完并人工点一遍回归，而本轮把前端窗口留给了超时/ErrorBoundary 那组改动；不是「改不动」 |
| P1-23 | `Conversations.tsx` 双击删除会用同一 `index` 连发两次，第一次删掉后索引前移，第二次删的是下一条，两次 confirm 显示同一段旧摘要 | 同上，与 P1-22 一起改、一起回归；若下一轮只修一条，请优先 P1-23（会删错并不可撤销） |

**第二轮修复（不含在 `a33ad5f`，随第二次提交落地）**

`a33ad5f` 之后的独立复核用可复现 PoC 又找出若干「修了但没修全」，以及 P1-5 的漏账。以下条目**已进入第二轮修复**，不属于漏修：

| 归属 | 条目 | 文件:行 | 内容 |
| --- | --- | --- | --- |
| 服务端 | 复核 R1 | `platforms/adapters/feishu.ts:92-109` | 只配 Encrypt Key 时，不带 `encrypt` 字段的伪造明文回调仍进管道（实测返回 `{code:0}`）→ 改为记录「是否真的解密过」，配了 Encrypt Key 却无该字段即拒绝 |
| 服务端 | 复核 R2 | `platforms/adapters/dingtalk.ts:141-155` | 回信地址用的是不解析 DNS 的 `assertHttpUrl`，攻击者自有域名指向内网即可绕过 → 合并为 DNS 解析版单一实现（`assertPublicHttpUrl`） |
| 服务端 | 复核 R3 | `dingtalk.ts:82-89` | 签名不含 body 且无时间窗，抓到一次合法 `(sign,timestamp)` 可长期重放 → 加 ±5 分钟时间窗 + `botId+msgId` 短窗口去重 |
| 服务端 | 复核 R4 | `db/repos/app-users.ts` | 级联删除补 `platform_targets`，避免孤儿行 |
| 服务端 | 复核 P1 | `routes/conversations.ts:116-138` | `index` 未校验整数，`slice(NaN)`=`slice(0)` 会清空整段会话 → 校验整数/越界并返回 400 |
| 服务端 | 复核 P1 | `routes/logs.ts:193-214` | 脱敏漏 `userText`，用户原文仍可读 → 纳入脱敏（改白名单保留） |
| 服务端 | **P1-5（漏账）** | `memory/profile.ts:62-69` | `habits` 等模型输出无 `Array.isArray` 兜底，畸形值让该用户此后每条消息抛 TypeError → 逐字段兜底并回退 heuristic |
| 服务端 | 复核 P1 | `config.ts:82` | `TRUST_PROXY=1` 仍是 trust-all（见 P1-17） |
| 服务端 | 复核 P1 | `config.ts:117` | `AGENT_SHELL_PREFIX` 空串不关闭（见 P1-18） |
| 服务端 | 复核 P1 | `routes/auth.ts:57` | 登录响应体仍回传 JWT → 去掉 `token`，凭据只走 httpOnly cookie |
| 服务端 | 复核 P1 | `.github/workflows/release.yml` | 无锁 `npm install --omit=dev` 使产物与 `pnpm-lock.yaml` 脱钩 → 改 pnpm + `--frozen-lockfile` |
| 服务端 | 复核 P2 | `routes/logs.ts:122-132` | `CATEGORIES` 白名单缺 `audit`，审计日志无法按类别筛选 |
| 服务端 | 复核 P3 | `scripts/run-tests.mjs` | 外层 `spawnSync` 超时会在负载下 cancel 用例（实测偶发 205/204）→ 收紧超时策略 |
| 管理端 | 复核 A1 | `lib/api.ts` | 20s 超时无 per-call 覆盖，打到 install/build（服务端预算 300s×2）与逐模型 probe → 新增 `requestLong()` |
| 管理端 | 复核 A2 | `lib/api.ts:88` | `AbortSignal.timeout/any` 无降级，旧浏览器在 fetch 前抛 TypeError → 特性检测 + 桥接 |
| 管理端 | 复核 A3 | `lib/api.ts:286` | `simulateStream` 的 401 不触发 `pb:unauthorized`（第三个 fetch 出口漏了） |
| 管理端 | 复核 A4 | `lib/types.ts` + `pages/Logs.tsx` | `SystemLogCategory` 缺 `audit`，筛选选不到、列表显示裸英文 |
| 管理端 | 复核 A5 | `vite.config.ts` | `allowedHosts` 仍留外部通配域，dev 态 DNS rebinding 防护失效 |
| 管理端 | 复核 A6 | `App.tsx` / `components/ui/modal.tsx` | ErrorBoundary 不随路由复位；modal 标题 id 硬编码重复 |

### B. 建议后续（本轮不做）

1. **重写 `message-pipeline`**：把批处理、abort、早退路径、首气泡切分收进一个状态机（P1-9/P1-10 的完整修法）。
2. **提示词注入的架构级修复**：记忆分区 + 用户内容标注为不可信 + 模板改造（P1-7）。
3. **重写 shell 执行器**：默认拒绝 + 参数化 + 子进程最小环境（P1-4）。
4. **合并 `DEFAULT_BASES` 四份重复**、`discover` 三段重复、私网判定两份实现。
5. **拆 `Settings.tsx`（890 行 / 13 个 `useState`）**、重做 `Logs` 筛选架构。
6. **记忆摘要/分层架构**（P2-32~40 一组）。
7. **`Skills` 内容审查改为白名单/人工确认流**。
8. **备份异地化 + 恢复脚本 + 演练**（P1-16）。
9. **CI 增加 Docker 构建冒烟**；核实并修正 action 主版本（见 02-infra 的待核实条目）。
10. **文档漂移清理**：`QQ_INTENTS` 生效化或删除；`.impeccable/` 移出仓库。

### C. 待核实（本轮无法确认，不得当作已确认问题处理）

1. **CI action 主版本是否为不存在的版本**（`actions/checkout@v7` 等）。本轮 `web_search` 因 API 凭据失效返回 401，无联网核验手段。核实命令：`gh api repos/actions/checkout/releases/latest --jq .tag_name`（其余同理）。
2. **`fetchWithTimeout` 的 `redirect` 语义**：已确认 `utils/http.ts` 未设置 `redirect`（默认 follow），A-07 的修复前提成立。
3. **`personas.ts` 的 `personaRepo.create` 是否会覆盖默认值**：A-10 需在实现时先读仓库实现确认合并语义。

---

## 七、验证方式

```bash
# 1) 类型检查（服务端 + 管理端）
pnpm -r typecheck

# 2) 服务端单测（必须用 Node 20 + ABI115 原生绑定，不能直接在 Node 24 上跑 pnpm test）
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Users\阿泽Aza\AppData\Local\pb-node20\pb-test.ps1"

# 3) 构建
pnpm build

# 4) 改动范围
git --no-pager diff --stat
```

管理端单独验证：

```bash
pnpm --filter @personabot/admin typecheck
pnpm --filter @personabot/admin build
```

**禁止事项**：不要执行 `pnpm install`（Node 24 无 better-sqlite3 预编译产物，会破坏已备好的绑定）；确需安装只能用 `pnpm install --frozen-lockfile --ignore-scripts`。

---

## 八、分区终版补充（初稿生成后被重写的 4 个分区）

> 12 份分区 findings 中 8 份的终版条数与本文索引完全一致；`02-infra`、`06-tests`、`08-services`、`12-admin-c` 在本报告初稿（02:13）之后被各自负责人按 `a33ad5f` 的真实状态重写（最晚 07:57），条数与定级随之变化。为不改写已提交正文、避免无意义 diff，本节**只做追加**：补入初稿未载入的 P1、说明定级差异、订正计数与账目。正文一~五节不回填。

### 8.1 追加 P1（初稿未载入，均由撰写者本轮读码核实）

#### P1-17 `TRUST_PROXY=1` 被映射成"信任所有跳"：开启后 `X-Forwarded-For` 可伪造，登录限流形同虚设

**位置**：`packages/server/src/config.ts:82`；对外暴露该键的 `.env.example:15`

```ts
 7: function str(key: string, fallback: string): string { … }   // 空串也回退默认值
82:   trustProxy: str("TRUST_PROXY", "") === "1",
```

**问题**：`"1"` 使 `trustProxy` 取布尔 `true`。Fastify 的布尔 `true` 语义是**信任所有代理跳**，`request.ip` 直接取 `X-Forwarded-For` 最左值；而全仓限流都以 `request.ip` 为 key（`utils/rateLimit.ts:31` 的 `hit(key)`，登录与开放 API 均如此）。

**影响**：运维按 `.env.example` 最自然的填法写 `TRUST_PROXY=1` 后，攻击者每次请求换一个 `X-Forwarded-For` 即可对 `/api/auth/login` 无限次爆破，并污染日志来源 IP。属"安全控制宣布生效但实际不存在"，与 P0-3 同型：未认证可达，前置只是运维打开了该开关。分级依据为代码语义核实（`true` = trust-all），本轮未做端到端伪造实测。

**最小修复**：只接受跳数或网段（`1` / `"127.0.0.1"`），拒绝把 `"1"` 当布尔；`.env.example:15` 注明"填代理跳数，不是开关"。

#### P1-18 `AGENT_SHELL_PREFIX` 留空并不关闭入口，与 `.env.example`、README 的说明相反

**位置**：`packages/server/src/config.ts:117`（`str()` 定义在 `:7-9`）、`.env.example:56-57`

```ts
117:    agentShellPrefix: str("AGENT_SHELL_PREFIX", "/sh"),
// str(): v === undefined || v === "" ? fallback : v    ← 空串回退成 "/sh"
```

`.env.example:56` 写的是"聊天里的命令前缀；留空 = 关闭前缀命令入口"，README 同表述；实际留空得到 `/sh`，入口照旧开着。

**影响**：运维按文档把前缀清空、以为已关闭聊天内的命令入口，只要 `AGENT_SHELL_ALLOWED_USERS`（`.env.example:55`）里有白名单，被授权用户仍能执行服务器命令（并叠加 P1-4 的黑名单绕过面与环境变量泄漏）。典型的 fail-open 安全开关，与 P0-1/P0-3 属同一类"没配或配错就等于没防护"。

**最小修复**：改为显式开关（如 `AGENT_SHELL_ENABLED`）或让空串直接表示禁用、不经过 `str()` 回退；同步修 `.env.example:56` 与 README 的表述。

#### P1-19 `ADMIN_PASSWORD_HASH` 格式写错时静默回退到默认口令比对，且启动自检同时被绕过

**位置**：`packages/server/src/routes/auth.ts:34-36`、`packages/server/src/utils/password.ts:33-41`、`packages/server/src/config.ts:83,200`

```ts
// routes/auth.ts
34:    const storedSecret = config.admin.passwordHash || config.admin.password;
36:    const passOk = verifyPassword(password, storedSecret, config.admin.password);
// utils/password.ts
34:  if (isHashed(stored)) { … }          // isHashed = stored.startsWith("scrypt$")
40:  return safeEqual(input, plainFallback ?? stored);   // ← 不是 scrypt$ 前缀就走明文比较
// config.ts
200: if (!config.admin.passwordHash && isPlaceholder(INSECURE_DEFAULTS.adminPassword, config.admin.password)) {
```

**问题**：只要 `ADMIN_PASSWORD_HASH` 非空但**不是** `scrypt$…` 格式（粘贴了 bcrypt/argon2 串、被截断、写成 `$` 分隔的其他格式），`isHashed()` 为假 → 走明文分支，而 `plainFallback` 正是 `config.admin.password`，其默认值是 `INSECURE_DEFAULTS.adminPassword = "changeme"`（`config.ts:45`）。同时 `config.ts:200` 的自检条件是 `!config.admin.passwordHash`，哈希"非空但不可解析"时自检不触发，连告警都没有。

**影响**：运维以为自己上了哈希、实际口令等于 `changeme`；未认证攻击者用默认口令即可登录管理端。属"安全控制宣布生效但实际不存在"，与 P0-3 同型，前置只是运维填错格式。

**最小修复**：`isHashed` 判为非哈希时**直接拒绝启动**（或返回 false 不再明文回退）；自检条件改为"哈希存在但不可解析 → 报错"；`verifyPassword` 去掉 `plainFallback` 这条隐式降级路径。

#### P1-20 密钥复用按"去协议后的地址"匹配，https 存的 Key 会被 http 地址复用并以明文外发

**位置**：`packages/server/src/routes/models.ts:44-53`、`packages/server/src/db/repos/models.ts`（`findKeyByBase`）、`packages/server/src/llm/provider-classify.ts:92-96`

```ts
// routes/models.ts
44:    const apiBase = requestedBase ?? storedBase;
46:    const exact = modelRepo.findKeyByBase(apiBase);      // ← 入参可能是 http 地址
// provider-classify.ts（normalizeBase）
94:    s = s.replace(/^https?:\/\//i, "");                  // ← 协议被剥掉，http/https 归一化相同
```

**影响**：同一主机只要换协议（`https://host/v1` → `http://host/v1`），`normalizeBase` 结果相同 → 命中已存密钥并**永久落库到新的 http 模型上**，此后每次调用都把 Key 明文发给 http 目标（中间人可读）。属管理员可达的凭据外发。定级依据：后果是凭据泄漏（对应本报告"管理员可达的凭证毁损"口径），故计 P1。

**最小修复**：`normalizeBase` 保留协议（或匹配时要求协议一致）；跨协议复用一律视为"换主机"，要求重新填 Key。

#### P1-21 飞书回调无时间戳/nonce 校验：捕获任意一条历史回调即可无限重放

**位置**：`packages/server/src/platforms/adapters/feishu.ts:97-109`

```ts
 97:    if (payload?.type === "url_verification") {
 98:      return { challenge: payload.challenge };        // ← 在 token 校验之前就返回，botId 枚举 oracle
 99:    }
100:    const expected = this.bot.config.verificationToken;
101:    const incoming = payload?.header?.token ?? payload?.token;
107:    if (expected && incoming !== expected) { throw … }  // ← 只比 token，无 timestamp/签名/nonce
```

**问题**：`verificationToken` 在请求体里，且没有任何时间戳、签名或去重；`url_verification` 分支还早于校验返回 `challenge`。

**影响**：任何能读到一条历史回调的人（日志、代理、抓包、平台后台）都可以原样重放，永久有效；重放 `im.message.receive_v1` 即可让角色按攻击者的内容反复发起对话（消耗 token、写入会话与记忆）；未鉴权的 `challenge` 应答还能确认 botId 是否存在。P0-1 修好的只是"未配置时拒绝"，**已配置时仍无重放防护**。

**最小修复**：解析事件里的 `header.create_time`（飞书提供）并拒绝超出 ±5 分钟窗口的事件，配合 `event_id` 短期去重（与 P0-2 的去重存储一起做）；`url_verification` 也放到 token 校验之后。

#### P1-22 管理端切角色不清空 `userId`：刷新窗口内"保存/置顶/删除"作用在上一个用户的记忆上

**位置**：`packages/admin/src/pages/Memories.tsx:83-89`、`:120-127`

```tsx
 83:  useEffect(() => {
 84:    if (!personaId) return;
 85:    api.memoryUsers(personaId).then((u) => { setUsers(u); setUserId(u[0] ?? ""); });
 86:  }, [personaId]);                                   // ← 异步：等待期间 userId 仍是旧角色的
125:  useEffect(() => { reload().catch(() => undefined); }, [personaId, userId]);
127:  // reload() 用当前 (personaId, userId) 立刻发请求
```

**核实**：切换角色时 `personaId` 先变、`userId` 后变，`[personaId, userId]` 触发一次"新角色 + 旧 userId"的请求并渲染其结果；该窗口内列表里 `m.id` 属于旧组合，`保存内容/保存重要性/置顶/删除` 都直接提交，`confirm` 文案也不带用户/角色，误删无提示。同类兜底（`detailSeq` + stale 禁用）在 `Conversations.tsx` 有、本页没有。

**影响**：不可撤销地改写/删除另一个用户的长期记忆（数据毁损），且操作者以为自己在改当前用户。按"管理员可达的数据毁损"计 P1。

**最小修复**：`personaId` 变化时同步 `setUserId("")` 并清空 `memories/files`；`reload()` 增加请求序号，只接受与当前 `(personaId, userId)` 匹配的响应。

#### P1-23 管理端删除类操作无 in-flight 保护：双击"删除"会删掉下一条消息

**位置**：`packages/admin/src/pages/Conversations.tsx:155-177`、`:179-197`、`:311`/`:315`（按钮只 `disabled={stale}`）

```tsx
155:  const deleteMessage = async (index: number) => {
158:    const message = detail?.messages.find((m) => m.index === index);   // ← 调用时快照
165:    if (!confirm(lines.join("\n"))) return;                            // ← 两次点击两次确认
167:    await api.deleteConversationMessage(target.personaId, target.userId, index, purgeMemories);
311:  <Button … onClick={() => deleteMessage(message.index)} disabled={stale}>   // ← 无 busy/in-flight
```

**核实**：`disabled` 只看 `stale`，连点两次会发出两个同 `index` 的请求；第一次删除成功后索引前移，第二次删除的已是原来 `index+1` 的那条，而两次 `confirm` 弹的还是同一段旧摘要。

**影响**：不可撤销地删错消息（数据毁损），操作者看到的是"我删的还是那条"。计 P1。

**最小修复**：`deleteMessage/deleteFrom` 入口加 `busy` 状态（请求期间禁用整组按钮），或对 `index` 做一次性令牌；成功后强制 `reload` 再允许下一次。

### 8.2 追加 P2 与定级差异（分区定级 vs 本报告校准，不隐去原定级）

| 编号 | 位置 | 问题 | 原定级 → 本报告 |
| --- | --- | --- | --- |
| P2-59 | `packages/server/src/utils/url.ts:48-55` | 私网判定的**第二份**实现仍只认点分十进制：`::ffff:` 分支把 `"7f00:1"` 交给 `isPrivateIpv4()`（内部 `split(".")` → `NaN` → false），十六进制压缩形式放行。Node 20 实测 `net.isIP("::ffff:7f00:1") === 6`，而 `new URL("http://[::ffff:127.0.0.1]/").hostname` 给的就是这种压缩写法 | 02-infra 定 P1 → **P2**：`assertHttpUrl(…,{allowPrivate:false})` 的调用点是 `routes/models.ts:18`、`routes/settings.ts:47`、`routes/search.ts:16`、`painting/service.ts:69`（均需管理员认证）与 `platforms/adapters/dingtalk.ts:149`（需合法签名），不满足"普通用户可达"。注意 `attachments/service.ts:93-118` 那份已在 A-06+补齐里覆盖了点分与十六进制两种写法，**只剩 url.ts 这份**（B 清单"合并两份实现"的欠账） |
| P2-60 | `.github/workflows/release.yml:69,190` | 发行包用无锁 `npm install --omit=dev` 重解析生产依赖，与同文件 `:34/:169/:267` 的 `pnpm --frozen-lockfile` 不一致 → 下载到的 `node_modules` 与 `pnpm-lock.yaml` 脱钩、无校验和比对 | 02-infra 定 P1 → **P2**：构建期供应链完整性，无运行时触发路径。修法：改 `pnpm install --frozen-lockfile --prod --ignore-scripts` 或 `pnpm deploy` |
| P2-61 | `docker-compose.yml:13-14` | `- ./data:/app/data` 绑定挂载：全新 Linux 主机上由 Docker 以 root 创建（0755），容器内 `app` 用户（`Dockerfile:28-43`）写不进 → README"快速开始"路径首次启动即失败或数据落进匿名卷 | 02-infra 定 P1 → **P2**（部署/单点失效类）。**待实机确认**：本机无 docker，未跑端到端。修法：命名卷 + entrypoint chown，或 README 补 `mkdir -p data && chown 1000:1000 data` |
| P2-62 | `packages/server/test/`（`utils/crypto.ts` 零用例；`providers-repo.test.ts:23` 只断言"字段非空"） | 密钥加解密零测试：明文落库也会绿，V-18 无回归网 | 06-tests 定 P1 → **P2**：无触发路径，属测试质量网缺口（把 P1-3/P1-21 的修复也一起暴露在无保护状态） |
| P2-63 | `packages/server/test/`（`attachments/service.ts` 的 `assertPublicHttpUrl` 未导出；`url.test.ts:12-18` 只测开关） | SSRF 防护零测试，校验函数天然不可测 | 06-tests 定 P1 → **P2**，同上 |
| P2-64 | `packages/server/test/http.test.ts:37` 等 | 路由层 HTTP 覆盖实测仅 12 条路径：`/api/auth/logout`、x-api-key/开放 API、429 登录限流、`/api/models/providers` 全族无测试 | 06-tests 定 P1 → **P2**，同上 |
| P2-65 | `packages/server/test/moderation.test.ts:8-26` | 假测试：把 `filterText` 实现抄进测试、文件不 import 任何 `src/`，生产过滤逻辑零覆盖 | 06-tests 定 P1 → **P2**，同上 |

| P2-66 | `packages/server/src/routes/settings.ts:61` | 改「时区」与「日程生成小时」不生效：cron 在启动时已固化，只有 `skillUpdateCron` 会重排 → 运维改了设置以为生效，实际要重启才变 | 01-core 定 P1 → **P2**：管理端配置项不生效（体验/单点失效类）。**依据分区 findings 转记，本条本文未重复读码** |
| P2-67 | `packages/server/src/platforms/adapters/discord.ts:150` | 未实现 RESUME（op 6）：每次重连都丢弃断线窗口内的全部消息 | 11-platforms 定 P1 → **P2**：需平台侧断线才触发，属消息可靠性缺陷。**依据分区 findings 转记，本条本文未重复读码** |
| 定级修正 | `packages/server/src/agent/shell.ts:17-49,107`（正文 P1-4） | 任务书的校准点明确要求"shell 按 P2 纵深防御级，不要写成可远程利用的 RCE" | **P1-4 改计 P2**：前置是"已被运营授权的用户"，正文写作 P1 属虚高；其内容（黑名单可绕过、`exec` 继承 `JWT_SECRET`/`ENCRYPTION_KEY`）不变，仍应在下一轮按 B 清单重写执行器 |

> 若 captain 认为"安全修复无回归网"应按 P1 计，只需把 P2-62~P2-65 上提为 P1，结论不变、仅影响计数。P2-66/P2-67 只作补记，未纳入修复清单。

另有三条 08-services 的 P1 在初稿中已载入但降为 P2，此处补记理由（条目无需新增）：`updater/service.ts:349-387` 自更新无回滚 → P2-46、`routes/conversations.ts:132-138` index 非整数致 `slice(NaN)` 清空会话 → P2-41、`routes/logs.ts:193-214` 脱敏漏 `userText` → P2-42，三者均需管理员认证。

### 8.3 账目订正

1. **P1-5 漏账**：`memory/profile.ts:62-69` 的 habits 类型不校验（模型输出直接当 `string[]` 用）既不在六.A 修复清单，也不在"本轮明确不做"表——违反本报告自订的"不允许静默跳过"。复核 `a33ad5f` 确认 `memory/profile.ts` 未被改动，当前代码仍无 `Array.isArray` 兜底（`profile.ts:64` 仍是 `parsed.activeHours?.length ? …`）。处置二选一：补一条 A-25（约 6 行 + 1 条单测），或移入"不做"表并写明理由。
2. **单测数量**：头部"194/189"为初稿数字；t9 终版实跑为 **207 个用例 / 207 通过 / 0 skipped**（`pb-test.ps1` → `run-tests.mjs`，Node 20 + ABI115，5.56s），与 `grep -c "^test("` 一致，无用例被静默跳过。
3. **P2 条数**：正文 P2 节实际编号到 58 条（A 清单引用的 P2-50~58 以正文编号为准），初稿在头部与 P2 小标题写的"52 条"是更早的去重口径，已过时。
4. **A 清单编号**：A-14 之后直接 A-16，A-15 全文零引用（纯跳号，无内容缺失）。
5. **初稿漏并的分区 P1（已在本节 8.1 全部补齐）**：初稿只并入了 P0 与部分 P1，以下 7 条分区 P1 在初稿正文里完全没有出现——01-core 的 `TRUST_PROXY` 与 `AGENT_SHELL_PREFIX`（→ P1-17/P1-18）、01-core 的 `ADMIN_PASSWORD_HASH` 格式错回退默认口令（→ P1-19）、05-llm 的密钥跨协议复用（→ P1-20）、11-platforms 的飞书回调可重放（→ P1-21）、10-admin-b 的 Memories 切角色写旧用户记忆与 Conversations 双击删错（→ P1-22/P1-23）。逐条均已由撰写者读码复核，证据片段见 8.1。

### 8.4 分区索引计数订正（按终版分区文件重算）

| 分区 | 初稿索引 | 终版实测（P0/P1/P2/P3） |
| --- | --- | --- |
| 02-infra | 0/0/4/7 | **0/5/6/8** |
| 06-tests | 0/0/4/6 | **0/4/11/10** |
| 08-services | 0/3/8/6 | **0/4/15/10** |
| 12-admin-c | 0/0/7/8 | **0/0/6/17** |
| 其余 8 个分区 | —— | 与初稿索引一致 |

终版原始合计 **P0×4 / P1×37 / P2×149 / P3×166 = 356 条**；去重合并后正文为 P0×3 / P1×22（8.1 共追加 7 条，另 P1-4 改计 P2）/ P2×68（8.2 共追加 10 条，含 P1-4 移入）/ P3×44。

---

## 九、第三 / 四轮修复与残留台账（评审驱动）

第二轮提交（`a33ad5f`）之后的独立评审用**可复现 PoC**（mock fetch、12 种 SSRF 地址写法、畸形哈希、数组脱敏实测）在第二轮修复里找出「修了但没修全」与漏账，因此追加了服务端 t20/t21 与管理端 t23/t25/t27。本节记录这些追加修复，以及**仍未修**的残留——两者都属于交付的一部分。

### 9.1 追加修复（随第二次提交）

| 领域 | 条目 | 位置 | 改成了什么 |
| --- | --- | --- | --- |
| 服务端 | P1-19 口令哈希格式 | `utils/password.ts`、`config.ts` | `isHashed` 由「前缀判断」改「整体格式校验」；值里含 `$` 但不合法即 fail-closed（不再回退明文默认口令）；启动自检新增独立告警 |
| 服务端 | P1-20 密钥跨协议复用 | `db/repos/models.ts`、`routes/models.ts`、`utils/url.ts` | 根因在仓储层 `normalizeBase` 丢协议，补 `schemeOf`/`sameBase`（scheme+host+port+path），一次修好两个调用点，而非分别打补丁 |
| 服务端 | P1-21 飞书重放 / botId oracle | `platforms/util.ts`、`feishu.ts` | 钉钉的 `botId:msgId` 去重结构提升为共享实现供两家复用；`url_verification` 的 challenge 移到凭据校验之后 |
| 服务端 | P0-2 回调无限流 | `routes/platforms.ts` | 复用既有 `RateLimiter`，维度 `botId:ip`，60s/120 次，超限 429 + `Retry-After`，限流在业务之前 |
| 服务端 | 钉钉出站逐跳复检 | `utils/url.ts`、`dingtalk.ts`、`attachments/service.ts` | 抽出共享 `fetchPublic`（`redirect:"manual"` + 每跳 `assertPublicHttpUrl` + Location 补全 + 上限 2 跳），attachments 删掉本地副本改用同一实现；断言「302 到 169.254.169.254 必须拒绝且 `calls===1`」 |
| 服务端 | 日志脱敏数组形态 | `routes/logs.ts` | 根因是敏感键只在 `typeof==="string"` 时脱敏，`{text:["用户原话"]}` 会原样泄漏；现「全字符串数组」降为 `{count, chars}`，对象数组继续递归 |
| 服务端 | IPv4-compatible 私网 | `utils/url.ts` | `[::127.0.0.1]`→`::7f00:1`、`::a9fe:a9fe`、`::a00:1` 三条此前全部放行；补 compat 分支并与 mapped 共用 `hexToIpv4`，公网地址不误伤 |
| 服务端 | Bearer 认证覆盖 | `test/http.test.ts` | 选择补用例而非删分支（保留管理端程序化调用路径），正反向各一条 |
| 管理端 | C0 fetch 异常映射 | `lib/api.ts` | 超时/断网映射为中文 `ApiError`；服务端错误体 message 优先保留；外部取消原样抛出（`isAbortError` 语义不破） |
| 管理端 | C1/C2 长任务超时 | `lib/api.ts` | `refreshMetadata`/`discoverModels`/`applyUpdate` 等改走 `requestLong`；`requestLong` 由「永不超时」改为有上界（先把 20s 误断换成「可能永不断」，再补上界） |
| 管理端 | C3 错误边界 | `App.tsx`、`ErrorBoundary.tsx` | 内层 key 改 `pathname + search`；外层另加无 key 边界兜住 Layout 自身崩溃 |
| 管理端 | D1/D2 同类误断 | `lib/api.ts` | `runProactive`（服务端 `provider.chat` 可达 120s）、`checkUpdate`（`git fetch` 60s）以及同链路的 `runDaily`、`personaConsistency` 一并改 `requestLong` |
| 管理端 | D3/D4 流式与 body | `lib/api.ts` | `simulateStream` 的 fetch 与 `reader.read()` 接 `toApiError`/`toStreamError`；`res.text()`/`res.blob()` 补 try/catch，断流不再抛原生 `TypeError: terminated` |

### 9.2 残留台账（未修，已核实）

完整清单（file:line + 后果）在 t22（服务端 15 条：8 medium / 7 low）与 t26（管理端 19 条：2 P1 / 8 medium / 9 low）的任务记录中。要点：

- **medium（服务端）**：`feishu.ts` 与 `slack.ts` 的 `sendImage` 直接 fetch `image.url`，未做公网校验——与钉钉/附件属同一 SSRF 类。未修原因：该 URL 来自绘画 provider 响应（管理员可配），非远程未认证可控，故不构成 blocker；共享的 `fetchPublic` 已就绪，下次约 2 行可修。
- **medium（服务端）**：`utils/http.ts` 的 body 阶段无超时（响应头到达即清 timer），慢速响应的体积与时长均不受控。
- **medium（管理端）**：`Dashboard` 的 `?? 100` 会在接口失败时把「平均一致性」显示成满分；`Bots` 轮询 5 个接口全静默；`OpenApi` 撤销/删除密钥无 catch（失败仍提示已删除）；`Memories` 的 trigger 无 catch/loading；`Logs`/`Stats`/`Memories` 筛选无序号保护；`Logs` 关键字逐字触发全表查询；`App.tsx` 外层边界无 key（Layout 崩溃后需手动重试）。
- **P1（架构级，报告 §六 B 已列）**：`Memories.tsx` 切角色未清派生状态（会写入旧用户记忆）、提示词注入（P1-7）、消息流水线并发（P1-9/P1-10）。其中 Conversations 双击删错本轮由收尾任务处理。

### 9.3 收口决定

修复轮次到此为止：**只对 blocker/high 继续修**，medium/low 一律进上方台账。终审签字结果——服务端 t22 **pass**（227 单测全绿、5 条声明按内容锚点逐条落在当前字节）、管理端 t26 **pass**。

### 9.4 方法论教训（值得留档）

「把实现改坏、测试变红」这个证据本身也可能是假的：

1. t20 初版断言用 `handled` 计数，但真实 `handleMessage` 因事件结构不完整提前 return，两次计数都是 0 → 断言恒真，改坏也不红；
2. t21 初版三条变异中有**两条 replace 未真正生效**，文件没变、测试自然仍绿，差点据此判定「测试有效」。

两处都靠「写入后校验内容确实改变 + 事后 grep 无变异残留」才纠正。结论：变异测试必须验证「变异确实发生了」，否则连证据链都是伪造的。

---

## 附：分区 findings 索引

| 分区 | 内容 | 原始条数（P0/P1/P2/P3） |
| --- | --- | --- |
| 01-core | app/auth/config/utils/settings/setup/routes(auth,setup,settings) | 1/4/9/12 |
| 02-infra | Dockerfile/compose/CI/根配置/.env.example/启动脚本/docs 一致性 | 0/5/6/8 |
| 03-db | 迁移 + 20 个 repo | 0/2/13/12 |
| 04-memory | 记忆/主动消息/cron/统计 | 0/3/21/12 |
| 05-llm | 17 个 LLM 文件 + models 路由 | 0/2/13/15 |
| 06-tests | 33 个测试 + 测试基础设施 | 0/4/11/10 |
| 07-pipeline | 消息流水线/persona/agent/context | 0/5/16/12 |
| 08-services | updater/routes/logs/conversations/personas/open-api/search/skills/moderation/painting/attachments/scripts | 0/4/15/10 |
| 09-admin-a | Settings/Setup/Models/Personas | 0/2/13/19 |
| 10-admin-b | Memories/Bots/Logs/Conversations/Dashboard/OpenApi/Skills/Stats/Login/App/index.css | 0/2/13/30 |
| 11-platforms | 6 个平台适配器 + qq + bots 路由 | 3/4/13/9 |
| 12-admin-c | api/types/auth/setup/Layout/组件/构建配置 | 0/0/6/17 |
| **合计** | | **4/37/149/166 = 356** |

> 说明：合计里的 P0×4 与正文 P0×3 的差异来自 01-core 的"默认口令"条——正文按"需要运维未改默认口令"降为 P1-11 之外的独立说明（见下）。P1/P2/P3 的正文数量少于原始条数，因为同根因条目已合并。本表已按第八节 8.4 的分区终版计数重算（初稿快照为 4/27/134/148 = 313）。
