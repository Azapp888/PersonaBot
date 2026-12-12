// 跨平台测试入口：Windows 的 cmd 不展开 glob，因此在这里用 fs 列出测试文件
// 再传给 tsx --test，避免 package.json 里写 shell 相关通配符。
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const testDir = join(pkgRoot, "test");

const files = readdirSync(testDir)
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => join(testDir, f));

if (files.length === 0) {
  console.error("no test files found in", testDir);
  process.exit(1);
}

// 始终用「当前 node 直接执行本地 tsx CLI」：
// - 走 `npx` 在无 node_modules / 离线环境会联网解析，报错信息离原因很远；
// - 直接 spawn `tsx.cmd` 在 Windows 上会 EINVAL（.cmd 必须经 shell）。
// 所以既不用 npx、也不用 shell:true —— shell 会把含空格的路径拆成两段
// （实测 ["C:/My","Projects/x.test.ts"]），且 Node 会告警 DEP0190。
//
// 超时口径（曾经出现过偶发 cancelled：整轮 30.1s 结束、分母只有 205/207）：
// 少数用例会访问外网（检查更新打 api.github.com、模型目录 models.dev、搜索提供商），
// 离线/断网环境下 TCP connect 不会立刻被拒，而是挂到超时才失败。
// 实测最慢用例只有 3.5s，所以偶发的 30s 命中不是因为用例本身慢，而是卡在 connect 上。
// 因此：单测超时放宽到 120s（给慢网络留余量，仍能拦住真挂死），外层 spawnSync 只作死锁兜底并放宽。
const PER_TEST_TIMEOUT_MS = 120_000;
const HARD_KILL_TIMEOUT_MS = 30 * 60 * 1000;
const localCli = join(pkgRoot, "node_modules", "tsx", "dist", "cli.mjs");
if (!existsSync(localCli)) {
  console.error(
    `[run-tests] 找不到本地 tsx CLI：${localCli}\n` +
      "请先安装依赖（pnpm install）；本脚本刻意不退回 npx，避免离线环境联网解析。",
  );
  process.exit(1);
}
const command = process.execPath;
const args = [localCli, "--test", `--test-timeout=${PER_TEST_TIMEOUT_MS}`, ...files];

// 统一临时根目录：测试会 mkdtempSync 到 os.tmpdir()，结束后整片清理。
const tmpRoot = mkdtempSync(join(tmpdir(), "personabot-test-"));
const cleanup = () => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响测试结论 */
  }
};

const result = spawnSync(command, args, {
  stdio: "inherit",
  cwd: pkgRoot,
  env: { ...process.env, TMPDIR: tmpRoot, TMP: tmpRoot, TEMP: tmpRoot },
  // 用例挂死时不要永久占住 CI：这只是死锁兜底，正常耗时约 7s，不是「单测超时」。
  timeout: HARD_KILL_TIMEOUT_MS,
  // 不再用 shell：参数已是 [cli.mjs, --test, ...files]，无需 .cmd 包装，
  // 且 shell 会按空格拆路径（含空格的工程目录会直接跑错文件）。
});

cleanup();

if (result.error) {
  console.error("[run-tests]", result.error.message);
  process.exit(1);
}
if (result.signal) {
  console.error(`[run-tests] 测试进程被信号终止：${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
