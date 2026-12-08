import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 独立临时数据目录，必须在导入 config 之前设置。
const dir = mkdtempSync(join(tmpdir(), "personabot-setup-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

test("setupService：空库默认未初始化，并建议从模型提供商开始", async () => {
  const { setupService } = await import("../src/setup/service");
  const status = setupService.status();
  assert.equal(status.initialized, false);
  assert.equal(status.suggestedStep, "provider");
  assert.equal(status.counts.modelsEnabled, 0);
  assert.equal(status.completedAt, null);
});

test("setupService：完成后写入完成时间，公开探测同步为已初始化", async () => {
  const { setupService } = await import("../src/setup/service");
  const done = setupService.complete();
  assert.equal(done.initialized, true);
  assert.ok(done.completedAt, "完成后应记录完成时间");
  assert.equal(setupService.isInitialized(), true);
  assert.equal(setupService.status().suggestedStep, "provider", "尚无启用模型时仍建议去配模型");
});

test("setupService：重新运行引导后，即使已有启用模型也不算完成", async () => {
  const { modelRepo } = await import("../src/db/repos/models");
  modelRepo.create({ name: "deepseek-chat", provider: "deepseek", modelId: "deepseek-chat", apiKey: "sk-test" });

  const { setupService } = await import("../src/setup/service");
  assert.equal(setupService.isInitialized(), true);

  const restarted = setupService.restart();
  assert.equal(restarted.initialized, false);
  assert.equal(restarted.completedAt, null);
  assert.equal(restarted.counts.modelsEnabled, 1);
});

test("setupService：无显式状态时，升级上来的老库以「有启用模型」视为已完成", async () => {
  const { getDb } = await import("../src/db");
  getDb().prepare(`DELETE FROM settings WHERE key IN ('setupState','setupCompletedAt')`).run();

  const { setupService } = await import("../src/setup/service");
  assert.equal(setupService.isInitialized(), true, "老库不应被强制拉进引导");
});

test("setupService：进入引导即固化 pending，启用模型后不会被踢出引导", async () => {
  const { getDb } = await import("../src/db");
  getDb().prepare(`DELETE FROM settings WHERE key IN ('setupState','setupCompletedAt')`).run();

  const { setupService } = await import("../src/setup/service");
  assert.equal(setupService.isInitialized(), true, "此刻库里有启用模型，老库语义下算已完成");

  const began = setupService.begin();
  assert.equal(began.initialized, false);
  assert.equal(setupService.isInitialized(), false, "begin 之后即使已有模型也仍停在引导");

  // 幂等：重复调用不改变结果
  assert.equal(setupService.begin().initialized, false);
  assert.equal(setupService.status().counts.modelsEnabled, 1);
});

test("setupService：有模型无角色时建议补一个角色，建角色后建议接入平台", async () => {
  const { personaRepo } = await import("../src/db/repos/personas");
  const { botRepo } = await import("../src/db/repos/bots");
  const { setupService } = await import("../src/setup/service");
  assert.equal(setupService.status().suggestedStep, "persona");

  personaRepo.create({ name: "默认角色" });
  assert.equal(setupService.status().suggestedStep, "platform");
  assert.equal(setupService.status().counts.bots, 0);

  botRepo.create({ name: "测试 Bot", appId: "123456", clientSecret: "secret" });
  assert.equal(setupService.status().counts.bots, 1);
  assert.equal(setupService.status().suggestedStep, "done");
});

test("setupService：presets 带默认 Base，且国内常用提供商排在前面", async () => {
  const { setupService } = await import("../src/setup/service");
  const items = setupService.presets();
  assert.ok(items.length > 8, "预设数量应覆盖常见厂商");
  assert.equal(items[0].vendor, "deepseek");

  const openai = items.find((p) => p.vendor === "openai");
  assert.ok(openai);
  assert.match(openai!.apiBase, /^https:\/\/api\.openai\.com/);

  const custom = items.find((p) => p.vendor === "custom");
  assert.ok(custom);
  assert.equal(custom!.apiBase, "", "自定义提供商不预填地址");
});

test("securityIssues：识别内置默认值与 .env.example 的占位文案", async () => {
  const { securityIssues } = await import("../src/config");
  const issues = securityIssues();
  assert.ok(issues.length > 0, "默认安装应给出安全基线问题");
  assert.ok(
    issues.some((i) => i.includes("JWT_SECRET")),
    "占位 JWT_SECRET 应被识别为不安全",
  );
});
