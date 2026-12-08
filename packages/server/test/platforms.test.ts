import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLATFORM_LIST,
  deriveAppId,
  getPlatformMeta,
  isBotPlatform,
  splitPlatformFields,
} from "../src/platforms/catalog";

test("平台目录覆盖 QQ / Telegram / Discord / Slack / 飞书 / 钉钉", () => {
  const ids = PLATFORM_LIST.map((p) => p.id).sort();
  assert.deepEqual(ids, ["dingtalk", "discord", "feishu", "qq", "slack", "telegram"]);
  for (const platform of PLATFORM_LIST) {
    assert.ok(platform.label, `${platform.id} 缺少名称`);
    assert.ok(platform.fields.length > 0, `${platform.id} 缺少凭据字段`);
    assert.ok(platform.fields.some((f) => f.required), `${platform.id} 应有必填字段`);
  }
});

test("getPlatformMeta：未知或空值回退到 QQ，isBotPlatform 严格判定", () => {
  assert.equal(getPlatformMeta(null).id, "qq");
  assert.equal(getPlatformMeta("unknown").id, "qq");
  assert.equal(isBotPlatform("telegram"), true);
  assert.equal(isBotPlatform("qq"), true);
  assert.equal(isBotPlatform("irc"), false);
  assert.equal(isBotPlatform(undefined), false);
});

test("splitPlatformFields：拆分主凭据与附加配置", () => {
  const split = splitPlatformFields({
    appId: " cli_123 ",
    clientSecret: " secret ",
    appToken: "xapp-1",
    empty: "   ",
  });
  assert.equal(split.appId, "cli_123");
  assert.equal(split.clientSecret, "secret");
  assert.deepEqual(split.config, { appToken: "xapp-1" });
});

test("deriveAppId：Telegram 从 Bot Token 推导，显式 AppID 优先", () => {
  assert.equal(deriveAppId("telegram", "", "123456:AAH"), "123456");
  assert.equal(deriveAppId("telegram", "explicit", "123456:AAH"), "explicit");
  assert.equal(deriveAppId("discord", "", "token-without-colon"), "");
});
