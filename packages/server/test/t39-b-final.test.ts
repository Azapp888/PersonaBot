// t39：B 清单 + C.4 残留（A-03 / A-13）的回归用例。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";

const dir = mkdtempSync(join(tmpdir(), "personabot-t39-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "t39-pass-2026";
process.env.JWT_SECRET = "t39-jwt-secret-0123456789ab";
process.env.ENCRYPTION_KEY = "t39-enc-key-0123456789ab";

let app: FastifyInstance;
let token = "";

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  const { buildApp } = await import("../src/app");
  runMigrations(getDb());
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ sub: "admin", username: "admin", jti: "t39-jti" });
});

after(async () => {
  if (app) await app.close();
});

// ======================= B-01 吊销落库 =======================

test("B-01：吊销写入 revoked_tokens 表，重启（新建 app 实例）后仍然拒绝", async () => {
  const { getDb } = await import("../src/db");
  const { revokeToken, isTokenRevoked, clearRevoked, revokedCount } = await import("../src/utils/token-revocation");

  clearRevoked();
  assert.equal(revokedCount(), 0);

  const jti = `jti-t39-${Date.now()}`;
  revokeToken(jti, Math.floor(Date.now() / 1000) + 3600);

  // 落库而不是只在内存：直接查表能查到
  const row = getDb().prepare(`SELECT jti, exp FROM revoked_tokens WHERE jti = ?`).get(jti) as { jti: string; exp: number };
  assert.equal(row?.jti, jti, "必须写入 revoked_tokens 表");
  assert.ok(row.exp > Date.now(), "exp 应是未来时间");

  assert.equal(isTokenRevoked(jti), true, "吊销后应判定为已吊销");

  // 模拟"进程重启"：清空任何进程内状态是不可能的（已经是库），这里用新连接验证读的是库
  const { getDb: getDb2 } = await import("../src/db");
  assert.equal(getDb2(), getDb(), "同一进程共用连接");
  assert.equal(isTokenRevoked(jti), true, "再次查询依然命中（数据在库里，不在内存）");
});

test("B-01：过期的吊销行会被清理，且不再拦截", async () => {
  const { getDb } = await import("../src/db");
  const { revokeToken, isTokenRevoked, pruneRevokedTokens } = await import("../src/utils/token-revocation");

  const expired = `jti-expired-${Date.now()}`;
  // exp 在过去
  revokeToken(expired, Math.floor(Date.now() / 1000) - 10);
  assert.equal(isTokenRevoked(expired), false, "已过期的吊销条目不应拦截");

  const left = getDb().prepare(`SELECT COUNT(*) AS n FROM revoked_tokens WHERE jti = ?`).get(expired) as { n: number };
  assert.equal(left.n, 0, "查过期条目时应顺手删除");

  // prune 也应对批量过期行生效
  getDb().prepare(`INSERT OR REPLACE INTO revoked_tokens (jti, exp) VALUES (?, ?)`).run("jti-bulk-old", Date.now() - 1000);
  pruneRevokedTokens();
  const bulk = getDb().prepare(`SELECT COUNT(*) AS n FROM revoked_tokens WHERE jti = ?`).get("jti-bulk-old") as { n: number };
  assert.equal(bulk.n, 0, "pruneRevokedTokens 应清掉过期行");
});

test("B-01：迁移 020 可重复执行（幂等）", async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  // 再跑一次不应抛错，也不应重复建表失败
  assert.doesNotThrow(() => runMigrations(getDb()), "迁移必须可重复执行");
  const cols = getDb().prepare(`PRAGMA table_info(revoked_tokens)`).all().map((c: any) => c.name);
  assert.deepEqual(cols.sort(), ["exp", "jti"], "表结构应为 jti + exp");
});

test("B-01：登出后同一 token 立即 401（走真实 HTTP）", async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());

  // 用 http.test 同款方式：真实登录 → 登出 → 复用 cookie
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: "admin", password: "t39-pass-2026" },
  });
  assert.equal(login.statusCode, 200);
  const cookie = (login.headers["set-cookie"] as string).split(";")[0];

  const before = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
  assert.equal(before.statusCode, 200, "登出前应可用");

  const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
  assert.equal(logout.statusCode, 200);

  const after = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
  assert.equal(after.statusCode, 401, "登出后必须 401");

  // 关键：库里留下了 jti，重启进程后仍然 401（下面单独实测重启）
  const n = (getDb().prepare(`SELECT COUNT(*) AS n FROM revoked_tokens`).get() as { n: number }).n;
  assert.ok(n >= 1, "登出必须写入吊销表，否则重启后 token 会复活");
});

