// t33 实测 bug 修复的回归用例（A 清单服务端条目）。
//
// 初始化顺序：先设置 DATA_DIR、再动态 import，避免静态 import 让 config 提前求值
// 并把数据库写进仓库 data/（这个坑以前踩过）。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "personabot-t33-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

// ---------- A-01：手动触发日记忆默认「今天」，cron 仍跑昨天 ----------

test("parseTriggerDate：缺省 → null（调用方用今天）、非法 → invalid、合法 → 那天 00:00", async () => {
  const { parseTriggerDate } = await import("../src/routes/memories");

  assert.equal(parseTriggerDate(undefined), null, "未传应由调用方决定默认值");
  assert.equal(parseTriggerDate(""), null);
  assert.equal(parseTriggerDate("2026-12-12")?.getFullYear(), 2026);
  assert.equal(parseTriggerDate("2026-12-12")?.getMonth(), 11);
  assert.equal(parseTriggerDate("2026-12-12")?.getDate(), 12);
  assert.equal(parseTriggerDate("2026-12-12")?.getHours(), 0, "应是当天 00:00");

  for (const bad of ["2026-02-31", "2026-13-01", "12-12-2026", "abc", 20261212]) {
    assert.equal(parseTriggerDate(bad), "invalid", `应判非法：${String(bad)}`);
  }
});

// ---------- A-02：index 必须是数字或纯十进制数字串 ----------

test("parseMessageIndex：null/false/数组/十六进制/小数一律拒绝（曾会删掉第 0 条）", async () => {
  const { parseMessageIndex: parse } = await import("../src/routes/conversations");

  // 正常输入
  assert.equal(parse(0), 0);
  assert.equal(parse(3), 3);
  assert.equal(parse("2"), 2);

  // 松散强转时代的漏网输入（Number(null)===0 / Number(false)===0 / Number([2])===2 / Number("0x2")===2）
  for (const bad of [null, false, true, [2], { a: 1 }, "0x2", "2.5", "  ", "abc", -1, Number.NaN, Infinity]) {
    assert.equal(parse(bad), null, `应拒绝：${JSON.stringify(bad)}`);
  }
});

// ---------- A-03：登录限流只统计失败，且 allowed() 不消耗配额 ----------

test("RateLimiter.allowed：只读查询不增加计数；hit 达阈值后 allowed 变 false", async () => {
  const { RateLimiter } = await import("../src/utils/rateLimit");
  const limiter = new RateLimiter({ windowMs: 60_000, max: 2 });

  assert.equal(limiter.allowed("k"), true, "初始应允许");
  assert.equal(limiter.allowed("k"), true, "多次只读查询不放行失败计数");
  limiter.hit("k");
  assert.equal(limiter.allowed("k"), true, "1 次失败仍在阈值内");
  limiter.hit("k");
  assert.equal(limiter.allowed("k"), true, "2 次失败=阈值，仍允许（<=max）");
  limiter.hit("k");
  assert.equal(limiter.allowed("k"), false, "超过阈值后拒绝");
  limiter.reset("k");
  assert.equal(limiter.allowed("k"), true, "reset 后恢复");
});

// ---------- A-11：cookie maxAge 由 JWT_TTL 派生 ----------

test("tokenTtlSeconds：JWT_TTL 各单位的秒数换算", async () => {
  const { tokenTtlSeconds } = await import("../src/routes/auth");
  assert.equal(tokenTtlSeconds("7d"), 7 * 86400);
  assert.equal(tokenTtlSeconds("12h"), 12 * 3600);
  assert.equal(tokenTtlSeconds("30m"), 30 * 60);
  assert.equal(tokenTtlSeconds("45s"), 45);
  assert.equal(tokenTtlSeconds("3s"), 3, "JWT_TTL=3s 时 cookie 也该是 3 秒");
  assert.equal(tokenTtlSeconds("900"), 900, "纯数字按秒");
  // 解析不出来时退回 7 天，而不是 0（0 会让 cookie 立即失效）
  assert.equal(tokenTtlSeconds("nonsense"), 7 * 86400);
  assert.equal(tokenTtlSeconds(""), 7 * 86400);
});

