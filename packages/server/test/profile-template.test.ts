import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "personabot-profile-template-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

test("PROFILE_TEMPLATE：包含全部十个栏目且顺序固定", async () => {
  const { PROFILE_TEMPLATE, PROFILE_SECTIONS, missingProfileSections } = await import("../src/memory/profile-template");
  assert.equal(missingProfileSections(PROFILE_TEMPLATE).length, 0);
  let last = -1;
  for (const section of PROFILE_SECTIONS) {
    const index = PROFILE_TEMPLATE.indexOf(section);
    assert.ok(index > last, `${section} 顺序错误`);
    last = index;
  }
});

test("mergeIntoTemplate：固定栏目顺序、空栏目写（暂无）", async () => {
  const { mergeIntoTemplate, PROFILE_SECTIONS } = await import("../src/memory/profile-template");
  const ai = "## 一、用户基本资料\n- 称呼：阿泽\n\n## 七、当前状态（实时更新）\n- 情绪：开心";
  const merged = mergeIntoTemplate(ai);
  assert.ok(merged.includes("- 称呼：阿泽"));
  assert.ok(merged.includes("- 情绪：开心"));
  // 空栏目补（暂无）
  assert.ok(merged.includes("## 十、沟通注意事项\n- （暂无）"));
  // 顺序与模板一致
  let last = -1;
  for (const section of PROFILE_SECTIONS) {
    const index = merged.indexOf(section);
    assert.ok(index > last, `${section} 顺序错误`);
    last = index;
  }
});

test("userPinnedLines：只锁定用户实际改过的行", async () => {
  const { userPinnedLines } = await import("../src/memory/profile-template");
  const baseline = "## 一、用户基本资料\n- 称呼：阿泽\n- 所在城市：上海\n\n## 四、偏好与习惯\n- 喜欢：猫";
  const edited = "## 一、用户基本资料\n- 称呼：阿泽\n- 所在城市：杭州\n- 年龄段：20 岁\n\n## 四、偏好与习惯\n- 喜欢：猫";
  const pins = userPinnedLines(baseline, edited);
  assert.deepEqual(pins.get("## 一、用户基本资料"), ["- 所在城市：杭州", "- 年龄段：20 岁"]);
  assert.equal(pins.has("## 四、偏好与习惯"), false);
});

test("mergeIntoTemplate：用户锁定的行置顶保留，AI 仍重写其余栏目", async () => {
  const { mergeIntoTemplate, userPinnedLines } = await import("../src/memory/profile-template");
  const baseline = "## 二、关系定位\n- 关系类型：朋友";
  const userEdited = "## 二、关系定位\n- 关系类型：朋友\n- 称呼方式：叫我阿泽";
  const pins = userPinnedLines(baseline, userEdited);
  const ai = "## 二、关系定位\n- 关系类型：朋友\n- 相处模式：轻松互怼";
  const merged = mergeIntoTemplate(ai, pins, userEdited);
  const section = merged.split("## 二、关系定位")[1].split("## ")[0];
  const lines = section.split("\n").filter((l) => l.trim());
  assert.equal(lines[0], "- 称呼方式：叫我阿泽"); // 用户行置顶
  assert.ok(lines.includes("- 相处模式：轻松互怼")); // AI 内容仍在
  // 不重复
  assert.equal(lines.filter((l) => l === "- 关系类型：朋友").length, 1);
});

test("mergeIntoTemplate：没有 pin 时整体由 AI 决定", async () => {
  const { mergeIntoTemplate } = await import("../src/memory/profile-template");
  const ai = "## 三、性格与沟通风格\n- 说话风格：简短";
  const merged = mergeIntoTemplate(ai);
  assert.ok(merged.includes("- 说话风格：简短"));
});

test("missingTemplateSections：新模板与旧 7 栏目档案都可接受", async () => {
  const { missingTemplateSections } = await import("../src/memory/template");
  const { PROFILE_TEMPLATE } = await import("../src/memory/profile-template");
  assert.deepEqual(missingTemplateSections(PROFILE_TEMPLATE), []);
  const legacy = [
    "## 一、基本资料",
    "## 二、关系定位",
    "## 三、重要约定与承诺",
    "## 四、偏好与习惯",
    "## 五、重要事件时间线",
    "## 六、待办与未完成事项",
    "## 七、沟通注意事项",
  ].join("\n");
  assert.deepEqual(missingTemplateSections(legacy), []);
  assert.ok(missingTemplateSections("随便一句话").length > 0);
});
