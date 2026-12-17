import { test } from "node:test";
import assert from "node:assert/strict";

// ---------- 镜像选择 + 地域解析（纯函数） ----------

test("mirrorOf / normalizeRepoUrl：识别 AtomGit 与 GitHub 地址", async () => {
  const { mirrorOf, normalizeRepoUrl, DEFAULT_MIRRORS } = await import("../src/updater/mirror");
  assert.equal(mirrorOf(DEFAULT_MIRRORS.atomgit), "atomgit");
  assert.equal(mirrorOf(DEFAULT_MIRRORS.github + ".git"), "github");
  assert.equal(mirrorOf("https://gitlab.com/x/y.git"), null);
  assert.equal(mirrorOf(""), null);
  assert.equal(normalizeRepoUrl(DEFAULT_MIRRORS.github + "/"), normalizeRepoUrl(DEFAULT_MIRRORS.github));
  // 尾斜杠写在 .git 之后也要归一
  assert.equal(normalizeRepoUrl("https://atomgit.com/Azapp_/PersonaBot.git/"), normalizeRepoUrl(DEFAULT_MIRRORS.atomgit));
});

test("resolveUpdateMirror：国内自动选 AtomGit，境外自动选 GitHub", async () => {
  const { resolveUpdateMirror, DEFAULT_MIRRORS } = await import("../src/updater/mirror");
  const cn = resolveUpdateMirror({ source: "auto", region: { isChina: true } });
  assert.equal(cn.mirror, "atomgit");
  assert.equal(cn.url, DEFAULT_MIRRORS.atomgit);
  assert.equal(cn.isChina, true);

  const intl = resolveUpdateMirror({ source: "auto", region: { isChina: false } });
  assert.equal(intl.mirror, "github");
  assert.equal(intl.url, DEFAULT_MIRRORS.github);
  assert.equal(intl.isChina, false);
});

test("resolveUpdateMirror：强制指定优先于地域", async () => {
  const { resolveUpdateMirror, DEFAULT_MIRRORS } = await import("../src/updater/mirror");
  assert.equal(resolveUpdateMirror({ source: "github", region: { isChina: true } }).mirror, "github");
  assert.equal(resolveUpdateMirror({ source: "atomgit", region: { isChina: false } }).mirror, "atomgit");
  assert.equal(
    resolveUpdateMirror({ source: "atomgit", region: { isChina: true } }).url,
    DEFAULT_MIRRORS.atomgit,
  );
});

test("resolveUpdateMirror：custom 用用户地址；auto 时用户的镜像地址被正确采用", async () => {
  const { resolveUpdateMirror } = await import("../src/updater/mirror");
  const custom = resolveUpdateMirror({
    source: "custom",
    customRepoUrl: "https://git.example.com/mirror/personabot.git",
    region: { isChina: true },
  });
  assert.equal(custom.mirror, "custom");
  assert.equal(custom.url, "https://git.example.com/mirror/personabot.git");

  // auto + 国内 + 用户填了 AtomGit 地址 → 用用户的 AtomGit 地址
  const userAtom = resolveUpdateMirror({
    source: "auto",
    customRepoUrl: "https://atomgit.com/other/fork.git",
    region: { isChina: true },
  });
  assert.equal(userAtom.mirror, "atomgit");
  assert.equal(userAtom.url, "https://atomgit.com/other/fork.git");

  // auto + 国内 + 用户只填了 GitHub 地址 → 仍走 AtomGit 默认地址（不被境外地址覆盖）
  const userGh = resolveUpdateMirror({
    source: "auto",
    customRepoUrl: "https://github.com/someone/fork.git",
    region: { isChina: true },
  });
  assert.equal(userGh.mirror, "atomgit");
  assert.match(userGh.url, /atomgit\.com/);

  // custom 但地址为空 → 回退到地域选择
  const emptyCustom = resolveUpdateMirror({ source: "custom", customRepoUrl: "", region: { isChina: false } });
  assert.equal(emptyCustom.mirror, "github");
});

test("resolveUpdateMirror：auto 时沿用已经是目标镜像的本地 origin", async () => {
  const { resolveUpdateMirror, DEFAULT_MIRRORS } = await import("../src/updater/mirror");
  const res = resolveUpdateMirror({
    source: "auto",
    region: { isChina: true },
    currentOrigin: DEFAULT_MIRRORS.atomgit,
  });
  assert.equal(res.url, DEFAULT_MIRRORS.atomgit);
  assert.match(res.reason, /沿用本地 origin/);

  // origin 是 GitHub 但部署在国内：必须切换到 AtomGit，不能被 origin 拖住
  const switched = resolveUpdateMirror({
    source: "auto",
    region: { isChina: true },
    currentOrigin: DEFAULT_MIRRORS.github,
  });
  assert.equal(switched.mirror, "atomgit");
  assert.equal(switched.url, DEFAULT_MIRRORS.atomgit);
});

test("detectRegion：环境变量可强制指定，且带缓存", async () => {
  const { detectRegion, resetRegionCache } = await import("../src/updater/region");
  const prev = process.env.PERSONABOT_REGION;
  try {
    resetRegionCache();
    process.env.PERSONABOT_REGION = "cn";
    const cn = await detectRegion({ force: true });
    assert.equal(cn.isChina, true);
    assert.equal(cn.source, "override");

    process.env.PERSONABOT_REGION = "global";
    const cached = await detectRegion();
    assert.equal(cached.isChina, true, "10 分钟内命中缓存");

    const intl = await detectRegion({ force: true });
    assert.equal(intl.isChina, false);
    assert.equal(intl.source, "override");
  } finally {
    resetRegionCache();
    if (prev === undefined) delete process.env.PERSONABOT_REGION;
    else process.env.PERSONABOT_REGION = prev;
  }
});

test("probeTcp：本机不可达端口返回 false 而不是抛错", async () => {
  const { probeTcp } = await import("../src/updater/region");
  const ok = await probeTcp("127.0.0.1", 1, 800);
  assert.equal(typeof ok, "boolean");
});

test("assertSafeBranch 语义：检查更新对非法分支返回失败信息", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "pb-updater-branch-"));
  process.env.LOG_DIR = join(process.env.DATA_DIR, "logs");
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());

  const { checkUpdate } = await import("../src/updater/service");
  const { settingsService } = await import("../src/settings/service");
  const prev = settingsService.get().updateBranch;
  settingsService.update({ updateBranch: "bad branch; rm -rf /" } as any);
  try {
    const info = await checkUpdate();
    assert.equal(info.ok, false);
    assert.match(info.message, /非法的分支名/);
  } finally {
    settingsService.update({ updateBranch: prev } as any);
  }
});