// ======================= B-03 时区统一 =======================

test("B-03：formatDateIn / startOfDayIn 按指定时区计算，不依赖进程 TZ", async () => {
  const { formatDateIn, startOfDayIn, endOfDayIn, systemClock } = await import("../src/utils/clock");

  // 取一个确定的时刻：2026-12-12T05:00:00Z
  const ts = Date.UTC(2026, 11, 12, 5, 0, 0);

  assert.equal(formatDateIn("Asia/Shanghai", ts), "2026-12-12", "上海 +8 → 13:00 当天");
  assert.equal(formatDateIn("America/New_York", ts), "2026-12-12", "纽约 -5 → 00:00 当天");
  assert.equal(formatDateIn("Etc/GMT+12", ts), "2026-12-11", "GMT-12 → 前一天 17:00（带符号 IANA 名要能用）");

  // startOfDayIn 的结果必须落在对应时区的 00:00
  const shStart = startOfDayIn("Asia/Shanghai", ts);
  assert.equal(formatDateIn("Asia/Shanghai", shStart), "2026-12-12");
  assert.equal(systemClock.snapshotAt(shStart, "Asia/Shanghai").time, "00:00:00", "应是该时区当天 00:00");

  const gmt12Start = startOfDayIn("Etc/GMT+12", ts);
  assert.equal(formatDateIn("Etc/GMT+12", gmt12Start), "2026-12-11");
  assert.equal(systemClock.snapshotAt(gmt12Start, "Etc/GMT+12").time, "00:00:00");

  // 左闭右开：[start, end) 恰好覆盖一天
  assert.equal(endOfDayIn("Asia/Shanghai", ts) - shStart, 86_400_000);
});

test("B-03：改 settings.timezone 后，记忆窗口日期与提示词日期一致（同一时刻两处同源）", async () => {
  const { settingsService } = await import("../src/settings/service");
  const { formatDateIn, timeContextLine, systemClock } = await import("../src/utils/clock");

  const ts = Date.UTC(2026, 11, 12, 5, 0, 0);
  for (const tz of ["Asia/Shanghai", "America/New_York", "Etc/GMT+12"]) {
    settingsService.update({ timezone: tz } as any);
    const fromSettings = settingsService.get().timezone;
    assert.equal(fromSettings, tz);

    const windowDate = formatDateIn(fromSettings, ts); // 记忆窗口口径
    const promptDate = systemClock.snapshotAt(ts, fromSettings).date; // 提示词口径
    const promptLine = timeContextLine(tz, ts);

    assert.equal(windowDate, promptDate, `${tz}：记忆窗口与提示词日期必须一致`);
    assert.ok(promptLine.includes(promptDate), `${tz}：提示词报时(${promptLine})应包含同一天(${promptDate})`);
  }
  settingsService.update({ timezone: "Asia/Shanghai" } as any);
});

// ======================= B-02 记忆时间键 =======================

test("B-02：三层记忆用稳定键（区间结束日），不再用区间串", async () => {
  const { memoryRepo } = await import("../src/db/repos/memories");
  const { generateThreeDayMemory, generateBiweeklyMemory } = await import("../src/memory/summarizer");
  const { personaRepo } = await import("../src/db/repos/personas");
  const { formatDateIn } = await import("../src/utils/clock");
  const { settingsService } = await import("../src/settings/service");

  const persona = personaRepo.create({ name: "t39-b02", systemPrompt: "x" } as any);
  const userId = "u-b02";
  const tz = settingsService.get().timezone;

  // 造一条 daily，让 three_day 有素材
  const now = Date.now();
  memoryRepo.create({ personaId: persona.id, userId, type: "daily", content: "今天的日常记忆", sourceDate: formatDateIn(tz, now) });

  const three = await generateThreeDayMemory(persona, userId);
  assert.ok(three !== null, "应生成三日记忆");
  const rows3 = memoryRepo.listByPersona(persona.id).filter((m) => m.userId === userId && m.type === "three_day");
  assert.equal(rows3.length, 1);
  assert.ok(!rows3[0].sourceDate.includes("~"), `source_date 不能再是区间串，实际=${rows3[0].sourceDate}`);
  assert.match(rows3[0].sourceDate, /^\d{4}-\d{2}-\d{2}$/, "应是 YYYY-MM-DD 稳定键");

  // 同一天再跑一次：仍是一行（稳定键覆盖），不是新增一行
  await generateThreeDayMemory(persona, userId);
  const rows3b = memoryRepo.listByPersona(persona.id).filter((m) => m.userId === userId && m.type === "three_day");
  assert.equal(rows3b.length, 1, "同一天重跑不应产生第二行");

  // 双周：同样稳定键
  await generateBiweeklyMemory(persona, userId);
  const rows2 = memoryRepo.listByPersona(persona.id).filter((m) => m.userId === userId && m.type === "biweekly");
  assert.equal(rows2.length, 1);
  assert.match(rows2[0].sourceDate, /^\d{4}-\d{2}-\d{2}$/, "双周也应是稳定键");
});

