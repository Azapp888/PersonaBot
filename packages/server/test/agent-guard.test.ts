import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 独立临时数据目录，必须在导入 config 之前设置（shell 工具执行时会读 settings）。
const dir = mkdtempSync(join(tmpdir(), "personabot-agent-"));
process.env.DATA_DIR = dir;
process.env.LOG_DIR = join(dir, "logs");

before(async () => {
  const { getDb } = await import("../src/db");
  const { runMigrations } = await import("../src/db/migrate");
  runMigrations(getDb());
});

test("detectShellCommand：只认配置前缀，硬编码触发器已失效", async () => {
  const { detectShellCommand } = await import("../src/agent");
  assert.equal(detectShellCommand("/sh id", "/sh"), "id");
  assert.equal(detectShellCommand("/sh　id", "/sh"), "id", "全角空格同样识别");
  assert.equal(detectShellCommand("/shutdown now", "/sh"), null, "前缀后必须跟空白");
  assert.equal(detectShellCommand("!sh whoami", "/sh"), null);
  assert.equal(detectShellCommand("!shell dir", "/sh"), null);
  assert.equal(detectShellCommand("/shell id", "/sh"), null);
  assert.equal(detectShellCommand("/sh", "/sh"), null, "只有前缀不带命令时不执行");
  assert.equal(detectShellCommand("", "/sh"), null);
});

test("detectShellCommand：前缀留空即关闭入口", async () => {
  const { detectShellCommand } = await import("../src/agent");
  assert.equal(detectShellCommand("/sh id", ""), null);
  assert.equal(detectShellCommand("id", "   "), null);
});

test("createShellAgentTool：未授权用户拿不到执行结果", async () => {
  const { createShellAgentTool } = await import("../src/agent");
  const tool = createShellAgentTool({ userId: "99999", allowedUsers: "10001" });
  const r = await tool.execute({ command: "echo pwned" });
  assert.equal(r.ok, false);
  assert.ok(r.output.includes("没有执行服务器命令的权限"));
  assert.ok(!r.output.includes("pwned"), "未授权时不得产生命令输出");
});

test("createShellAgentTool：空白名单默认拒绝", async () => {
  const { createShellAgentTool } = await import("../src/agent");
  for (const allowedUsers of ["", "   ", undefined]) {
    const tool = createShellAgentTool({ userId: "10001", allowedUsers });
    const r = await tool.execute({ command: "echo pwned" });
    assert.equal(r.ok, false, `allowedUsers=${JSON.stringify(allowedUsers)} 应被拒绝`);
    assert.ok(!r.output.includes("pwned"));
  }
});

test("createShellAgentTool：白名单内用户可正常执行", async () => {
  const { createShellAgentTool } = await import("../src/agent");
  const tool = createShellAgentTool({ userId: "10001", allowedUsers: "10001,10002" });
  const r = await tool.execute({ command: "echo hello-agent" });
  assert.equal(r.ok, true);
  assert.ok(r.output.includes("hello-agent"));
});

test("createShellAgentTool：危险命令仍被黑名单拦截", async () => {
  const { createShellAgentTool } = await import("../src/agent");
  const tool = createShellAgentTool({ userId: "10001", allowedUsers: "10001" });
  const r = await tool.execute({ command: "rm -rf /" });
  assert.equal(r.ok, false);
  assert.ok(r.output.includes("安全策略"));
});
