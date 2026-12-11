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

// 优先用本地 tsx 的 CLI 入口（由当前 node 直接执行）：
// 走 `npx` 在无 node_modules / 离线环境下会尝试联网解析，报错信息也离原因很远；
// 直接 spawn `tsx.cmd` 在 Windows 上会 EINVAL（.cmd 需要 shell）。
const localCli = join(pkgRoot, "node_modules", "tsx", "dist", "cli.mjs");
const useLocal = existsSync(localCli);
const command = useLocal ? process.execPath : "npx";
const args = useLocal
  ? [localCli, "--test", "--test-timeout=30000", ...files]
  : ["tsx", "--test", "--test-timeout=30000", ...files];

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
  // 用例挂死时不要永久占住 CI：外部超时兜底。
  timeout: 10 * 60 * 1000,
  shell: !useLocal && process.platform === "win32",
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
