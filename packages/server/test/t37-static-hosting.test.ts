// t37：SPA 静态托管的回归用例。
//
// 背景（实测发现）：`wildcard:false` 只在注册时为「当时已存在」的文件建路由，
// pnpm build 之后新增的 hash 产物没有路由 → 落到 notFound 兜底 → 返回 index.html + 200，
// 浏览器把 HTML 当 JS 解析 → 白屏。且不存在的资源也被伪装成 200 HTML，报错无从定位。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";

const dir = mkdtempSync(join(tmpdir(), "personabot-static-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "static-test-pass";
process.env.JWT_SECRET = "static-test-jwt-secret-xxxxxxxx";
process.env.ENCRYPTION_KEY = "static-test-enc-key";

let app: FastifyInstance;
let adminDist: string | null = null;

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  const { seed } = await import("../src/db/seed");
  const { buildApp } = await import("../src/app");

  runMigrations(getDb());
  await seed();
  app = await buildApp();
  await app.ready();

  // 记录 buildApp 实际选中的 dist 目录（找不到前端时下面用例会跳过）
  const candidates = [
    resolve(process.cwd(), "packages", "admin", "dist"),
    resolve(__dirname, "..", "..", "admin", "dist"),
  ];
  adminDist = candidates.find((d) => existsSync(join(d, "index.html"))) ?? null;
});

after(async () => {
  if (app) await app.close();
});

// ---------- 纯函数：资源判定 ----------

test("isStaticAssetRequest：/assets/* 与常见扩展名算资源，普通前端路由不算", async () => {
  const { isStaticAssetRequest } = await import("../src/app");

  // 资源类
  assert.equal(isStaticAssetRequest("/assets/index-BrTZlCO5.js"), true);
  assert.equal(isStaticAssetRequest("/assets/nope.css"), true);
  assert.equal(isStaticAssetRequest("/assets/data.json"), true, "/assets 下的 json 也算资源");
  for (const ext of [".js", ".css", ".map", ".png", ".jpg", ".jpeg", ".svg", ".ico", ".gif", ".webp", ".woff", ".woff2", ".ttf", ".eot"]) {
    assert.equal(isStaticAssetRequest(`/whatever/file${ext}`), true, `${ext} 应视为静态资源`);
  }
  assert.equal(isStaticAssetRequest("/assets/app.js?v=123"), true, "query 不影响判定");

  // 前端路由（不接受 HTML 之外的推断）
  assert.equal(isStaticAssetRequest("/dashboard", "text/html"), false);
  assert.equal(isStaticAssetRequest("/memories"), false);
  assert.equal(isStaticAssetRequest("/some/deep/route"), false);
  assert.equal(isStaticAssetRequest("/", "text/html"), false);
  assert.equal(isStaticAssetRequest("/manifest.json"), false, "顶层 json 不算资源（交给 SPA）");
  // 明确不要 HTML 的请求即便无扩展名也不该拿 index.html
  assert.equal(isStaticAssetRequest("/rpc", "application/json"), true);
  assert.equal(isStaticAssetRequest("/rpc", "*/*"), false);
});

// ---------- 行为断言：真实 app.inject ----------

test("缺失的 /assets/*.js 必须 404，不能返回 200 + index.html", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/assets/does-not-exist-t37-12345.js",
    headers: { accept: "*/*" },
  });
  assert.equal(res.statusCode, 404, "缺失资源必须是 404");
  assert.ok(
    !String(res.headers["content-type"] ?? "").includes("text/html"),
    `不得以 HTML 伪装，实际 content-type=${res.headers["content-type"]}`,
  );
});

test("缺失的 /assets/*.css 同样 404", async () => {
  const res = await app.inject({ method: "GET", url: "/assets/nope-t37.css", headers: { accept: "text/css,*/*" } });
  assert.equal(res.statusCode, 404);
  assert.ok(!String(res.headers["content-type"] ?? "").includes("text/html"));
});

test("前端深链（/dashboard 等）返回 200 + HTML —— SPA 刷新不能坏", async () => {
  for (const url of ["/dashboard", "/memories", "/some/deep/route"]) {
    const res = await app.inject({ method: "GET", url, headers: { accept: "text/html" } });
    if (!adminDist) continue; // 没有前端产物时该路由不存在
    assert.equal(res.statusCode, 200, `${url} 应 200`);
    assert.ok(
      String(res.headers["content-type"] ?? "").includes("text/html"),
      `${url} 应返回 HTML，实际 ${res.headers["content-type"]}`,
    );
  }
});

test("/api 下不存在的路径仍是 404 JSON（行为不变）", async () => {
  const res = await app.inject({ method: "GET", url: "/api/nonexistent-t37", headers: { accept: "application/json" } });
  assert.equal(res.statusCode, 404);
  assert.ok(String(res.headers["content-type"] ?? "").includes("application/json"));
  assert.deepEqual(res.json(), { error: "not_found" });
});

test("路径穿越：..、编码变体、绝对路径都不能读到 dist 外的文件", async () => {
  const probes = [
    "/assets/../../.env",
    "/assets/..%2f..%2f.env",
    "/assets/%2e%2e/%2e%2e/.env",
    "/assets/....//....//.env",
    "/assets//etc/passwd",
    "/assets/%00x.js",
  ];
  for (const url of probes) {
    const res = await app.inject({ method: "GET", url, headers: { accept: "*/*" } });
    // 关键：绝不可能是 200，也绝不包含 env 文件里的内容
    assert.notEqual(res.statusCode, 200, `${url} 不应返回 200（实际 ${res.statusCode}）`);
    assert.ok(!res.body.includes("ENCRYPTION_KEY"), `${url} 不得泄露 .env 内容`);
    assert.ok(!res.body.includes("root:"), `${url} 不得泄露 /etc/passwd`);
  }
});

test("运行期新增的静态文件立即可访问（不是启动期快照）", async () => {
  if (!adminDist) return; // 无前端产物时跳过
  const assetsDir = join(adminDist, "assets");
  const probeName = `runtime-probe-t37-${Date.now()}.js`;
  const probePath = join(assetsDir, probeName);
  const marker = "window.__T37_RUNTIME_PROBE__ = true;";
  const existedBefore = existsSync(probePath);

  try {
    writeFileSync(probePath, marker, "utf8");
    // 关键：app 已经 ready（相当于进程已启动），此处没有再重启
    const res = await app.inject({ method: "GET", url: `/assets/${probeName}`, headers: { accept: "*/*" } });
    assert.equal(res.statusCode, 200, "运行期新增的产物必须能直接取到（wildcard:false 的旧行为会 404/HTML）");
    assert.equal(res.body.trim(), marker);
    assert.ok(String(res.headers["content-type"] ?? "").includes("javascript"));
  } finally {
    if (!existedBefore && existsSync(probePath)) {
      // 清理探测文件，避免污染 admin/dist（本任务不改 admin 目录内容）
      const { rmSync } = await import("node:fs");
      rmSync(probePath, { force: true });
    }
  }
});
