# PersonaBot 实测 bug 清单（2026-12-12）

- **来源**：4 份实测走查 findings（Bot/平台/设置、记忆/会话、管理端 11 页 UI、认证/开放 API/生产模式），合并去重后由本轮**逐条读码复核**。
- **基线**：`main @ 3581f75`（"按 2026-12-12 审计报告修复 P0/P1（第二轮复核与终审收口）"），Node **20.20.2** + better-sqlite3 ABI115，服务端跑的是 09:20:53 构建的 `dist`（含该提交的改动，非过期产物）。
- **实例**：`127.0.0.1:4101`（Bot/设置）、`4002`（记忆/会话）、`3998`（管理端 UI）、`4004`（dev 认证）/`4005`（production）/`4006`（`JWT_TTL=3s`），各自独立 `DATA_DIR`。
- **驱动**：Node 20 + `fetch` 脚本（避免 PS 5.1 中文编码造成的假 bug）；管理端走浏览器 a11y 树 + 真实点击。
- **离线限制**：走查用内置 mock provider，**不产出 JSON**。因此"摘要正文质量""事实抽取成功率"这类依赖真实模型输出的结论一律标 **⚠️ 待核实**，不计入确认 bug。

## 分类与级别约定

| 分类 | 含义 |
| --- | --- |
| **BUG** | 行为与设计意图/文档不符，或有明显副作用（含数据损坏、静默失败、误导性提示） |
| **设计取舍** | 能解释清楚为什么这样设计，不算 bug，但容易被人重复报，故记录 |
| **改进建议** | 不是 bug，只是可以更好 |

级别：**P1 阻塞使用**（核心路径走不通或数据被毁）／**P2 明显影响**（功能/信息错误，但有绕法）／**P3 轻微**（体验、文案、一致性）。

## 统计

| 分类 | P1 | P2 | P3 | 合计 |
| --- | --- | --- | --- | --- |
| BUG | 7 | 16 | 13 | **36** |
| 设计取舍 | — | — | — | **7** |
| 改进建议 | — | — | — | **5** |
| 待核实 | — | — | — | **3** |

本轮结果：**A 清单 18 条全部落地**（16 条完全达成；2 条验收措辞与实际行为不符，已裁定并补齐，见 C.2）；**B 清单 5 条已收口**（其中 B-05 的「同名对象区分」仍待产品口径，见 C.4）；另含走查期间新发现并修复的 D-24（`pnpm build` 后刷新整站白屏，根因是静态托管 `wildcard:false` + 兜底把资源 404 伪装成 200 HTML）。

修复提交：`d8bbe87`（A 清单主体）、`6f97665`（非法时区 400 + 验证裁定）、本次提交（B 清单与残留收口）。

---

# 一、BUG — P1（阻塞使用 / 数据被毁）

## D-01 生产模式 + 明文 HTTP：登录 200，之后所有请求 401

- **复现**：`NODE_ENV=production PORT=4005` 启动 → `POST /api/auth/login`（正确口令）→ 看 `Set-Cookie` → 再 `GET /api/auth/me`。
- **期望**：登录后会话生效，`/api/auth/me` 返回 200。**实际**：登录 **200**、响应体只有 `{"username":"admin"}`（对的），但 `Set-Cookie` 带 `Secure`；明文 http 下浏览器按规范不存储/不回传该 cookie → 之后**每个请求都 401**，表现为"登录成功但立刻掉回登录页"。
- **证据**：
  ```
  PROD set-cookie : pb_token=...; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax
  me WITH cookie  : 200 {"username":"admin"}      <-- 服务端无问题，纯客户端策略
  me WITHOUT      : 401 {"error":"unauthorized"}
  HSTS on http    : max-age=31536000; includeSubDomains
  ```
  `docker-compose.yml` 默认就是这条路径：`NODE_ENV=production` + `"${PORT:-3000}:3000"`，无 TLS，README 未要求反代。
- **线索**：`packages/server/src/routes/auth.ts:49-55`（`secure: config.isProd`，看环境不看请求协议）、`packages/server/src/config.ts:73-75`（`isProd` 只来自 `NODE_ENV`）、`docker-compose.yml:18-24`、`Dockerfile:34`。
- **确认**：✅ 已实测（t31，服务端侧正确，纯客户端策略；https 下 cookie 属性齐全 + 服务端接受该 cookie 即 200）。

## D-02 手动「生成日记忆」永远只结算昨天，当天的对话无法手动总结

- **复现**：建角色 → 用 `/api/personas/:id/simulate`（`dryRun:false`）造 4 轮对话（全部落在今天）→ `POST /api/memories/trigger {type:"daily"}`。决定性对照：把 `message_logs.created_at` 整体平移 −24h 后重跑。
- **期望**：至少 daily 能总结今天。**实际**：四个按钮**全部**返回 `{ok:false, message:"没有可总结的聊天记录"}`；平移 −24h 后全部成功，且 daily 的 `source_date` = **昨天**。
- **证据**：
  ```
  平移前（消息在今天）   daily/three_day/biweekly/monthly → 全 ok:false，memories 落库 []
  平移 −24h 后          daily → source_date "2026-12-11"（昨天）
                        three_day → "2026-12-10 ~ 2026-12-12"
                        biweekly  → "2026-11-29 ~ 2026-12-12"
                        monthly   → "2026-12-12"（只读 biweekly 行）
  ```
  管理端同一条症状（t30 在 `/memories` 点「生成日记忆」）：页面提示"没有可总结的聊天记录"，而统计页显示该用户当天有 4 条消息 —— **与上面同一根因，合并为本条**。
- **线索**：`packages/server/src/routes/memories.ts:109`（手动按钮不传 date：`generateDailyMemory(persona, body.userId)`）、`packages/server/src/memory/summarizer.ts:136`（默认参数 `date: Date = addDays(new Date(), -1)`）。定时任务是对的：`cron/scheduler.ts:46` 显式传 `-1` —— 错的是手动按钮复用了"为定时任务设计的默认值"。
- **确认**：✅ 已实测（含平移对照）+ 本轮读码确认。

## D-03 会话删除的 `index` 被松散强转：`null`/`false`/`[n]`/`"0x2"` 会删掉**第 0 条**