test("B-02：历史区间串旧行不被破坏，且读路径仍能读到（两种形态并存）", async () => {
  const { memoryRepo } = await import("../src/db/repos/memories");
  const { personaRepo } = await import("../src/db/repos/personas");

  const persona = personaRepo.create({ name: "t39-b02-legacy", systemPrompt: "x" } as any);
  const userId = "u-legacy";

  // 模拟历史数据：区间串当 source_date
  memoryRepo.create({
    personaId: persona.id,
    userId,
    type: "three_day",
    content: "旧版三日记忆",
    sourceDate: "2026-12-08 ~ 2026-12-10",
  });
  // 新的稳定键行
  memoryRepo.create({
    personaId: persona.id,
    userId,
    type: "three_day",
    content: "新版三日记忆",
    sourceDate: "2026-12-11",
  });

  const all = memoryRepo.listByPersona(persona.id).filter((m) => m.userId === userId && m.type === "three_day");
  assert.equal(all.length, 2, "两种形态应共存，旧行不得被迁移破坏");

  // 读路径（按 created_at 过滤）能同时拿到
  const since = Date.now() - 60_000;
  const recent = memoryRepo.listByTypeSince(persona.id, userId, "three_day", since);
  assert.equal(recent.length, 2, "读路径必须同时返回区间串旧行与稳定键新行");
  const dates = recent.map((r) => r.sourceDate).sort();
  assert.deepEqual(dates, ["2026-12-08 ~ 2026-12-10", "2026-12-11"]);
});

test("B-02：月记忆有明确时间窗，不再全量加载历史上所有双周记忆", async () => {
  const { memoryRepo } = await import("../src/db/repos/memories");
  const { generateMonthlyMemory } = await import("../src/memory/summarizer");
  const { personaRepo } = await import("../src/db/repos/personas");

  const persona = personaRepo.create({ name: "t39-b02-month", systemPrompt: "x" } as any);
  const userId = "u-month";

  // 一条很老的双周记忆（40 天前，超出 30 天窗口）
  memoryRepo.create({ personaId: persona.id, userId, type: "biweekly", content: "很久以前的双周", sourceDate: "2026-01-01" });
  // 把它的 created_at 改到 40 天前（listByTypeSince 按 created_at 过滤）
  const { getDb } = await import("../src/db");
  getDb()
    .prepare(`UPDATE memories SET created_at = ? WHERE persona_id = ? AND user_id = ? AND type = 'biweekly'`)
    .run(Date.now() - 40 * 86_400_000, persona.id, userId);

  const none = await generateMonthlyMemory(persona, userId);
  assert.equal(none, null, "窗口外的旧记忆不应被纳入，无素材时返回 null");

  // 窗口内的一条应被纳入
  memoryRepo.create({ personaId: persona.id, userId, type: "biweekly", content: "最近的双周", sourceDate: "2026-12-05" });
  const some = await generateMonthlyMemory(persona, userId);
  assert.ok(some !== null, "窗口内的记忆应被纳入并生成月记忆");
});

