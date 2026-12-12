// t38：非法时区必须 400 明确失败，而不是 200 + 静默丢弃；且不得产生部分写入。
//
// 背景：t33 对 A-08 的实现只做了「非法值 push 到 invalid 后 continue」，
// 于是 PUT /api/settings {timezone:"Mars/Olympus"} 返回 200，回读仍是旧值 —— 调用方
// 以为保存成功。同一请求里其它字段还会照常落库，形成「200 + 部分写入」。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

const dir = mkdtempSync(join(tmpdir(), "personabot-t38-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "t38-pass-2026";
process.env.JWT_SECRET = "t38-jwt-secret-0123456789ab";
process.env.ENCRYPTION_KEY = "t38-enc-key-0123456789ab";

let app: FastifyInstance;
let token = "";

const put = (body: unknown) =>
  app.inject({
    method: "PUT",
    url: "/api/settings",
    headers: { cookie: `pb_token=${token}` },
    payload: body as any,
  });

const getSettings = async () => (await app.inject({ method: "GET", url: "/api/settings", headers: { cookie: `pb_token=${token}` } })).json();

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  const { buildApp } = await import("../src/app");

  runMigrations(getDb());
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ sub: "admin", username: "admin", jti: "t38-jti" });
});

after(async () => {
  if (app) await app.close();
});

// ---------- 非法时区：400 + 可读 message ----------

test("非法时区 → 400，message 可读，且不落库", async () => {
  const before = await getSettings();
  const res = await put({ timezone: "Mars/Olympus" });

  assert.equal(res.statusCode, 400, "非法时区必须 400（旧行为是 200 + 静默丢弃）");
  const body = res.json();
  assert.equal(body.error, "bad_request");
  assert.ok(typeof body.message === "string" && body.message.length > 0, "必须有可读 message");
  assert.match(body.message, /时区|IANA/, `message 应点明时区问题，实际：${body.message}`);
  assert.deepEqual(body.invalid, ["timezone"]);

  const after = await getSettings();
  assert.equal(after.timezone, before.timezone, "非法值不得改变原时区");
});

test("非法时区与其它字段同批 → 整批拒绝，其它字段也不落库（无部分写入）", async () => {
  const before = await getSettings();
  const targetHour = before.dailyMessageHour === 7 ? 8 : 7;

  const res = await put({ timezone: "Mars/Olympus", dailyMessageHour: targetHour });
  assert.equal(res.statusCode, 400);

  const after = await getSettings();
  assert.equal(after.timezone, before.timezone, "时区不变");
  assert.equal(
    after.dailyMessageHour,
    before.dailyMessageHour,
    `选了「整批拒绝」策略：同批的 dailyMessageHour 也不能落库（期望仍是 ${before.dailyMessageHour}，实际 ${after.dailyMessageHour}）`,
  );
});

// ---------- 合法时区：200 且回读一致 ----------

test("合法时区全部保存成功并回读一致（含带符号的 Etc/GMT+12）", async () => {
  for (const tz of ["Asia/Shanghai", "America/New_York", "UTC", "Etc/GMT+12"]) {
    const res = await put({ timezone: tz });
    assert.equal(res.statusCode, 200, `${tz} 应保存成功，实际 ${res.statusCode}: ${res.body.slice(0, 120)}`);
    const after = await getSettings();
    assert.equal(after.timezone, tz, `${tz} 回读应一致`);
  }
  // 复位，避免影响其它用例
  await put({ timezone: "Asia/Shanghai" });
});

test("合法批次仍是部分更新语义：只写请求里带的字段", async () => {
  const before = await getSettings();
  const target = before.dailyMessageHour === 7 ? 8 : 7;
  const res = await put({ dailyMessageHour: target });
  assert.equal(res.statusCode, 200);
  const after = await getSettings();
  assert.equal(after.dailyMessageHour, target, "带的字段应写入");
  assert.equal(after.timezone, before.timezone, "没带的字段保持原值");
  await put({ dailyMessageHour: before.dailyMessageHour });
});

// ---------- 不得回归：timezone 与 utcOffsetMinutes 自洽 ----------

test("/api/system/time 的 timezone 与 utcOffsetMinutes 自洽（不得回归）", async () => {
  const clock = async () =>
    (await app.inject({ method: "GET", url: "/api/system/time", headers: { cookie: `pb_token=${token}` } })).json();

  await put({ timezone: "Asia/Shanghai" });
  const sh = await clock();
  assert.equal(sh.timezone, "Asia/Shanghai");
  assert.equal(sh.utcOffsetMinutes, 480, "上海应是 +480（修前错误地返回 0）");

  await put({ timezone: "America/New_York" });
  const ny = await clock();
  assert.equal(ny.timezone, "America/New_York");
  assert.equal(ny.utcOffsetMinutes, -300, "纽约应是 -300");

  await put({ timezone: "Asia/Shanghai" });
});

// ---------- 其它非法值同样整批拒绝（同一策略，避免半写） ----------

test("非法 URL 设置同样 400 且不落库（与 timezone 同一策略）", async () => {
  const before = await getSettings();
  const res = await put({ paintingApiBase: "http://127.0.0.1:8080/v1", dailyMessageHour: 6 });
  assert.equal(res.statusCode, 400, "私网地址应被拒");
  assert.deepEqual(res.json().invalid, ["paintingApiBase"]);
  const after = await getSettings();
  assert.equal(after.paintingApiBase, before.paintingApiBase, "非法地址不落库");
  assert.equal(after.dailyMessageHour, before.dailyMessageHour, "同批字段也不落库");
});
