import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 独立临时数据目录，必须在导入 config 之前设置。
const dir = mkdtempSync(join(tmpdir(), "personabot-proactive-plan-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

const bounds = { minGapMinutes: 30, maxGapHours: 48, maxQuota: 6 };

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

test("normalizePlannerOutput：合法输入按原值保留", async () => {
  const { normalizePlannerOutput } = await import("../src/proactive/planner");
  const out = normalizePlannerOutput(
    { nextInMinutes: 180, quota: 3, maxLines: 4, maxParagraphs: 2, heat: 8, reason: "聊得正热" },
    bounds,
  );
  assert.equal(out.nextInMinutes, 180);
  assert.equal(out.quota, 3);
  assert.equal(out.maxLines, 4);
  assert.equal(out.maxParagraphs, 2);
  assert.equal(out.heat, 8);
  assert.equal(out.reason, "聊得正热");
});

test("normalizePlannerOutput：越界值被夹到上下限", async () => {
  const { normalizePlannerOutput } = await import("../src/proactive/planner");
  const out = normalizePlannerOutput(
    { nextInMinutes: -5, quota: 99, maxLines: 0, maxParagraphs: 9, heat: 42 },
    bounds,
  );
  assert.equal(out.nextInMinutes, bounds.minGapMinutes);
  assert.equal(out.quota, bounds.maxQuota);
  assert.equal(out.maxLines, 1);
  assert.equal(out.maxParagraphs, 4);
  assert.equal(out.heat, 10);
});

test("normalizePlannerOutput：超过最长间隔被夹回", async () => {
  const { normalizePlannerOutput } = await import("../src/proactive/planner");
  const out = normalizePlannerOutput({ nextInMinutes: 60 * 24 * 30 }, bounds);
  assert.equal(out.nextInMinutes, bounds.maxGapHours * 60);
});

test("normalizePlannerOutput：空对象/字符串给安全缺省", async () => {
  const { normalizePlannerOutput } = await import("../src/proactive/planner");
  const out = normalizePlannerOutput({ quota: "abc", nextInMinutes: "soon" }, bounds);
  assert.equal(out.quota, 1);
  assert.equal(out.nextInMinutes, 120);
  assert.equal(out.maxLines, 6);
  assert.equal(out.maxParagraphs, 2);
  assert.equal(out.heat, 5);
  assert.equal(out.reason, "");
});

test("extractPlannerJson：容忍代码块与前后废话", async () => {
  const { extractPlannerJson } = await import("../src/proactive/planner");
  const raw = '好的，我的规划如下：\n```json\n{"nextInMinutes": 90, "quota": 2}\n```\n以上。';
  const parsed = extractPlannerJson(raw);
  assert.equal(parsed.nextInMinutes, 90);
  assert.equal(parsed.quota, 2);
  assert.equal(extractPlannerJson("完全不是 JSON"), null);
});

test("proactivePlanRepo：写入 / 到期 / 消费 / 丢弃", async () => {
  const { proactivePlanRepo } = await import("../src/db/repos/proactive-plans");
  const now = Date.now();
  const first = proactivePlanRepo.insert({
    personaId: "p1",
    botId: "b1",
    userId: "u1",
    dueAt: now - 1000,
    quotaIndex: 1,
    quotaTotal: 2,
    maxLines: 3,
    maxParagraphs: 1,
  });
  proactivePlanRepo.insert({ personaId: "p1", botId: "b1", userId: "u1", dueAt: now + 60000, quotaIndex: 2, quotaTotal: 2 });

  const due = proactivePlanRepo.due(now);
  assert.equal(due.length, 1);
  assert.equal(due[0].id, first.id);
  assert.equal(due[0].maxLines, 3);
  assert.equal(due[0].maxParagraphs, 1);

  proactivePlanRepo.consume(first.id);
  assert.equal(proactivePlanRepo.due(now).length, 0);
  assert.equal(proactivePlanRepo.listPending("p1").length, 1);

  // 用户回复：剩余待发行全部作废
  assert.equal(proactivePlanRepo.dropPendingForUser("p1", "u1"), 1);
  assert.equal(proactivePlanRepo.listPending("p1").length, 0);
  assert.equal(proactivePlanRepo.nextForUser("p1", "u1"), null);
});

test("profileRepo：保存规划、记录发送、用户回复后清空", async () => {
  const { profileRepo } = await import("../src/db/repos/profiles");
  profileRepo.ensure("p2", "u2");
  const plan = {
    nextAt: Date.now() + 3600_000,
    heat: 7,
    quota: 3,
    maxParagraphs: 2,
    maxLines: 5,
    reason: "刚聊完长话题",
    plannedAt: Date.now(),
  };
  const saved = profileRepo.savePlan("p2", "u2", plan);
  assert.equal(saved.proactiveQuota, 3);
  assert.equal(saved.proactivePlan?.maxLines, 5);
  assert.equal(saved.nextProactiveAt, plan.nextAt);

  assert.equal(profileRepo.recordProactiveSend("p2", "u2"), 1);
  assert.equal(profileRepo.recordProactiveSend("p2", "u2"), 2);

  profileRepo.clearPlan("p2", "u2");
  const cleared = profileRepo.find("p2", "u2")!;
  assert.equal(cleared.proactiveQuota, 0);
  assert.equal(cleared.proactiveSent, 0);
  assert.equal(cleared.proactivePlan, null);
  assert.equal(cleared.nextProactiveAt, null);
});

test("profileRepo.recordDailySend：跨天或切换时区都会重置计数", async () => {
  const { profileRepo } = await import("../src/db/repos/profiles");
  assert.equal(profileRepo.recordDailySend("p3", "u3", "2026-12-17", Date.now(), "Asia/Shanghai"), 1);
  assert.equal(profileRepo.recordDailySend("p3", "u3", "2026-12-17", Date.now(), "Asia/Shanghai"), 2);
  // 同一天换时区：按新时区重新计数
  assert.equal(profileRepo.recordDailySend("p3", "u3", "2026-12-17", Date.now(), "UTC"), 1);
  // 跨天
  assert.equal(profileRepo.recordDailySend("p3", "u3", "2026-12-18", Date.now(), "UTC"), 1);
});