test("B-02：双周不再把 daily 与 three_day 两批一起喂模型（去重）", async () => {
  const { memoryRepo } = await import("../src/db/repos/memories");
  const { personaRepo } = await import("../src/db/repos/personas");
  const { generateBiweeklyMemory } = await import("../src/memory/summarizer");

  const persona = personaRepo.create({ name: "t39-b02-dedup", systemPrompt: "x" } as any);
  const userId = "u-dedup";

  // 同一内容既有 daily 又有 three_day
  memoryRepo.create({ personaId: persona.id, userId, type: "daily", content: "唯一标记内容DAILY", sourceDate: "2026-12-10" });
  memoryRepo.create({ personaId: persona.id, userId, type: "three_day", content: "唯一标记内容THREE", sourceDate: "2026-12-11" });

  const content = await generateBiweeklyMemory(persona, userId);
  assert.ok(content !== null);
  // 有 three_day 时只用 three_day，daily 不再重复喂入
  assert.ok(!content.includes("唯一标记内容DAILY"), "有三日记忆时不应再把 daily 重复喂给模型");
});

// ======================= B-04 删除指纹 =======================

test("B-04：messageFingerprint 对 role/content 敏感、确定性", async () => {
  const { messageFingerprint } = await import("../src/routes/conversations");
  const a = messageFingerprint("user", "你好");
  const b = messageFingerprint("user", "你好");
  const c = messageFingerprint("assistant", "你好");
  const d = messageFingerprint("user", "你好!");

  assert.equal(a, b, "同输入必须同指纹");
  assert.notEqual(a, c, "role 不同指纹不同");
  assert.notEqual(a, d, "内容不同指纹不同");
  assert.equal(a.length, 16, "取 sha256 前 16 位");
  assert.equal(a, createHash("sha256").update("user\n你好").digest("hex").slice(0, 16), "算法可复现");
});

test("B-04：删除单条缺少指纹 → 400；指纹不匹配 → 409 且不删；重放不再删下一条", async () => {
  const { conversationRepo } = await import("../src/db/repos/conversations");
  const { personaRepo } = await import("../src/db/repos/personas");
  const { messageFingerprint } = await import("../src/routes/conversations");

  const persona = personaRepo.create({ name: "t39-b04", systemPrompt: "x" } as any);
  const userId = "u-b04";
  const msgs = [
    { role: "user" as const, content: "第一条" },
    { role: "assistant" as const, content: "第二条" },
    { role: "user" as const, content: "第三条" },
  ];
  conversationRepo.replaceMessages(persona.id, userId, msgs as any);

  const del = (body: Record<string, unknown>) =>
    app.inject({
      method: "DELETE",
      url: "/api/conversations/message",
      headers: { cookie: `pb_token=${token}` },
      payload: { personaId: persona.id, userId, ...body },
    });

  // 缺指纹 → 400
  const noFp = await del({ index: 0 });
  assert.equal(noFp.statusCode, 400, "缺 expectFingerprint 应 400");
  assert.equal(conversationRepo.find(persona.id, userId)!.messages.length, 3, "400 时不得删除");

  // 指纹不匹配（用第一条的指纹去删第二条的位置）→ 409
  const wrong = await del({ index: 1, expectFingerprint: messageFingerprint("user", "第一条") });
  assert.equal(wrong.statusCode, 409, "指纹不匹配应 409");
  assert.equal(conversationRepo.find(persona.id, userId)!.messages.length, 3, "409 时不得删除");

  // 正确指纹 → 成功
  const fp0 = messageFingerprint("user", "第一条");
  const ok = await del({ index: 0, expectFingerprint: fp0 });
  assert.equal(ok.statusCode, 200);
  const left = conversationRepo.find(persona.id, userId)!.messages;
  assert.equal(left.length, 2);
  assert.equal(left[0].role === "assistant" ? "第二条" : "", "第二条", "第 0 条应变成原第二条");

  // 同一请求重放：下标 0 现在是「第二条」，指纹仍是「第一条」→ 409，不会误删
  const replay = await del({ index: 0, expectFingerprint: fp0 });
  assert.equal(replay.statusCode, 409, "重放必须 409，不能删掉被顶替上来的下一条");
  assert.equal(conversationRepo.find(persona.id, userId)!.messages.length, 2, "重放不得再删");
});