- **复现**：建 6 轮对话（12 条）→ 依次 `DELETE /api/conversations/message`，`index` 分别传 `null`、`false`、`[2]`、`"0x2"`、`2.5`、`" 2 "`。
- **期望**：非整数（`null`/`false`/数组）应 400。**实际**：`null`→删 #0、`false`→再删 #0、`[2]`→当 2 删、`"0x2"`→当 2 删，全部 HTTP **200 removed:1**；只有 `2.5` 正确 400。
- **证据**：
  ```
  index=null  → 200 removed=1（条数 12→11，#0 被删）
  index=false → 200 removed=1（11→10，又删 #0）
  index=[2]   → 200 removed=1（Number([2])===2）
  index="0x2" → 200 removed=1（Number("0x2")===2）
  index=2.5   → 400 ✅
  ```
- **线索**：`packages/server/src/routes/conversations.ts:29-33` —— `const n = typeof raw === "number" ? raw : Number(raw)`，守卫只有 `!Number.isInteger(n) || n < 0`。这是上一轮修"index 未校验"时引入的回归（旧守卫 `body?.index == null` 本来会把 `null` 挡成 400）。同根因的 P3 表现（`" 2 "`/`"0x2"` 接受、`2.5` 拒绝，宽严不一致）合并于本条。
- **确认**：✅ 已实测（4 种强转，其中 2 种删错目标）+ 本轮读码确认。

## D-04 「按模板整理 → 写入」会用模型返回的任意文本覆盖整个 MEMORY.md，并把文件永久冻结

- **复现**：用户有自动生成的 MEMORY.md（1790 字，`userEdited:false`）→ `POST /api/memories/template/apply {preview:false}` → 重新 `GET /api/memories/file?name=MEMORY.md`。
- **期望**：写入符合模板的记忆档案；模型输出不合规时应拒绝并报错。**实际**：MEMORY.md 从 **1790 字 → 151 字**，内容变成模型的一句回显，同时 `userEdited` 被置 **true** → 此后自动生成永久停止。全程 HTTP 200、无告警。
- **证据**：
  ```
  写入前: {len:1790, userEdited:false, head:"# MEMORY.md · 小狗 ← u-realtime …"}
  写入后: {len:151,  userEdited:true,  head:"（一个记忆档案整理助手·模拟回复）我听到你说：「当前时间…"}
  预览内容 === 写入内容? false
  ```
- **线索**：`packages/server/src/memory/template.ts:126-136`（只挡空串 `throw new Error("模型没有返回整理结果")`，其余任何文本直接 `writeMemoryFile`）、`packages/server/src/memory/service.ts:348-353`（写盘即置 `userEdited=true`）、`service.ts:148`（`override?.userEdited ? override.content : generated[name]`，从此不再自动生成）。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-05 导入历史记忆在「模型输出非 JSON」时静默截断到 1500 字/块，丢 86% 仍报成功

- **复现**：`POST /api/memories/import`，提交 12,129 字符（含 emoji + 一段 12,000 字符超长单行 + 指令式文本）。
- **期望**：完整保存（可切块）或明确告知被截断。**实际**：`{ok:true, created:3}`，落库总长 **1,606 字**（丢 86%）；12,000 字的单行被存成 1,503 字。
- **证据**：
  ```
  返回: {ok:true, created:3, entries:[{len:71},{len:1503 /* 原文 12000 */},{len:49}]}
  原文 12129 字 / 落库 1606 字 / max_len 1503
  ```
- **线索**：`packages/server/src/memory/importer.ts:116-118` —— 解析失败即 `entries.push({ sourceDate: formatDate(new Date()), content: truncate(piece, 1500) })`；`CHUNK_SIZE=10_000` 意味着每块最多只能留下 1500 字（单块丢 85%），`MAX_CHUNKS=20` 只限块数、不限丢失比例。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-06 登录限流"计尝试不计失败"：匿名可把管理员锁死 15 分钟，且无解除手段

- **复现**：对 `POST /api/auth/login` 连续提交 10 次任意错误口令（`username=admin`），第 11 次再用**正确**口令。
- **期望**：限流只惩罚失败尝试；锁定期间正确口令应能登录。**实际**：第 11 次起 429（`Retry-After: 900`），**正确口令同样 429**；账号维度以"提交的 username"为键、与 IP 无关（换 IP 无效，伪造 XFF 也无效）；无环境变量可调、无解锁接口，实测只能等 15 分钟或重启进程（重启后立刻 200）。
- **证据**：
  ```
  login 1..10 → 401；#11 → 429，retry-after=900
  correct pw during lockout → 429
  -- 重启进程后 -- AFTER_RESTART login = 200
  ```
- **线索**：`packages/server/src/routes/auth.ts:11-13`（阈值硬编码 10 次/15 分钟）、`:22-32`（**先 `hit()` 记账、后校验口令**；账号维度键为 `username`）、`:42-43`（仅成功时 `reset`，成功不可达就无法自愈）。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-07 技能页：浏览器自动填充把「管理员用户名/口令」填进「仓库地址 / GitHub Token」，点同步即把口令当 token 提交

- **复现**：管理端 `/skills` → 不填任何值直接点「立即同步」。
- **期望**：两框为空，点同步提示"未配置仓库地址"。**实际**：仓库地址被自动填成 `admin`（登录用户名）、Token 被填成 19 字符（= 本实例登录口令长度）；toast 回显"无法解析 GitHub 仓库地址: admin"，且该值已随 `/api/skills/sync` 提交出去（因 URL 解析失败才没走到 token 使用，属侥幸）。
- **证据**：a11y 树原文 `value="admin"` / `value="[redacted; length=19]"`；提示 `未更新，错误：无法解析 GitHub 仓库地址: admin`。
- **线索**：`packages/admin/src/pages/Skills.tsx:85-94` —— 「仓库地址」是普通 `Input`、「访问 Token」是 `type="password"`，两者相邻且**都没有 `autoComplete`/`name`**，浏览器按登录表单形态自动填充；`Skills.tsx:68` 把 `res.errors`（含原始输入值）直接拼进 toast。
- **确认**：✅ 已实测 + 本轮读码确认。

---

# 二、BUG — P2（明显影响，有绕法）

## D-08 非法时区可保存，且回退后时区与 UTC 偏移自相矛盾

- **复现**：`PUT /api/settings {"timezone":"Mars/Olympus"}` → `GET /api/settings` → `GET /api/system/time`。
- **期望**：非法 IANA 时区应 400，或至少回退并保持一致。**实际**：非法值静默落库；`/api/system/time` 显示 `timezone:"Asia/Shanghai"`（本地回退）、`hour=11`，却给 `utcOffsetMinutes:0` —— 同一响应内三个字段互相矛盾（差 8 小时）。对照合法值 `America/New_York` 时 `-300` 完全正确。
- **证据**：`{"formatted":"2026-12-12 11:31:14 周六","timezone":"Asia/Shanghai","utcOffsetMinutes":0,"hour":11}`
- **线索**：`packages/server/src/utils/clock.ts:70-78`（`offsetMinutes()` 解析失败与异常都 `return 0`，而 `:83-95` 的 `zoned()` 非法时区回退本地时区，两者未对齐）；`packages/server/src/routes/settings.ts`（只对 URL 类键做 `assertHttpUrl`，`timezone` 无任何合法性校验）。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-09 数值型字段完全不做区间校验（设置项与 Bot 字段）