// ---------- A-10：COOKIE_SECURE 解析 ----------

test("parseCookieSecure：auto/true/false 与常见写法的映射", async () => {
  const { parseCookieSecure } = await import("../src/config");
  assert.equal(parseCookieSecure("auto"), "auto");
  assert.equal(parseCookieSecure(""), "auto", "默认必须是 auto，不能退化成 true");
  assert.equal(parseCookieSecure("TRUE"), true);
  assert.equal(parseCookieSecure("1"), true);
  assert.equal(parseCookieSecure("false"), false);
  assert.equal(parseCookieSecure("0"), false);
});

// ---------- A-08：时区校验 ----------

test("isValidTimezone：合法 IANA 通过，非法值拒绝", async () => {
  const { isValidTimezone } = await import("../src/routes/settings");
  assert.equal(isValidTimezone("Asia/Shanghai"), true);
  assert.equal(isValidTimezone("America/New_York"), true);
  assert.equal(isValidTimezone("Etc/GMT+12"), true);
  assert.equal(isValidTimezone("server"), true, "跟随服务器的别名要接受");
  assert.equal(isValidTimezone("Mars/Olympus"), false);
  assert.equal(isValidTimezone(""), false);
});

test("clock：非法时区时 timezone 与 utcOffsetMinutes 必须自洽（不再一个回退一个返回 0）", async () => {
  const { systemClock } = await import("../src/utils/clock");
  const snap = systemClock.snapshot("Mars/Olympus");
  // 回退到服务器本地时区后，offset 必须是该时区的真实偏移，而不是硬编码 0。
  const localOffset = -new Date().getTimezoneOffset();
  if (snap.timezone) {
    const real = systemClock.snapshotAt(Date.now(), snap.timezone).utcOffsetMinutes;
    assert.equal(snap.utcOffsetMinutes, real, "回退后的偏移必须与回退后的时区一致");
  }
  // 合法时区仍要正确
  assert.equal(systemClock.snapshot("Asia/Shanghai").utcOffsetMinutes, 480);
  assert.ok(!Number.isNaN(localOffset));
});

// ---------- A-07：数值设置 clamp ----------

test("coerceSettingValue：数值越界被 clamp 到边界，非有限数被拒", async () => {
  const { coerceSettingValue } = await import("../src/settings/service");

  assert.equal(coerceSettingValue("dailyMessageHour", 99), "23", "小时上限 23");
  assert.equal(coerceSettingValue("dailyMessageHour", -1), "0", "小时下限 0");
  assert.equal(coerceSettingValue("tokenDailyBudget", -100), "0");
  assert.equal(coerceSettingValue("conversationMaxMessages", -5), "10", "条数下限 10");
  assert.equal(coerceSettingValue("agentShellTimeoutMs", -1), "1000");
  assert.equal(coerceSettingValue("memoryCoreImportance", 1e9), "10", "重要度上限 10");
  // 未定义区间的键保持原样
  assert.equal(coerceSettingValue("adminPort", 4006), "4006");
  // 非有限数拒绝
  assert.equal(coerceSettingValue("dailyMessageHour", "abc"), null);
  assert.equal(coerceSettingValue("dailyMessageHour", Number.NaN), null);
  // 布尔与字符串不受影响
  assert.equal(coerceSettingValue("splitMessages", true), "true");
});

// ---------- A-09：Bot 字段校验 ----------

test("validateBotName / validatePlatformField / validateProactiveMax：边界都拒绝", async () => {
  const { validateBotName, validatePlatformField, validateProactiveMax } = await import("../src/routes/bots");

  assert.equal(validateBotName("ok"), null);
  assert.equal(validateBotName("   "), "Bot 名称必填", "纯空格必须拒绝（旧实现放行）");
  assert.equal(validateBotName(""), "Bot 名称必填");
  assert.equal(validateBotName(undefined), "Bot 名称必填");
  assert.ok(validateBotName("长".repeat(65)), "65 字符要拒绝");
  assert.equal(validateBotName("长".repeat(64)), null, "64 字符允许");

  assert.equal(validatePlatformField("telegram"), null);
  assert.ok(validatePlatformField("myspace")?.includes("不支持的平台"), "未知平台要明确报错");
  assert.ok(validatePlatformField(["telegram"]), "数组要拒绝");
  assert.equal(validatePlatformField(undefined), null, "缺失交给必填项校验");

  assert.equal(validateProactiveMax(undefined), null);
  assert.equal(validateProactiveMax(3), null);
  assert.ok(validateProactiveMax(-5));
  assert.ok(validateProactiveMax(0));
  assert.ok(validateProactiveMax(999999));
  assert.equal(validateProactiveMax("5"), null, "数字串按数字处理");
});