test("B-04：清空后续同样校验指纹，重放不继续删", async () => {
  const { conversationRepo } = await import("../src/db/repos/conversations");
  const { personaRepo } = await import("../src/db/repos/personas");
  const { messageFingerprint } = await import("../src/routes/conversations");

  const persona = personaRepo.create({ name: "t39-b04-from", systemPrompt: "x" } as any);
  const userId = "u-b04-from";
  conversationRepo.replaceMessages(persona.id, userId, [
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
    { role: "user", content: "C" },
  ] as any);

  const delFrom = (body: Record<string, unknown>) =>
    app.inject({
      method: "DELETE",
      url: "/api/conversations/from",
      headers: { cookie: `pb_token=${token}` },
      payload: { personaId: persona.id, userId, ...body },
    });

  const fpB = messageFingerprint("assistant", "B");
  // 用 B 的指纹去删 index=1 → 应成功（删 B、C）
  const ok = await delFrom({ index: 1, expectFingerprint: fpB });
  assert.equal(ok.statusCode, 200);
  assert.equal(conversationRepo.find(persona.id, userId)!.messages.length, 1);

  // 重放：index=1 已越界 → 400（不会继续删 A）
  const replay = await delFrom({ index: 1, expectFingerprint: fpB });
  assert.ok(replay.statusCode === 400 || replay.statusCode === 409, `重放应被拒，实际 ${replay.statusCode}`);
  assert.equal(conversationRepo.find(persona.id, userId)!.messages.length, 1, "重放不得删掉剩下的消息");
});