- **复现**：`PUT /api/settings` 依次提交 `dailyMessageHour=99/-1`、`tokenDailyBudget=-100`、`conversationMaxMessages=-5`、`agentShellTimeoutMs=-1`、`memoryCoreImportance=1e9`；`POST /api/bots {proactiveMaxMessages:-5|0|999999}` → 回读。
- **期望**：越界应拒绝或 clamp（小时 0–23、预算 ≥0、条数 ≥1、超时 ≥1、主动消息 1–10）。**实际**：全部 200 落库并原样回读（`memoryCoreImportance` 存成 1000000000）。
- **证据**：`dailyMessageHour=99 → 200 回读=99`；`conversationMaxMessages=-5 → 200 回读=-5`；`proactiveMaxMessages=-5 → 200`。
- **线索**：`packages/server/src/settings/service.ts:85-88`（`coerceSettingValue` 只判 `Number.isFinite`，无按 key 的区间表）、`:101-103`（读取侧同样只 `Number(raw)` 无 clamp）、`packages/server/src/routes/settings.ts:39`（直接采信）、`packages/server/src/routes/bots.ts`（`proactiveMaxMessages` 无范围校验）。原 findings 里"设置项数值"与"proactiveMaxMessages"两条同根因，合并为本条。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-10 Bot 名称不 trim、不限长

- **复现**：`POST /api/bots {"name":"   "}`；再 `{"name":"长"×300}`；再 `{"name":""}`。
- **期望**：trim 后判空（纯空格→400），并限长（与角色名一致，如 ≤64）。**实际**：纯空格与 300 字符都 200（列表里显示成空白行），只有 `""` 被拦 —— 说明只判 falsy 没 trim。
- **证据**：`[400] 空名称` / `[200] 纯空格名称 {"name":"   "}` / `[200] 300 字符名称`。
- **线索**：`packages/server/src/routes/bots.ts:122-123`（`if (!fields.name …)` 无 `trim()`/长度上限；`bots.ts` 全文无 `trim()` 调用）。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-11 Bot 可绑定不存在的角色（`personaId` 无存在性校验）

- **复现**：`POST /api/bots {…,"personaId":"per_nope"}`。
- **期望**：400（角色不存在）。**实际**：200 创建成功，`personaId:"per_nope"`、`personaName:null`，该 Bot 收到消息时角色解析落到"无角色"路径。
- **证据**：`[200] {"personaId":"per_nope","personaName":null,…}`。
- **线索**：`packages/server/src/routes/bots.ts` 创建分支只做必填项校验；`personaRepo` 仅用于 `present()` 里取名字（`bots.ts:29`），没有"存在性"校验；数据层也没有外键。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-12 平台连接失败只写进状态字段，服务端日志零记录

- **复现**：`POST /api/bots`（telegram，假 token，`enabled` 默认 true）→ 等 8 秒 → `GET /api/bots/status` → 统计日志级别；再 `POST /api/bots/:id/restart`。
- **期望**：连接失败至少留一条 warn/error。**实际**：状态里有 `gatewayState:"error"`、`lastError:"fetch failed"`，但 `warn=0 error=0`；`restart` 对 error 态返回 `{"ok":true}` 且无日志。运维只能靠刷 UI 发现"Bot 起不来"。
- **证据**：`{"gatewayState":"error","lastError":"fetch failed","connectedAt":null}` + 同期 `warn=0 error=0`。
- **线索**：适配器 `start()` 把失败写进 `PlatformStatus`（`setState("error", lastError)`）却不调 `logger`/`sysLog`；`packages/server/src/platforms/manager.ts` 侧同样静默。
- **确认**：✅ 已实测（现象确认；"应当记日志"属运维期望，业务行为无争议）。

## D-13 时区混用：记忆窗口按「进程启动时的 TZ」，提示词时间按「当前 settings 时区」

- **复现**：`PUT /api/settings {timezone:"Etc/GMT+12"}`（UTC-12，新时区下"今天"=12-11）→ 不重启 → 点日记忆。
- **期望**：窗口与报时用同一时区，或改时区后提示"需重启"。**实际**：日记忆**成功**且 `source_date=2026-12-11`（在新时区下这应是"今天"），而喂给模型的提示词写着"当前时间：2026-12-11 15:26:29" —— 取数走旧日历、报时走新日历。
- **证据**：`UTC-12 下 {ok:true}`，提示词首行 `当前时间：2026-12-11 15:26:29`，落库 `source_date="2026-12-11"`。
- **线索**：`packages/server/src/index.ts:37-38`（时区只在**启动时**写入 `process.env.TZ`）、`packages/server/src/utils/id.ts:12`（`formatDate()` 依赖进程 TZ）、`memory/summarizer.ts:129-135`（窗口 `setHours(0,0,0,0)` 吃进程 TZ）、`memory/summarizer.ts:16`（提示词用 `timeContextLine(settings.timezone)` 实时读 settings）。
- **确认**：✅ 已实测（用了能区分两种时区的 UTC-12 判别用例）+ 本轮读码确认。

## D-14 同一天重复点「日记忆」会重写 `created_at`

- **复现**：连续点三次日记忆，对比 `memories.created_at`。
- **期望**：幂等（行数不增**且**时间戳不变）。**实际**：行数正确不增（upsert ✅），但 `created_at` 每次都重写：`11:25:34 → 11:25:58 → 11:25:59`。
- **证据**：同 `source_date` 三次触发，`created_at` 三次变化。
- **线索**：`packages/server/src/db/repos/memories.ts:143-145`（`UPDATE memories SET content = ?, created_at = ? WHERE id = ?`）。受影响读取方：`summarizer.ts:169,186-188` 的 `listByTypeSince(daily, now-3d/14d)` 按 **created_at** 过滤、`relevant.ts:70` 的新鲜度也用 `createdAt`。
- **确认**：✅ 时间戳重写已实测；对摘要/排序的具体影响为读码确认（mock 无法产出可读摘要）。

## D-15 服务端删除接口无幂等/版本校验：同一 `index` 并发两次会删掉两条

