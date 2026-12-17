import { test } from "node:test";
import assert from "node:assert/strict";
import { limitReplyShape, splitReply } from "../src/utils/text";

test("空字符串返回空数组", () => {
  assert.deepEqual(splitReply("   ", 4), []);
});

test("单行原样返回", () => {
  assert.deepEqual(splitReply("只有一行", 4), ["只有一行"]);
});

test("按行拆分且不超过上限", () => {
  const text = "第一行\n第二行\n第三行";
  assert.deepEqual(splitReply(text, 4), ["第一行", "第二行", "第三行"]);
});

test("超出上限的行合并进最后一条", () => {
  const text = "a\nb\nc\nd\ne";
  const parts = splitReply(text, 3);
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "a");
  assert.equal(parts[1], "b");
  assert.equal(parts[2], "c\nd\ne");
});

test("去除空白行", () => {
  assert.deepEqual(splitReply("a\n\n\nb", 4), ["a", "b"]);
});

test("limitReplyShape：段数超限时截断并补省略号", () => {
  const text = "第一段。\n\n第二段。\n\n第三段。";
  const out = limitReplyShape(text, 2, 10);
  assert.equal(out, "第一段。\n\n第二段。");
});

test("limitReplyShape：行数超限时截断并保留完整句子", () => {
  const text = "一行\n二行\n三行\n四行";
  const out = limitReplyShape(text, 4, 2);
  // 截断后的最后一行没有标点，补省略号提示被截断
  assert.deepEqual(out.split("\n"), ["一行", "二行…"]);
});

test("limitReplyShape：末尾没有标点时补省略号", () => {
  const out = limitReplyShape("甲\n乙\n丙", 1, 1);
  assert.equal(out, "甲…");
});

test("limitReplyShape：上限为 0 / 非数字表示不限制", () => {
  const text = "一段\n\n二段\n\n三段";
  assert.equal(limitReplyShape(text, 0, 0), text);
  assert.equal(limitReplyShape(text, Number.NaN, Number.NaN), text);
});

test("limitReplyShape：空文本返回空串", () => {
  assert.equal(limitReplyShape("   ", 2, 4), "");
});
