import { test } from "node:test";
import assert from "node:assert/strict";
import { assertHttpUrl, isPrivateHostname, sameHost } from "../src/utils/url";

test("assertHttpUrl：只允许 http/https，拒绝内嵌凭据", () => {
  assert.equal(assertHttpUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.throws(() => assertHttpUrl("file:///etc/passwd"));
  assert.throws(() => assertHttpUrl("https://user:pass@example.com"));
  assert.throws(() => assertHttpUrl("not a url"));
});

test("assertHttpUrl：可选拒绝私网与环回地址", () => {
  assert.throws(() => assertHttpUrl("http://127.0.0.1:8080", "base", { allowPrivate: false }));
  assert.throws(() => assertHttpUrl("http://localhost:11434", "base", { allowPrivate: false }));
  assert.throws(() => assertHttpUrl("http://169.254.169.254/latest/meta-data", "base", { allowPrivate: false }));
  // 默认允许自托管/内网网关
  assert.equal(assertHttpUrl("http://127.0.0.1:8080", "base"), "http://127.0.0.1:8080");
});

test("isPrivateHostname 与 sameHost", () => {
  assert.equal(isPrivateHostname("localhost"), true);
  assert.equal(isPrivateHostname("10.0.0.1"), true);
  assert.equal(isPrivateHostname("::1"), true);
  assert.equal(isPrivateHostname("api.openai.com"), false);
  assert.equal(sameHost("https://api.openai.com/v1", "https://api.openai.com/v2"), true);
  assert.equal(sameHost("https://api.openai.com", "https://attacker.example.com"), false);
  assert.equal(sameHost("https://api.openai.com", "http://api.openai.com"), false);
});