- **复现**：对 `index=10` 同时发两个 `DELETE /api/conversations/message`（`Promise.all`）。
- **期望**：第二次无效或 404。**实际**：两次都 `200 removed:1`，会话 299 → **297**，第二次删的是原来的 index 11。
- **证据**：`{第一次:{200,removed:1}, 第二次:{200,removed:1}}`，条数少 2。
- **线索**：`packages/server/src/routes/conversations.ts:126-145`（无目标指纹/版本校验）、`packages/server/src/db/repos/conversations.ts:92-100`（`deleteAt` 是 read-modify-write，两次调用各读同一快照）。
- **确认**：✅ 已实测 + 读码确认（前端 busyRef 只能挡同一页面连点，挡不住双标签页/重试/脚本）。

## D-16 空记忆时点「写入」仍返回 `preview: true`

- **复现**：对没有任何记忆的用户 `POST /api/memories/template/apply {preview:false}`。
- **期望**：真写入并返回 `preview:false`，或明确报"没有可整理的记忆"。**实际**：`{status:200, preview:true, sources:[], content:模板骨架(207 字)}` —— 入参 `preview:false` 被忽略。
- **证据**：响应 `preview:true` 且 `sources:[]`。
- **线索**：`packages/server/src/memory/template.ts:98-105`（空素材分支硬编码 `preview: true`，未用 `opts.preview`）。前端据此以为"还没写"，陷入"点写入→还是预览"循环。
- **确认**：✅ 已实测 + 本轮读码确认。

## D-17 实时记忆静默零产出且无任何日志，与"没有值得记的内容"不可区分

- **复现**：连发 3 条强信号词消息（"记住：以后每周五…别忘提醒我"、"我对芒果过敏"、"以后叫我阿泽"）→ 等 1.5s → 查 `memories` 与 `system_logs`。
- **期望**：至少产出 realtime 事实，或失败留痕。**实际**：`memories` 0 条 realtime 事实，`system_logs` **一行都没有**（连 warn 都没有）。
- **证据**：`realtime 事实条数: []` / `system_logs 里 realtime 相关: []`。
- **线索**：`packages/server/src/memory/realtime.ts:144-161`（`extractJson` 返回 null → 直接 `return []`，不记日志；只有 `provider.chat` 抛错才 warn）、`packages/server/src/pipeline/message-pipeline.ts:656`（`void … .catch(() => undefined)` 把异常也吞掉）。
- **确认**：✅ "零产出 + 零日志"已实测；⚠️ 真实模型下的触发率待核实（mock 不产 JSON）。

## D-18 三层记忆的时间键：三日/双周用「区间串」当主键，月记忆无时间窗，双周重复喂

- **复现**：同一天重复触发三个按钮（行数不增长 ✅）；跨天再触发（必新增一行）；观察落库的 `source_date`。
- **期望**：时间键应稳定（如 `type + 覆盖区间起点`），月记忆应有时间窗。**实际**：`three_day → "2026-12-10 ~ 2026-12-12"`、`biweekly → "2026-11-29 ~ 2026-12-12"` 这类**滑动区间串**当 `source_date`，每天一个新键、行数随天数线性累积并全部平铺进 MEMORY.md；月记忆 `listByPersona().filter(...)` **无时间窗**且跨用户全量加载后内存过滤；双周输入 = `daily ∪ three_day`，同一批事实喂两遍。
- **证据**：见上三行落库键。
- **线索**：`packages/server/src/memory/summarizer.ts:172,191`（区间串主键）、`:203`（月记忆无窗口）、`:185-188`（双周读 daily+three_day）、`memory/service.ts:95`（全部平铺注入）。
- **确认**：✅ 时间键与无时间窗已确认（代码 + 落库键）；⚠️ 对摘要正文重复度的净影响待核实（mock 无 JSON）。

## D-19 并排字段无文本分隔：多处读数粘连，仪表盘读成「问题 382 分」

- **复现**：打开管理端，按 a11y 树（= 读屏会念的文本）查看下列位置。
- **期望**：字段之间有分隔符或合并为单文本节点。**实际**：
  | 页面 | a11y 原文 |
  | --- | --- |
  | 仪表盘（一致性） | `问题 382 分小助手…`（实为「问题 3」+「82 分」） |
  | 仪表盘（StatLine） | `活跃 Bot0 / 0角色总数3缓存命中157…` |
  | Bot 管理 | `6 家QQQQ 机器人WEBSOCKET` |
  | 模型管理 | `2 个模型2 启用0 个密钥` |
  | 会话管理 | `用户#12026-12-12 11:10`（看着像 #12026） |
  | 开放 API | `dogfoodpb_e3d64…`（密钥名 + 前缀看着像一个 token） |
  | 日志 | `2026-12-12 11:19INFO系统auth` |
  | 技能 / 角色 | `前任BUILTIN` / `小小助手启用`（头像首字 + 名字连读） |
- **证据**：a11y 树原文如上（既是视觉粘连也是可访问性缺陷，读屏与 OCR 都会连读）。
- **线索**：`packages/admin/src/pages/Dashboard.tsx:264-268`（两个 `<span>` 只靠 `gap-4`）、`:38-45`（`StatLine`）、`Bots.tsx:204-213`、`Models.tsx:290-291,298-303`、`Conversations.tsx:298-309`、`OpenApi.tsx:150-160,253-262`、`Logs.tsx:355-358`、`Skills.tsx:115-116`、`Personas.tsx:189-205`。
- **确认**：✅ 已实测（原 findings 把仪表盘那条定 P1；按本清单"P1=阻塞使用"的口径降为 P2，但读数错误会直接影响判断，应优先修）。
- **备注**：a11y 树里出现的中文 `???` 属取证工具编码问题，**不是产品 bug**（已在文末 R-03 记一笔，避免重复报）。

## D-20 模型管理「刷新元数据」21 秒内无任何文案反馈

- **复现**：`/models` → 点「刷新元数据」→ 6s、21s 两次快照按钮文案。
- **期望**：点击后显示"刷新中…"并禁用，结束提示条数。**实际**：按钮立刻 `disabled`，但**文案一直是"刷新元数据"**（只有小图标转），6 秒时仍无进展提示，约 21 秒后才变成「元数据 2602」。
- **证据**：6s 快照文案不变；21s 后 `元数据 2602`。
- **线索**：`packages/admin/src/pages/Models.tsx:209-218`（文案 `{meta?.ready ? \`元数据 ${meta.models}\` : "刷新元数据"}`，只有 `RefreshCw` 图标按 `refreshingMeta` 转）。
- **确认**：✅ 已实测。
- **附带正面结论**：该请求耗时 21s，正好证明上一轮把长任务改走 `requestLong` 是必要的（旧的 20s 客户端超时会必断）。