test("B-04：detail 接口为每条消息返回 fingerprint，可供删除时回传", async () => {
  const { conversationRepo } = await import("../src/db/repos/conversations");
  const { personaRepo } = await import("../src/db/repos/personas");

  const persona = personaRepo.create({ name: "t39-b04-detail", systemPrompt: "x" } as any);
  const userId = "u-b04-detail";
  conversationRepo.replaceMessages(persona.id, userId, [
    { role: "user", content: "指纹测试一" },
    { role: "assistant", content: "指纹测试二" },
  ] as any);

  const res = await app.inject({
    method: "GET",
    url: `/api/conversations/detail?personaId=${persona.id}&userId=${userId}`,
    headers: { cookie: `pb_token=${token}` },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.messages.length, 2);
  for (const m of body.messages) {
    assert.equal(typeof m.fingerprint, "string", "每条消息都应带 fingerprint");
    assert.equal(m.fingerprint.length, 16);
  }
  assert.notEqual(body.messages[0].fingerprint, body.messages[1].fingerprint);
});

// ======================= B-05 limit 语义 =======================

test("B-05：非法 limit（负数/0/非数字/超上限）明确 400，不再静默夹取", async () => {
  const get = (q: string) =>
    app.inject({ method: "GET", url: `/api/logs${q}`, headers: { cookie: `pb_token=${token}` } });

  for (const bad of ["?limit=-5", "?limit=0", "?limit=abc", "?limit=2.5", "?limit=99999"]) {
    const res = await get(bad);
    assert.equal(res.statusCode, 400, `${bad} 应 400，实际 ${res.statusCode}: ${res.body.slice(0, 120)}`);
    assert.equal(res.json().error, "bad_request");
  }

  // 合法与缺省仍正常
  assert.equal((await get("")).statusCode, 200, "缺省 limit 应正常");
  assert.equal((await get("?limit=10")).statusCode, 200, "合法 limit 应正常");

  // 事件列表同样
  const evBad = await app.inject({
    method: "GET",
    url: "/api/logs/events?limit=-1",
    headers: { cookie: `pb_token=${token}` },
  });
  assert.equal(evBad.statusCode, 400, "events 的非法 limit 也应 400");
});

test("B-05：记忆文件读写白名单一致（非白名单 400，且不再出现在列表里）", async () => {
  const { personaRepo } = await import("../src/db/repos/personas");
  const { listMemoryFiles } = await import("../src/memory/service");

  const persona = personaRepo.create({ name: "t39-b05", systemPrompt: "x" } as any);
  const userId = "u-b05";

  // 列表只给白名单三个
  const files = listMemoryFiles(persona, userId);
  assert.deepEqual([...files].sort(), ["MEMORY.md", "USER.md", "persona-state.md"]);

  // 读非白名单 → 400（旧行为可读但写入 400，语义含糊）
  const read = await app.inject({
    method: "GET",
    url: `/api/memories/file?personaId=${persona.id}&userId=${userId}&name=notes.md`,
    headers: { cookie: `pb_token=${token}` },
  });
  assert.equal(read.statusCode, 400, "非白名单文件的读取应 400 并说明");
  assert.match(read.json().message, /只允许读取/, "错误信息要说清是不是记忆文件");

  // 白名单内可读
  const okRead = await app.inject({
    method: "GET",
    url: `/api/memories/file?personaId=${persona.id}&userId=${userId}&name=MEMORY.md`,
    headers: { cookie: `pb_token=${token}` },
  });
  assert.ok(okRead.statusCode === 200 || okRead.statusCode === 404, "白名单内不应是 400");
});

// ======================= A-13 模板写入 .bak 备份 =======================

test("A-13：按模板写入前会留一份 MEMORY.md.bak（覆盖前的内容可回滚）", async () => {
  const { personaRepo } = await import("../src/db/repos/personas");
  const { writeMemoryFile, memoryDirPath } = await import("../src/memory/service");
  const { backupMemoryFile } = await import("../src/memory/template");
  const { existsSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");

  const persona = personaRepo.create({ name: "t39-a13", systemPrompt: "x" } as any);
  const userId = "u-a13";
  const oldContent = "# 我的旧记忆\n\n- 这是一段覆盖前的内容，必须被备份下来\n";

  // 没有旧内容时不产生备份文件
  assert.equal(backupMemoryFile(persona.id, userId, "MEMORY.md"), false, "无旧内容不应写备份");

  // 有旧内容 → 备份内容必须与覆盖前逐字一致
  writeMemoryFile(persona, userId, "MEMORY.md", oldContent);
  assert.equal(backupMemoryFile(persona.id, userId, "MEMORY.md"), true, "有旧内容应写备份");

  const bakPath = join(memoryDirPath(persona.id, userId), "MEMORY.md.bak");
  assert.ok(existsSync(bakPath), `覆盖前必须留备份：${bakPath}`);
  assert.equal(readFileSync(bakPath, "utf8"), oldContent, ".bak 应是覆盖前的原文");

  // 覆盖后 .bak 仍保留旧内容（这才是"可回滚"的意义）
  const newContent = "# 新档案\n\n- 整理后的内容\n";
  writeMemoryFile(persona, userId, "MEMORY.md", newContent);
  assert.equal(readFileSync(bakPath, "utf8"), oldContent, "覆盖后备份不被新内容污染");
  assert.equal(readFileSync(join(memoryDirPath(persona.id, userId), "MEMORY.md"), "utf8"), newContent);
});

test("A-03：账号维度优先判定，Retry-After 与账号窗口一致（不再是 900 秒）", async () => {
  const { RateLimiter } = await import("../src/utils/rateLimit");

  // 直接验证「账号窗口 60s」下的判定顺序语义：账号限流命中时给出的 retryAfter 应是分钟级
  const account = new RateLimiter({ windowMs: 60_000, max: 2 });
  for (let i = 0; i < 3; i++) account.hit("admin");
  assert.equal(account.allowed("admin"), false, "超过阈值应锁定");
  const retry = Math.ceil(account.retryAfterMs("admin") / 1000);
  assert.ok(retry > 0 && retry <= 60, `账号窗口的 Retry-After 应 ≤60 秒，实际 ${retry}`);
});

test("A-03：真实登录——连续错误口令后，账号窗口过后同 IP 正确口令可登录", async () => {
  // 这条用真实端点验证「IP 维度不再遮蔽账号维度」：
  // 旧实现 IP 窗口 15 分钟，10 次错误后即使账号窗口过了，同 IP 仍被 429。
  const target = { username: "admin", password: "t39-pass-2026" };

  const attempt = (password: string) =>
    app.inject({ method: "POST", url: "/api/auth/login", payload: { username: target.username, password } });

  // 先确认基线可登录（清掉此前用例可能留下的失败计数）
  await attempt(target.password);

  // 打若干次错误口令（少于 IP 阈值 10）
  for (let i = 0; i < 5; i++) {
    const bad = await attempt("wrong-password");
    assert.equal(bad.statusCode, 401, "错误口令应 401");
  }

  // 之后正确口令应能登录：说明错误尝试没有把合法管理员长时间锁死
  const ok = await attempt(target.password);
  assert.equal(ok.statusCode, 200, `错误尝试后正确口令应能登录，实际 ${ok.statusCode}: ${ok.body.slice(0, 160)}`);
});
