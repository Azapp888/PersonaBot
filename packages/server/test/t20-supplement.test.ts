// 第三轮补充修复（t20）的回归用例：P1-19 / P1-20 / P1-21 / P0-2。
//
// 注意初始化顺序：必须先设置 DATA_DIR、再用动态 import 载入源码，
// 否则 config 会在静态 import 阶段就求值并把数据写进仓库 data/。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "personabot-t20-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

// ---------- P1-19：畸形 ADMIN_PASSWORD_HASH 不得回退默认口令 ----------

test("verifyPassword：格式非法的哈希拒绝一切口令（不回退明文比较）", async () => {
  const { verifyPassword, isHashed, hashPassword } = await import("../src/utils/password");

  // 误粘 bcrypt 串 / 漏前缀 / 带换行 都属于「非空但不可解析」。
  const malformed = [
    "$2b$10$abcdefghijklmnopqrstuv",       // bcrypt
    "scrypt$deadbeef",                     // 缺 hash 段
    "scrypt$zzzz$zzzz",                    // 非 hex
    " scrypt$aa$bb",                       // 带前导空白
    "SCRYPT$aa$bb",                        // 大小写错
  ];
  for (const stored of malformed) {
    assert.equal(isHashed(stored), false, `不应被判定为合法哈希：${stored}`);
    // 关键回归：plainFallback 是默认口令 changeme，旧实现会让它通过。
    assert.equal(verifyPassword("changeme", stored, "changeme"), false, `畸形哈希不得放行 changeme：${stored}`);
    assert.equal(verifyPassword("anything", stored, "anything"), false, `畸形哈希不得放行任意口令：${stored}`);
  }

  // 合法哈希仍按哈希校验（不能把正常路径改坏）
  const good = hashPassword("correct-horse");
  assert.equal(isHashed(good), true);
  assert.equal(verifyPassword("correct-horse", good, "changeme"), true);
  assert.equal(verifyPassword("changeme", good, "changeme"), false);

  // 纯明文（未配置 HASH）仍按明文比较，保留平滑迁移
  assert.equal(verifyPassword("plain-pass", "plain-pass"), true);
  assert.equal(verifyPassword("wrong", "plain-pass"), false);
  // 空值一律拒绝
  assert.equal(verifyPassword("", ""), false);
});

test("securityIssues：ADMIN_PASSWORD_HASH 非空但格式非法要单独告警", async () => {
  const { securityIssues, config } = await import("../src/config");
  const originalHash = config.admin.passwordHash;
  const originalPassword = config.admin.password;

  try {
    config.admin.passwordHash = "$2b$10$notascrypt$hash";
    config.admin.password = "changeme";
    const issues = securityIssues();
    assert.ok(
      issues.some((i) => i.includes("ADMIN_PASSWORD_HASH 格式非法")),
      `应告警哈希格式非法，实际：${JSON.stringify(issues)}`,
    );

    // 合法哈希时不报该问题
    config.admin.passwordHash = "scrypt$aabb$ccdd";
    assert.ok(!securityIssues().some((i) => i.includes("ADMIN_PASSWORD_HASH 格式非法")));
  } finally {
    config.admin.passwordHash = originalHash;
    config.admin.password = originalPassword;
  }
});

// ---------- P1-20：密钥不得跨协议复用 ----------

test("findKeyByBase：https 存的 Key 不会被 http 地址取到", async () => {
  const { modelRepo } = await import("../src/db/repos/models");

  modelRepo.create({
    name: "t20-model",
    provider: "custom",
    modelId: "m1",
    apiKey: "sk-secret-https",
    apiBase: "https://api.example.com/v1",
    temperature: 0.7,
    maxTokens: 100,
    enabled: true,
    supportsVision: false,
  });

  // 同主机同 path 但协议不同：绝不能复用（旧实现 normalizeBase 丢协议，会返回该 Key）
  assert.equal(modelRepo.findKeyByBase("http://api.example.com/v1"), null, "跨协议不得复用");
  // 同协议同主机同 path 仍应复用
  assert.equal(modelRepo.findKeyByBase("https://api.example.com/v1"), "sk-secret-https");
  // 不同 path 也不复用（path 也是端点的一部分）
  assert.equal(modelRepo.findKeyByBase("https://api.example.com/v2"), null, "不同 path 不得复用");
});