## D-21 同名对象在列表/下拉中无法区分

- **复现**：`/stats` 角色下拉、`/settings` 降级模型下拉、`/personas` 列表。
- **期望**：同名项可区分（追加 id 片段或创建时间）。**实际**：角色下拉 `全部角色 / 小助手 / 小助手 / ???`，降级模型 `mock-model（mock-1） / mock-model（mock-1）`，两张"小助手"卡片除按钮外完全一致。
- **证据**：`/api/personas` 返回 3 条，其中两条 `name` 均为「小助手」。
- **线索**：`packages/admin/src/pages/Stats.tsx:44-48`、`Settings.tsx:602-608`、`Personas.tsx:189-205`（都只渲染 name）。
- **确认**：✅ 已实测。

## D-22 登出吊销只存在内存：进程重启后已吊销的 token 复活

- **复现**：登录 → `POST /api/auth/logout` → 用同一 cookie 访问 `/api/auth/me`（应 401）→ 重启进程 → 再访问。
- **期望**：登出至少到 JWT 过期为止永久失效（与 `REPORT-2026-12-05` V-09 的措辞一致）。**实际**：登出后 401 ✅；**重启后同一 token 又 200**。
- **证据**：`logout=200 → me=401 → 重启 → me=200`。
- **线索**：`packages/server/src/utils/token-revocation.ts:10`（`const revoked = new Map<string, number>()` 进程内；`:4-9` 注释只提"多实例需共享存储"，未提重启）、`packages/server/src/auth/plugin.ts:37-39`（鉴权查该内存表）。
- **确认**：✅ 已实测。

## D-23 用户画像抽取每轮都失败：`profile.ts` 用裸 `JSON.parse`，画像永不更新且每轮白花一次模型调用

- **复现**：正常聊几轮 → 看服务端 `out.log`。
- **期望**：模型输出带说明文字/代码块时能容错提取；失败不应每轮重复发生。**实际**：**每条消息**一条 warn `habit extraction fell back to heuristic`（`err: Unexpected token … is not valid JSON`）；后果 ①`user_habits` 永远只有启发式兜底值 ②每轮多一次模型请求（`provider.chat` 已发生才在解析处失败）③日志被刷。
- **证据**：stdout 实测数分钟内 19 条同款 warn。
- **线索**：`packages/server/src/memory/profile.ts:81-91`（`const parsed = JSON.parse(jsonText)`，直接 parse 整串）；同仓已有容错实现 `packages/server/src/memory/realtime.ts:88-102` 的 `extractJson()`，但**未导出、未复用**。
- **确认**：✅ 已实测 + 本轮读码确认（注意：字段类型校验 `normalizeHabits` 已补，本条缺的是"解析容错"）。

---

# 三、BUG — P3（轻微）

| 编号 | 问题 | 复现 → 实际 | 线索 | 确认 |
| --- | --- | --- | --- | --- |
| D-24 | 未知/非法 `platform` 的报错误导（报「AppID 必填」） | `platform:"myspace"` / 缺 platform / `platform:["telegram"]` → 全部 400 `AppID 必填`（非法值被回退成 `qq`） | `routes/bots.ts:56-58`（`isBotPlatform(body?.platform) ? … : existing?.platform ?? "qq"`） | ✅ 实测 |
| D-25 | 新建 Bot 不传 `enabled` 时默认 `true`，创建即联网 | `POST /api/bots`（假 token）→ 返回 `enabled:true` 并立刻尝试连接 | `routes/bots.ts:137`（`enabled: body.enabled !== false`） | ✅ 实测+读码 |
| D-26 | `clientSecret` 传对象不报错且被当作"已设置" | `{"clientSecret":{"a":1}}` → 200，`clientSecretSet:true`，落库值不可用 | `routes/bots.ts` 创建分支无类型校验 | ✅ 实测 |
| D-27 | 记忆文件的"读/列"比"写"宽松 | `notes.md` 出现在列表、GET 200 可读，PUT 返回 400「只允许写入 MEMORY.md / USER.md / persona-state.md」 | `routes/memories.ts:201-215`（GET 无白名单）vs `:226-228`（PUT 有）；`memory/service.ts:334-344`（列表主动纳入非白名单 `.md`） | ✅ 实测 |
| D-28 | Cookie `Max-Age` 硬编码 7 天，与 `JWT_TTL` 脱钩 | `JWT_TTL=3s` 登录 → cookie 仍 `Max-Age=604800`，token 3 秒后就死 | `routes/auth.ts:54`（`maxAge: 7*24*60*60`）、`config.ts:86`（`tokenTtl`） | ✅ 实测+读码 |
| D-29 | 生产模式下 HSTS 在明文 http 响应上照发 | `http://…:4005` 响应头含 `Strict-Transport-Security: max-age=31536000; includeSubDomains`（RFC 6797 下 UA 忽略，当前无害；但暴露"prod 即假定在 TLS 后"的同一假设，且 `includeSubDomains` 会被真正采信） | `packages/server/src/app.ts:86` | ✅ 实测+读码 |
| D-30 | 生产模式登出 `clearCookie` 属性与登录时不一致（缺 `Secure`/`HttpOnly`） | prod 登录 `Secure; HttpOnly; SameSite=Lax`，登出仅 `pb_token=; Path=/; Expires=…` | `routes/auth.ts:72` | ✅ 属性不一致已实测；"浏览器是否真删不掉"⚠️ 待核实（需浏览器矩阵） |
| D-31 | 开放 API 的"停用"在 `app_users` 行缺失时静默失效，`/v1/me` 还显示 `enabled:true` | 手工删掉 `app_users` 行 → `/v1/me` 200 `enabled:true`、`/v1/chat` 200 正常回复 | `routes/open-api.ts:30-35`（`if (user && user.enabled === false)`）、`:48`（`enabled: user?.enabled ?? true`）、`auth/api-key.ts:64-67` | ✅ 实测（仅手工改库/迁移后可出现，API 侧删用户会被 409 拦住） |
| D-32 | 空库可直接 `complete`，引导被永久隐藏 | 全新 DATA_DIR → `POST /api/setup/complete` → `probe {initialized:true}`，而 `modelsEnabled=0`；`begin` 在 done 态无效（须 `restart`） | `setup/service.ts:152-156`（`complete()` 无前置校验）、`:147-150`（`begin` 仅 `state===null` 时生效） | ✅ 实测+读码 |
| D-33 | `limit=-5` 被夹到 1 条（而非默认 20） | `GET /api/v1/conversation?limit=-5` → 1 条；`limit=abc` → 20 | `routes/open-api.ts:161`（`Math.max(1, Math.min(200, Number(limit) \|\| 20))`） | ✅ 实测+读码 |
| D-34 | 设置页时区标签双层括号 | `当前系统时间（北京时间（ASIA/SHANGHAI · UTC+8） · UTC+08:00）` | `pages/Settings.tsx:308-309` | ✅ 实测 |
| D-35 | 开放 API 的 curl 示例写死端口 3000 | 页面写 `http://<你的服务器>:3000/api/v1/chat`，实例实际 3998 | `pages/OpenApi.tsx:102` | ✅ 实测 |
| D-36 | toast 无 `aria-live`/`role="status"`：读屏不播报操作结果 | 文本确实出现在 DOM（视觉可见），但无 live region | `components/ui/toast.tsx:44-60` | ✅ 实测 |

