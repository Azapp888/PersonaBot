// t21 回归用例：钉钉出站逐跳复检 / 日志脱敏数组形态 / IPv4-compatible 私网判定。
//
// 初始化顺序：先设 DATA_DIR 再动态 import（与 t20-supplement 同模式），
// 避免静态 import 让 config 提前求值并把库写进仓库 data/。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "personabot-t21-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

// ---------- 1. 钉钉出站：3xx 指向私网必须中止，且不得发出第二跳 ----------

test("钉钉 sendText：公网 webhook 302 到云元数据地址时必须拒绝且只发一跳", async () => {
  const { DingTalkAdapter } = await import("../src/platforms/adapters/dingtalk");

  const bot = {
    id: "bot_ding_t21",
    name: "ding",
    platform: "dingtalk" as const,
    appId: "app",
    clientSecret: "secret",
    config: {},
    accessToken: null,
    tokenExpiresAt: null,
    personaId: null,
    modelId: null,
    enabled: true,
    agentEnabled: false,
    proactiveEnabled: false,
    proactiveMaxMessages: 3,
    searchEnabled: false,
    searchProviderId: null,
    createdAt: 0,
    updatedAt: 0,
  };

  // 用字面量公网 IP 作为首跳：不做 DNS，测试因此完全离线可跑。
  const target = { kind: "c2c" as const, userId: "u1", sessionWebhook: "http://93.184.216.34/hook" };
  const adapter = new DingTalkAdapter(bot as any, () => undefined);

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    // 模拟公网地址把请求 302 到云元数据服务
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => adapter.sendText(target as any, "hi"),
      /内网/,
      "指向私网的重定向必须被拒绝",
    );
    assert.equal(calls, 1, "不得对私网目标发出第二跳请求");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------- 2. 日志脱敏：数组包裹的原文同样不得输出 ----------

test("redactEventDetail：数组包裹的敏感内容不得泄漏（含嵌套对象数组）", async () => {
  const { redactEventDetail } = await import("../src/routes/logs");

  const flat = redactEventDetail(JSON.stringify({ stage: "reply", text: ["用户原话"] }));
  assert.ok(flat);
  assert.ok(!flat!.includes("用户原话"), `数组形态仍泄漏：${flat}`);
  const flatJson = JSON.parse(flat!);
  assert.equal(flatJson.stage, "reply", "非敏感字段应保留");
  assert.deepEqual(flatJson.text, { count: 1, chars: 4 }, "数组形态应降级为条数+字符数");

  const nested = redactEventDetail(JSON.stringify({ messages: [{ content: "用户原话" }], level: "info" }));
  assert.ok(nested);
  assert.ok(!nested!.includes("用户原话"), `对象数组形态仍泄漏：${nested}`);
  const nestedJson = JSON.parse(nested!);
  assert.equal(nestedJson.level, "info", "非敏感字段应保留");
  assert.equal(nestedJson.messages[0].contentChars, 4);
});

// ---------- 3. IPv4-compatible 形式必须与 mapped 一样按 IPv4 判定 ----------

test("isPrivateIPv6：IPv4-compatible（::7f00:1 等）与 mapped 一并识别，且不误伤公网", async () => {
  const { isPrivateIPv6, assertHttpUrl } = await import("../src/utils/url");

  // Node 把 [::127.0.0.1] 归一化成 [::7f00:1]，旧实现只认 ::ffff: 前缀 → 放行
  assert.equal(isPrivateIPv6("::7f00:1"), true, "环回（compatible）");
  assert.equal(isPrivateIPv6("::a9fe:a9fe"), true, "云元数据（compatible）");
  assert.equal(isPrivateIPv6("::a00:1"), true, "10.0.0.1（compatible）");
  assert.equal(isPrivateIPv6("::c0a8:1"), true, "192.168.0.1（compatible）");

  // mapped 形式同样要认（防止改动回退）
  assert.equal(isPrivateIPv6("::ffff:7f00:1"), true);
  assert.equal(isPrivateIPv6("::ffff:a9fe:a9fe"), true);

  // 不得误伤公网
  assert.equal(isPrivateIPv6("::808:808"), false, "8.8.8.8（compatible）应放行");
  assert.equal(isPrivateIPv6("2606:4700::1111"), false, "公网 IPv6 应放行");

  // 端到端：URL 守卫必须拦住（assertHttpUrl 的文案是「不允许指向私网 / 环回地址」）
  assert.throws(() => assertHttpUrl("http://[::127.0.0.1]/x", "t", { allowPrivate: false }), /私网/);
  assert.throws(() => assertHttpUrl("http://[::169.254.169.254]/x", "t", { allowPrivate: false }), /私网/);
  // 公网照常通过
  assert.doesNotThrow(() => assertHttpUrl("http://[2606:4700::1111]/x", "t", { allowPrivate: false }));
});