// ---------- P1-21：飞书重放防护 + url_verification 不再是 oracle ----------

function feishuBot(config: Record<string, string> = {}) {
  return {
    id: "bot_feishu_t20",
    name: "feishu",
    platform: "feishu" as const,
    appId: "app",
    clientSecret: "secret",
    config,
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
}

/** 按飞书算法加密：key = sha256(encryptKey)，iv 为密文前 16 字节，AES-256-CBC。 */
async function feishuEncrypt(plain: string, encryptKey: string): Promise<string> {
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(encryptKey).digest(), iv);
  return Buffer.concat([iv, cipher.update(plain, "utf8"), cipher.final()]).toString("base64");
}

test("飞书回调：同一事件重复投递第二次不再进管道", async () => {
  const { FeishuAdapter } = await import("../src/platforms/adapters/feishu");
  let handled = 0;
  const adapter = new FeishuAdapter(feishuBot({ verificationToken: "expect" }), () => {
    handled++;
  });
  // 只替换「消息处理」这一跳：凭据校验与去重仍走真实代码。
  // 不替换的话，真实 handleMessage 会因缺少完整 event 结构提前 return，
  // handled 恒为 0，断言就退化成永真（变异测试已验证过这一点）。
  (adapter as any).handleMessage = async () => {
    handled++;
  };
  const payload = {
    header: { token: "expect", event_type: "im.message.receive_v1", event_id: "ev-dup-t20" },
    event: { message: { message_id: "ev-dup-t20" } },
  };

  await adapter.handleWebhook(payload, {});
  assert.equal(handled, 1, "首次投递应进管道");

  await adapter.handleWebhook(payload, {});
  assert.equal(handled, 1, "第二次重复事件不得再次触发处理");
});

test("飞书回调：未配置凭据时 url_verification 不得返回 challenge", async () => {
  const { FeishuAdapter } = await import("../src/platforms/adapters/feishu");
  const adapter = new FeishuAdapter(feishuBot({}), () => undefined);
  await assert.rejects(
    () => adapter.handleWebhook({ type: "url_verification", challenge: "probe-123" }, {}),
    /Verification Token 或 Encrypt Key/,
    "无凭据的 challenge 探测必须被拒",
  );
});

test("飞书回调：已配置 Token 时 url_verification 正常返回 challenge", async () => {
  const { FeishuAdapter } = await import("../src/platforms/adapters/feishu");
  const adapter = new FeishuAdapter(feishuBot({ verificationToken: "expect" }), () => undefined);
  const out = await adapter.handleWebhook(
    { type: "url_verification", challenge: "ok-123", header: { token: "expect" } },
    {},
  );
  assert.deepEqual(out, { challenge: "ok-123" });
});

test("飞书回调：已配置 Encrypt Key 时加密的 url_verification 也能通过", async () => {
  const { FeishuAdapter } = await import("../src/platforms/adapters/feishu");
  const encryptKey = "t20-encrypt-key";
  const adapter = new FeishuAdapter(feishuBot({ encryptKey }), () => undefined);
  const plain = JSON.stringify({ type: "url_verification", challenge: "enc-ok" });
  const out = await adapter.handleWebhook({ encrypt: await feishuEncrypt(plain, encryptKey) }, {});
  assert.deepEqual(out, { challenge: "enc-ok" });
});

// ---------- P0-2：webhook 限流 ----------

test("webhook 路由：超过阈值返回 429", async () => {
  const Fastify = (await import("fastify")).default;
  const { platformRoutes } = await import("../src/routes/platforms");

  // 不起真实平台适配器：manager.handleWebhook 对未知 bot 会抛错，走 400 分支即可，
  // 我们要观察的是「限流在业务之前生效」。
  const app = Fastify({ logger: false });
  await app.register(platformRoutes);

  const url = "/api/platforms/feishu/nonexistent-bot/events";
  let saw429 = false;
  let lastStatus = 0;
  for (let i = 0; i < 130; i++) {
    const res = await app.inject({ method: "POST", url, payload: { type: "noop" } });
    lastStatus = res.statusCode;
    if (res.statusCode === 429) {
      saw429 = true;
      assert.ok(res.headers["retry-after"], "429 应带 Retry-After");
      break;
    }
  }
  await app.close();
  assert.ok(saw429, `持续请求应触发 429，最后状态码 ${lastStatus}`);
});