---

# 四、待核实（现象已见，成因未定论，不得当作已确认 bug）

| 编号 | 现象 | 缺什么证据 |
| --- | --- | --- |
| R-01 | 前缀清空（`agentShellPrefix=""`）后，投递 `"/sh echo …"` 回调返回 200，但消息日志 / pipeline 日志 / warn / error 全为 0。对照实验（同为钉钉回调、普通文案，`agentEnabled` true/false 两组）都稳定产生 pipeline 2 + messages 2，说明管道正常且 `agentEnabled` 不是变量 | 三条消息改为**分开独立投递**（不与改设置交错），并在 shell 分支前后加临时探针或直接读 `system_logs` 里 `stage=start` 的行，确认是"未进管道"还是"进了但 shell 分支提前 return"。注：命中命令时走 `pipeline/message-pipeline.ts:771-789`、跳过 `generateReply`（日志写在 `generateReply` 内），故"命中命令那条无日志"属预期 |
| R-02 | 日志页日期筛选空值在 a11y 树里为 `0/0/0` | 仅 a11y 取证，未做视觉核验（Chrome 对空 `<input type="date">` 的暴露本就可能是 0） |
| R-03 | a11y 树里部分中文显示为 `???` | 属取证工具编码问题，非产品缺陷；记录以避免后续重复上报 |

---

# 五、设计取舍（不是 bug，但值得记录）

| 编号 | 现象 | 为什么这样设计 |
| --- | --- | --- |
| S-01 | Slack / 飞书的非 `appId`/`clientSecret` 必填项必须放进 `fields` 或 `config`，顶层传参无效（报「必填」） | `routes/bots.ts:54-74` 明确兼容这两种嵌套形态；实测两种形态都能落库（`configSet:["appToken"]`）。多平台凭据字段差异大，统一放 `config` 才能扩展 |
| S-02 | 同名 Bot 可重复创建 | 产品未声明 Bot 名称唯一（角色同名也是同样取舍），实测两次同名创建均 200 |
| S-03 | 记忆文件的并发 PUT 是 last-write-wins | 单用户单文件的编辑场景，加版本锁会引入冲突 UI；实测无半截/撕裂内容 |
| S-04 | mock provider 会把提示词片段回显进回复（`（「小助手」·模拟回复）我听到你说：「… # 当前时间 …」`） | 离线联调用的占位实现，真实 LLM 不产生；但回显文本会落库、进日志与导出，演示环境容易误认为"提示词泄漏" |
| S-05 | 会话超过 400 条自动裁剪（`index` 重排连续、`summarizedUpto` 前移） | 控制上下文与 DB 体积；实测 420 条裁剪到恰好 400 且索引连续 |
| S-06 | JWT 只走 httpOnly cookie，登录响应体不含 token | 有意的单通道设计（V-09 的修复），实测响应体只有 `{"username":"admin"}` |
| S-07 | SSE 无 `[DONE]` 哨兵，客户端按 EOF 收尾 | 契约选择；实测 26 个事件（24×`delta` + `done` + `usage`）完整、两路并发不串台 |

---

# 六、改进建议（不是 bug）

| 编号 | 建议 |
| --- | --- |
| I-01 | 给管理端加一层"字段分隔"约定（并排字段统一 `·` 或合并单文本节点、装饰性头像首字加 `aria-hidden`），可一次性消掉 D-19/D-34 这类问题 |
| I-02 | 补齐本轮未覆盖的走查面：故障注入（人为 4xx/5xx 验证"静默失败"是否真的无提示）、≤1024 窄屏横向溢出、真实 QQ/Telegram 入站、反代 + `TRUST_PROXY` 下的 `request.protocol`、多实例（限流/吊销均为进程内） |
| I-03 | 加一条可自动跑的冒烟脚本：用 `dist` + 临时 `DATA_DIR` 起服务，断言 D-02/D-03/D-06/D-16 四条行为，纳入 CI（当前这些是"只能靠人工点"的坑） |
| I-04 | 文档补两句：①生产必须置于 TLS 反代之后（`docker-compose` 默认组合不可直接暴露）；②受限配置项（时区、`agentShellPrefix`、数值设置）改动后的生效条件（哪些需重启） |
| I-05 | 设置页面给"需重启生效"的键加标记，并在 `docs/` 写明"管理员被限流锁死时如何解除" |

---

# 七、本轮建议修复清单

## A. 建议本轮修（server/admin 内低风险，不改对外契约）

