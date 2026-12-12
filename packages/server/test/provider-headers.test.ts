import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 独立临时数据目录，避免 factory/discover 间接 import config 时碰到仓库里的 data/logs。
const dir = mkdtempSync(join(tmpdir(), "personabot-headers-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

import { mergeHeaders, parseHeaders, serializeHeaders } from "../src/llm/headers";
import { classify, PRESET_LABELS, PROVIDER_DEFAULT_BASE } from "../src/llm/provider-classify";

test("自定义头：{{apiKey}} 替换为密钥，未配置时只有默认头", () => {
  const merged = mergeHeaders(
    { "Content-Type": "application/json", Authorization: "Bearer sk-plain" },
    { "HTTP-Referer": "https://x", "x-api-key": "{{apiKey}}", "X-Title": "PersonaBot" },
    "sk-secret",
  );
  assert.equal(merged["x-api-key"], "sk-secret");
  assert.equal(merged["HTTP-Referer"], "https://x");
  // 没写 Authorization 时保留默认 Bearer
  assert.equal(merged.Authorization, "Bearer sk-plain");

  assert.deepEqual(mergeHeaders({ Authorization: "Bearer sk-plain" }, undefined, "sk"), {
    Authorization: "Bearer sk-plain",
  });
  assert.deepEqual(mergeHeaders({ Accept: "application/json" }, {}, "sk"), { Accept: "application/json" });
});

test("自定义头：Authorization 覆盖默认 Bearer（大小写不敏感，不重复下发）", () => {
  const merged = mergeHeaders(
    { "Content-Type": "application/json", Authorization: "Bearer sk-default" },
    { authorization: "Token {{apiKey}}" },
    "sk-custom",
  );
  assert.equal(merged.authorization, "Token sk-custom");
  // 默认的 Authorization 必须被覆盖掉，而不是留下同名两个头
  assert.equal(Object.keys(merged).filter((k) => k.toLowerCase() === "authorization").length, 1);
  assert.equal(merged.Authorization, undefined);
});

test("headers 解析：坏 JSON / 非对象回退空对象，序列化稳定", () => {
  assert.deepEqual(parseHeaders("{oops"), {});
  assert.deepEqual(parseHeaders(null), {});
  assert.deepEqual(parseHeaders("[1,2]"), {});
  assert.deepEqual(parseHeaders('{"A":"1"}'), { A: "1" });
  assert.equal(serializeHeaders(undefined), "{}");
});

test("opencode 预设：默认 base 与展示名在三处配置里一致", async () => {
  const { DEFAULT_BASES: FACTORY_BASES } = await import("../src/llm/factory");
  const { DEFAULT_BASES: DISCOVER_BASES } = await import("../src/llm/discover");

  assert.equal(PROVIDER_DEFAULT_BASE.opencode, "https://opencode.ai/zen/v1");
  assert.equal(FACTORY_BASES.opencode, PROVIDER_DEFAULT_BASE.opencode);
  assert.equal(DISCOVER_BASES.opencode, PROVIDER_DEFAULT_BASE.opencode);
  assert.equal(PRESET_LABELS.opencode, "opencode Zen");

  const group = classify({ provider: "opencode", apiBase: null });
  assert.equal(group.addr, "opencode.ai/zen/v1");
  assert.equal(group.label, "opencode Zen");
  assert.equal(group.vendor, "opencode");
  assert.equal(group.known, true);
});