// ---------- A-04 / A-13：模板整理 ----------

test("missingTemplateSections：栏目缺一不可；完整输出才算合规", async () => {
  const { missingTemplateSections, MEMORY_TEMPLATE, TEMPLATE_SECTIONS } = await import("../src/memory/template");

  assert.deepEqual(missingTemplateSections(MEMORY_TEMPLATE), [], "模板自身必然完整");
  // 模型只回显一句话（实测发生过：1790 字档案被 151 字覆盖）
  const echo = missingTemplateSections("好的，我已经整理好了。");
  assert.equal(echo.length, TEMPLATE_SECTIONS.length, "一句话输出应报告全部栏目缺失");
  // 缺一个栏目
  const partial = MEMORY_TEMPLATE.replace("## 六、重要事件时间线", "## 其他");
  assert.deepEqual(missingTemplateSections(partial), ["## 六、重要事件时间线"]);
});

// ---------- A-12：导入 fallback 不再截断 ----------

test("splitIntoChunks：长文本按片切分且总量不丢", async () => {
  const { splitIntoChunks } = await import("../src/memory/importer");

  const text = "字".repeat(4000);
  const chunks = splitIntoChunks(text, 1500);
  assert.ok(chunks.length >= 3, `4000 字应切成多片，实际 ${chunks.length}`);
  assert.equal(chunks.join("").length, 4000, "切片总长必须等于原文，不能丢字");

  const short = splitIntoChunks("短文本", 1500);
  assert.deepEqual(short, ["短文本"]);
  assert.deepEqual(splitIntoChunks("   ", 1500), [], "空白不产出条目");
});

// ---------- A-05：upsert 不重写 created_at ----------

test("memoryRepo.upsert：同日重复写入不改 created_at（只改内容）", async () => {
  const { memoryRepo } = await import("../src/db/repos/memories");
  const personaId = "p_t33_a05";
  const userId = "u_t33_a05";

  const first = memoryRepo.upsert({
    personaId,
    userId,
    type: "daily",
    content: "第一版内容",
    sourceDate: "2026-12-12",
  });
  const createdAt = first.createdAt;

  await new Promise((r) => setTimeout(r, 15));

  const second = memoryRepo.upsert({
    personaId,
    userId,
    type: "daily",
    content: "第二版内容",
    sourceDate: "2026-12-12",
  });

  assert.equal(second.content, "第二版内容", "内容应更新");
  assert.equal(second.createdAt, createdAt, "created_at 必须保持首次创建时间");
  assert.equal(second.id, first.id, "同键应复用同一行");
});

// ---------- A-06：extractJson 容错 ----------

test("extractJson：能从围栏与解释性文字中抠出 JSON", async () => {
  const { extractJson } = await import("../src/utils/json");

  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('好的，结果如下：\n```json\n{"a":2}\n```\n希望有帮助'), { a: 2 });
  assert.deepEqual(extractJson('前面说明 {"a":3} 后面说明'), { a: 3 });
  assert.equal(extractJson("完全没有 JSON"), null);
  assert.equal(extractJson(""), null);
});

// ---------- A-16：开放 API 用户缺失必须拒绝 ----------

test("setup 状态：空库 modelsEnabled 为 0（complete 应被拒绝的前置条件）", async () => {
  const { setupService } = await import("../src/setup/service");
  const status = setupService.status();
  assert.equal(status.counts.modelsEnabled, 0, "空库不该有启用模型，路由据此返回 400");
});