| 编号 | 对应 | 改什么（具体到行为） | 验收 |
| --- | --- | --- | --- |
| A-01 | D-02 | `routes/memories.ts:109` 手动按钮传今天：`generateDailyMemory(persona, body.userId, new Date())`；或让 `summarizer.ts:136` 默认"今天"，把"昨天"只留在 `cron/scheduler.ts:46` | 造今天的对话 → 点日记忆 → `source_date` = 今天 |
| A-02 | D-03 | `routes/conversations.ts:29-33` 先判类型：`if (typeof raw !== "number" && typeof raw !== "string") return null;`，再 `Number()` 并只接受整数 | `index:null/false/[2]` → 400；`index:2` → 正常 |
| A-03 | D-06 | `routes/auth.ts:22-32` 把 `hit()` 挪到口令校验**失败**之后（成功路径只 `reset`）；账号维度锁定降到 60s；加 `LOGIN_RATE_MAX/WINDOW_MS/LOCKOUT_MS` | 10 次错口令后正确口令仍能登录；第 11 次错口令才 429 |
| A-04 | D-16 | `memory/template.ts:98-105` 空素材分支用入参 `opts.preview`，空素材且 `preview:false` 时返回明确错误 | `preview:false` + 空记忆 → 400 或 `preview:false` |
| A-05 | D-14 | `db/repos/memories.ts:143-145` upsert 不重写 `created_at`（保留首次创建时间，另设 `updated_at`） | 同日三次触发 → `created_at` 不变 |
| A-06 | D-23 | 把 `realtime.ts:88-102` 的 `extractJson` 抽到 `utils/json.ts` 导出，`profile.ts:83` 改用它；失败日志降为 debug + 同 `(persona,user)` 10 分钟冷却 | 非 JSON 输出不再每轮调模型；warn 不再刷屏 |
| A-07 | D-09 | `settings/service.ts` 增加"按 key 的区间表"并 clamp（hour 0–23、预算/条数/超时 ≥1、重要度 0–100）；`routes/bots.ts` 对 `proactiveMaxMessages` 限 1–10 | 越界值 400 或被 clamp 到边界 |
| A-08 | D-08 | `routes/settings.ts` 对 `timezone` 用 `Intl.DateTimeFormat` 试解析，非法 400；`utils/clock.ts:70-78` 的 `offsetMinutes` 与 `zoned()` 用同一回退结果（不再一个回退本地、一个返回 0） | `Mars/Olympus` → 400；任何响应里 `timezone` 与 `utcOffsetMinutes` 自洽 |
| A-09 | D-10 / D-11 / D-24 / D-26 | `routes/bots.ts`：`name` trim + ≤64；`personaId` 非空时校验存在（不存在 400）；非法 `platform` 明确报"不支持的平台"（不再静默回退 qq）；`clientSecret`/`appId` 非字符串时 400 | 上述 4 种输入均返回可读 400 |
| A-10 | D-01 / D-29 | 新增 `COOKIE_SECURE=auto\|true\|false`（默认 auto），auto 时用 `request.protocol`（依赖已有 `TRUST_PROXY`，**不要**读裸 `x-forwarded-proto`）；HSTS 同开关 | prod + http 登录后 `/api/auth/me` 200；prod + https 仍带 Secure |
| A-11 | D-28 / D-30 | `routes/auth.ts:54` 的 `maxAge` 由 `tokenTtl` 解析派生；`:72` 的 `clearCookie` 传与 `setCookie` 一致的 `httpOnly/sameSite/secure` | `JWT_TTL=3s` → cookie `Max-Age=3`；登出响应 cookie 属性与登录一致 |
| A-12 | D-05 | `memory/importer.ts:116-118` fallback 改为**分片入库**（1500 字一片，多片多条）或原样入库；响应加 `truncated/lostChars` | 12k 输入导入后落库总量 ≈ 原文，响应不再是裸 `ok:true` |
| A-13 | D-04 | `memory/template.ts:126-136` 写入前校验返回包含模板 7 个栏目标题，不合规 502 且不写盘；写盘前把旧内容留一份（`.bak` 或另一列） | 模型回显一句时 → 502 且 MEMORY.md 不变 |
| A-14 | D-17 | `memory/realtime.ts:144-161` 解析失败记一条 debug/warn（含 personaId/userId），不再完全静默 | 零产出时 `system_logs` 有痕 |
| A-15 | D-12 | 适配器/`platforms/manager.ts` 在 `setState("error", …)` 处补一条 `logger.warn`；`restart` 对 error 态返回真实结果 | 假 token 建 Bot → 日志出现 1 条 warn |
| A-16 | D-32 / D-31 | `setup/service.ts:152-156` `modelsEnabled===0` 时 400；`routes/open-api.ts:30-35,48` 在 `!user` 时 403（`/me` 报 `enabled:false`） | 空库 complete → 400；删行后 `/v1/me` → 403 |
| A-17 | D-07 | `pages/Skills.tsx:85-94` 两个 Input 加 `autoComplete="off"`（Token 用 `new-password`）与无登录语义 `name`；`:68` 错误文案不回显原始输入值 | 点同步不再被自动填充；toast 不含输入值 |
| A-18 | D-19 / D-20 / D-34 / D-35 | `Dashboard.tsx:264-268` 合并为 `问题 {n} · {score} 分`、`StatLine` 加 `：`；`Models.tsx:209-218` `refreshingMeta` 时文案改"刷新中…"；`Settings.tsx:308-309` 去嵌套括号；`OpenApi.tsx:102` 用实际端口渲染 | a11y 树不再读出"问题 382 分"；刷新期间文案变化；示例端口正确 |

## B. 原「记录不修」清单 —— 本轮已收口

本节最初是「本轮不动」的记录。用户随后要求把剩余项全部修完并一次性提交，因此下列 5 条已全部落地（B-05 有一小部分仍待产品口径）。

| 编号 | 对应 | 结果 |
| --- | --- | --- |
| B-01 | D-22（吊销落库） | **已修**。迁移 `020_revoked_tokens` + `token-revocation` 改库实现 + 启动清理过期行。实测：进程 A 登录→登出→401；杀进程重启为进程 B，旧 token 仍 401 |
| B-02 | D-18（三层记忆时间键） | **已修**。稳定键改用区间结束日；月记忆给 30 天窗口；双周改为「有 three_day 就只用 three_day」。取舍：仅存在于 daily 的批次不再进双周，已在代码注释说明 |
| B-03 | D-13（时区统一） | **已修**。`clock.ts` 新增 `formatDateIn / startOfDayIn / endOfDayIn`，记忆取数窗口与提示词报时统一走 `settings.timezone`，改时区不再需要重启 |
| B-04 | D-15（删除加指纹） | **已修**。删除单条/清空后续增加内容指纹（sha256 前 16 位）：缺失 400、不匹配 409 且不删除。**破坏性契约**，管理端已同步（取指纹 + 409 刷新重试） |
| B-05 | D-27 / D-33（limit 语义、记忆文件白名单） | **已修**。`limit/offset` 非法值由静默夹取改为明确 400；记忆文件读写统一 3 文件白名单 |
| B-05 剩余 | D-21（同名对象区分） | **仍未做**。需先定产品口径（是否允许同名、UI 用 id 前缀还是别名），不宜边定边改 |

原「为什么不修」的技术理由已随修复失效（例如 B-03 担心的 `formatDate()` 调用点漏改，实际通过新增带时区参数的函数 + 全量替换完成，并有断言钉住）。

---

## C. 修复与验证结果（2026-12-12 当日收口）

本节是清单的闭环记录：哪些修了、怎么验证的、哪些没修以及为什么。修复提交为 `d8bbe87`（本轮主体）与其追加提交。

### C.1 A 清单（18 条）执行结果

独立验证（t35，未参与实现，实跑而非采信）：**16 条完全达成，2 条达成但验收措辞与实际行为不符，0 条未修**。
- 命令：`pnpm -r typecheck` exit 0；服务端单测 **248 / 248**（fail 0 / skipped 0）；`pnpm build` exit 0
- 回归：**既有测试零改动**（`git diff HEAD -- packages/server/test/` 为空），227 条基线全保留，248 = 227 + 21 新增
- 变异测试 3/3 变红后原样还原（工作区与验证前逐字节一致）
- 两条头部 bug 是**运行期真好了**，不只是改了代码：
  - A-10 生产 Cookie：5 组矩阵实测 —— prod+明文 http → cookie 无 Secure、无 HSTS、`/api/auth/me` **200**（修前 401）；伪造 `X-Forwarded-Proto` 在未设 `TRUST_PROXY` 时**不被采信**；`TRUST_PROXY=1` + `XFP:https` 时 cookie **带 Secure** 且发 HSTS → https 语义没有被牺牲
  - A-01 记忆日期：今天对话不传 date → `sourceDate=今天`（修前恒昨天）；传昨天且昨天无消息 → 正确返回「没有可总结的」；4 个非法日期全 400；同日 3 次 → 1 行且 `created_at` 未变；`cron/scheduler.ts:46` 未改动仍传 `-1`
- 保真度实测：A-12 导入从 **13% → 100.0%**（12,017 → 12,015 字）；A-11 的 `Max-Age` 真的跟随 `JWT_TTL=3s`

### C.2 三处措辞与实际不符，已裁定

| 项 | 实现者声称 | 实测 | 裁定 |
| --- | --- | --- | --- |
| A-08 非法时区 | 「返回 400」 | **200 + 静默丢弃**（值未落库） | 实现者过度声称。已追加修复：非法时区返回 400 并保证不产生部分写入 |
| A-16 停用用户的 `/me` | 清单「改什么」列写 `enabled:false`，「验收」列写 403 | 实现选前者（`/me` 200 + `enabled:false`，花钱的 `/chat` 403） | **接受实现、改验收措辞**：`/me` 返回状态比直接 403 更有用，是清单写错而非代码错 |
| A-03 限流 | 清单写「10 次后锁定」 | 429 出现在第 **12** 次（`count<=max`）；`Retry-After: 900` 来自 **IP 维度**，把 60s 的账号窗口盖住 | 核心目标达成（10 次错口令后**正确口令能登录**，修前不能）。残留：**同一出口 IP 的合法管理员仍可能被锁 15 分钟**，见 C.4 |

### C.3 文档缺口（已补）

`COOKIE_SECURE` 三态（auto/true/false）与 HSTS 联动已在代码中实现，但 `.env.example` 原本**完全没有记录该变量**，README 亦未提反代前提。已补写，并明确写出最容易踩的坑：

> 反向代理终止 TLS 时：必须设置 `TRUST_PROXY`，否则服务端看不到真实协议，`auto` 会把 https 请求当成 http，Cookie 不带 Secure。

不补这条，同一问题会以「https 部署却没有 Secure cookie」被再次当成新 bug 报回来。

### C.4 残留（B 清单收口后复核）

原先记在这里的三条已随 B 清单修复落地，不再是残留（A-03 的 IP 窗口遮蔽、D-15 的服务端无校验、A-13 的 `.bak` 分支未覆盖）。当前仍然成立的：

- **D-21 同名对象区分**：仍未做，需先定产品口径（是否允许同名、UI 用 id 前缀还是别名）
- **仪表盘排版小瑕疵**：`问题 3 ·82 分` 的「·」后缺空格（语义已正确，纯排版）
- **管理端 a11y**：A-17/A-18 只做了读码 + 构建产物核对，未做读屏实测
- **Conversations 指纹流程**：服务端有单测覆盖（缺失 400 / 不匹配 409），前端只做代码层对齐，未做浏览器点击 E2E（删除 → 409 → 刷新重试）
- **A-03 的取舍**：IP 窗口从 15min 降到 60s，限流强度下降为 10 次/分（可用 `LOGIN_RATE_WINDOW_MS` 收紧）
- **B-02 的取舍**：双周记忆改为优先 three_day，仅存在于 daily 的批次不再进双周
- **并行会话的 provider_headers 功能**：因共享 `migrate.ts` 与 admin `api.ts`/`types.ts`，随本批提交一并落地；本提交只保证整棵树可编译、可测，该功能的语义验证由那一侧负责

### C.5 本轮最重要的方法论收获

**「改坏实现让测试变红」这个证据本身可能是假的。** 本轮先后三次出现：t20 的断言恒真（计数两次都是 0）、t21 与 t33 的多行锚点未命中导致 replace 静默失败（测试仍绿，差点据此判定「测试有效」）。可靠做法是：单行锚点 + 写入后校验文件确实变了 + 事后 grep 无残留。评审与验证应把「变异是否真的生效」列为固定检查项。

---

# 附：本轮走查已确认正常的面（避免下游重复排查）

- **认证/会话**：登录 401/200 且响应体不含 token；未登录 401；登出即刻吊销（进程内）；登出幂等；`JWT_TTL=3s` 后 401；`TRUST_PROXY` 未设时伪造 `X-Forwarded-For` 无法绕过限流。
- **开放 API**：无 Key/bogus Key 401、停用 Key 401、停用用户 403、停用角色 403；限流第 61 次 429 且不影响其它 Key；空 message/超长 400；`personaId`/`userId` 覆盖无效（仍按 Key 绑定）；`/v1/conversation` 只见自己的会话。
- **SSE**：26 事件完整、两路并发不串台、客户端 abort 后服务健康且不写半截回复。
- **安全响应头**：`nosniff`/`DENY`/`no-referrer`/CSP 齐全（含 SSE 分支）；3 个实例全程无 5xx、无 `ERR_HTTP_HEADERS_SENT`、无未捕获异常。
- **会话管理**：300/420 条 detail 正常（400 上限裁剪、index 连续）；删单条后索引重排；清空后续；重置（`invalidated` 流水）；非法 index（`"abc"`/`-1`/`""`/`2.5`/`999999`）分别 400/404。
- **记忆文件**：写入→读回逐字一致、并发 PUT 无撕裂、reset 回自动生成、路径穿越 404、导入超限 413。
- **管理端**：设置保存真落库；空状态文案正确；客户端校验有效；审计日志（`audit`）类别已生效；一致性校验可用；敏感字段不回显（密码框 + 占位符）。
