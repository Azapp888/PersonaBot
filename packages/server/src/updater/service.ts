import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { logger } from "../logger";
import { settingsService } from "../settings/service";
import { fetchWithTimeout } from "../utils/http";
import { detectRegion, type RegionInfo } from "./region";
import { mirrorOf, resolveUpdateMirror, type ResolvedMirror } from "./mirror";

/** 从起点向上查找含 .git 的仓库根目录。 */
export function findRepoRoot(start: string): string | null {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export type DeployMode = "git" | "docker" | "unknown";

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

/** 进度回调：每一步的开始 / 输出 / 结束都会推给前端。 */
export interface UpdateProgressEvent {
  type: "step" | "log" | "progress" | "done" | "restart";
  /** 步骤标识：region / mirror / workspace / fetch / pull / install / build / restart */
  step?: string;
  /** 步骤名称（给人看） */
  name?: string;
  status?: "start" | "ok" | "fail" | "skip";
  /** 0-100 的总体进度估计 */
  percent?: number;
  /** 文本输出（命令输出片段 / 说明） */
  message?: string;
  /** done 事件里带上的最终结果摘要 */
  result?: Pick<UpdateResult, "ok" | "message" | "previousCommit" | "newCommit" | "restartRequired" | "guidance">;
}
export type UpdateProgressSink = (event: UpdateProgressEvent) => void;

/** 在指定工作目录执行命令（git / pnpm），带超时与输出上限。 */
function run(cmd: string, cwd: string, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    exec(
      cmd,
      { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) => {
        const code = err && typeof (err as any).code === "number" ? ((err as any).code as number) : err ? 1 : 0;
        resolve({ ok: !err, stdout: (stdout ?? "").trim(), stderr: (stderr ?? "").trim(), code });
      },
    );
  });
}

/** 是否运行在容器中：/.dockerenv 存在，或 cgroup 中含 docker/kubepods。 */
export function isRunningInContainer(): boolean {
  if (process.env.PERSONABOT_DEPLOY === "docker") return true;
  if (existsSync("/.dockerenv")) return true;
  if (process.env.KUBERNETES_SERVICE_HOST) return true;
  return false;
}

/** 识别部署方式：git 仓库优先，其次容器，最后未知。可用 PERSONABOT_FORCE_DEPLOY_MODE 强制覆盖。 */
export function detectDeployMode(): DeployMode {
  const forced = process.env.PERSONABOT_FORCE_DEPLOY_MODE;
  if (forced === "git" || forced === "docker" || forced === "unknown") return forced;
  if (repoRoot()) return "git";
  if (isRunningInContainer()) return "docker";
  return "unknown";
}

/** 当前构建的版本标识：Docker 构建时通过 GIT_COMMIT 注入，本地回退到 package 版本。 */
export function currentVersion(): string | null {
  return process.env.GIT_COMMIT || process.env.APP_VERSION || process.env.npm_package_version || null;
}

function repoRoot(): string | null {
  const fromEnv = process.env.PERSONABOT_REPO_ROOT;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  return findRepoRoot(__dirname) ?? findRepoRoot(process.cwd());
}

export interface UpdateInfo {
  available: boolean;
  ok: boolean;
  mode: DeployMode;
  repoRoot: string | null;
  repoUrl: string | null;
  branch: string;
  currentCommit: string | null;
  currentCommitDate: string | null;
  remoteCommit: string | null;
  remoteCommitDate: string | null;
  behind: number;
  ahead: number;
  remoteMessage: string | null;
  message: string;
  /** 非 git 部署时给用户的操作指引。 */
  guidance: string | null;
  /** 能否在本进程内执行一键更新。 */
  canAutoUpdate: boolean;
  /** 部署地域检测结果（决定从哪个镜像更新）。 */
  region: RegionInfo;
  /** 本次实际使用的镜像信息。 */
  mirror: ResolvedMirror;
}

const DOCKER_GUIDANCE = [
  "Docker 部署无法在容器内自动更新，请在宿主机项目目录执行：",
  "  docker compose build --pull",
  "  docker compose up -d",
  "（若使用镜像仓库：docker compose pull && docker compose up -d）",
].join("\n");

function parseRepo(url: string): { owner: string; repo: string } | null {
  const m = url
    .replace(/\.git$/, "")
    .match(/github\.com[:/]([^/]+)\/([^/]+)/);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

interface GhCommit {
  sha: string;
  commit: { message: string; committer?: { date?: string }; author?: { date?: string } };
}

/** 通过 GitHub API 查询分支最新提交（不依赖本地 git，供 Docker 部署使用）。 */
async function fetchRemoteCommit(
  repoUrl: string,
  branch: string,
  token?: string,
  timeoutMs = 20000,
): Promise<{ sha: string; date: string | null; message: string } | null> {
  const parsed = parseRepo(repoUrl);
  if (!parsed) return null;
  const headers: Record<string, string> = { "User-Agent": "PersonaBot", Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithTimeout(
    // branch 来自后台设置：作为路径段必须编码，避免 ../ 或 ? 改变请求目标。
    `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(branch)}`,
    { headers, timeoutMs },
  );
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const data = (await res.json()) as GhCommit;
  return {
    sha: data.sha,
    date: data.commit.committer?.date ?? data.commit.author?.date ?? null,
    message: data.commit.message?.split("\n")[0] ?? null,
  } as any;
}

/** 读取本地 origin 地址（无仓库时为空）。 */
async function currentOrigin(root: string | null): Promise<string | null> {
  if (!root) return null;
  const res = await run("git config --get remote.origin.url", root, 10000);
  return res.ok ? res.stdout : null;
}

/** 解析本次更新应使用的镜像（地域 + 设置）。 */
export async function resolveMirrorForUpdate(opts: { root?: string | null; region?: RegionInfo } = {}): Promise<{
  region: RegionInfo;
  mirror: ResolvedMirror;
}> {
  const settings = settingsService.get() as any;
  const region = opts.region ?? (await detectRegion());
  const root = opts.root === undefined ? repoRoot() : opts.root;
  const mirror = resolveUpdateMirror({
    source: settings.updateMirrorSource,
    customRepoUrl: settings.updateRepoUrl,
    region,
    currentOrigin: await currentOrigin(root),
  });
  return { region, mirror };
}

/** 检测是否有新版本。git 部署走本地 git，容器部署走 GitHub API。 */
export async function checkUpdate(): Promise<UpdateInfo> {
  const settings = settingsService.get() as any;
  const branch = settings.updateBranch || "main";
  const token: string | undefined = settings.githubToken || undefined;
  const root = repoRoot();
  const mode = detectDeployMode();
  const { region, mirror } = await resolveMirrorForUpdate({ root });
  const configuredRepoUrl: string | null = mirror.url;

  try {
    // 两套部署方式用同一份设置，校验也必须一致（旧实现只在 git 分支里校验）。
    assertSafeBranch(branch);
  } catch (err) {
    return {
      available: false,
      ok: false,
      mode,
      repoRoot: root,
      repoUrl: configuredRepoUrl,
      branch,
      currentCommit: null,
      currentCommitDate: null,
      remoteCommit: null,
      remoteCommitDate: null,
      behind: 0,
      ahead: 0,
      remoteMessage: null,
      message: (err as Error).message,
      guidance: mode === "docker" ? DOCKER_GUIDANCE : null,
      canAutoUpdate: false,
      region,
      mirror,
    };
  }

  const base: UpdateInfo = {
    available: false,
    ok: false,
    mode,
    repoRoot: root,
    repoUrl: configuredRepoUrl,
    branch,
    currentCommit: null,
    currentCommitDate: null,
    remoteCommit: null,
    remoteCommitDate: null,
    behind: 0,
    ahead: 0,
    remoteMessage: null,
    message: "",
    guidance: null,
    canAutoUpdate: mode === "git",
    region,
    mirror,
  };

  if (mode === "git" && root) {
    return checkUpdateViaGit(root, branch, base, mirror);
  }

  // Docker / 未知：通过 GitHub API 对比构建时注入的提交与远端最新提交
  const repoUrl = configuredRepoUrl;
  if (!repoUrl) {
    return {
      ...base,
      message: mode === "docker" ? "容器部署，请配置仓库地址后检查更新。" : "无法确定部署方式，请配置仓库地址后重试。",
      guidance: mode === "docker" ? DOCKER_GUIDANCE : null,
    };
  }

  const local = currentVersion();
  base.currentCommit = local;
  try {
    const remote = await fetchRemoteCommit(repoUrl, branch, token);
    if (!remote) {
      return { ...base, message: "无法解析仓库地址，请检查配置。", guidance: mode === "docker" ? DOCKER_GUIDANCE : null };
    }
    base.remoteCommit = remote.sha;
    base.remoteCommitDate = remote.date;
    base.remoteMessage = remote.message;
    if (local && /^[0-9a-f]{7,40}$/i.test(local)) {
      // 本地是 commit sha（构建时注入），可与远端 sha 直接对比；
      // semver 版本号（npm_package_version 回退）与 sha 无可比性，不能按 sha 判断。
      const shortLocal = local.slice(0, 7);
      base.available = remote.sha.slice(0, 7) !== shortLocal;
      base.message = base.available
        ? `发现新版本（远端 ${remote.sha.slice(0, 8)}）`
        : "已是最新版本";
    } else {
      base.available = true;
      base.message = `远端最新提交 ${remote.sha.slice(0, 8)}（本地无版本标识，建议更新）`;
    }
    base.ok = true;
    base.guidance = mode === "docker" ? DOCKER_GUIDANCE : null;
    return base;
  } catch (err) {
    return {
      ...base,
      message: `查询远端失败：${(err as Error).message}`,
      guidance: mode === "docker" ? DOCKER_GUIDANCE : null,
    };
  }
}

/** branch 由后台设置写入，拼进 git 命令前必须校验，防命令注入。 */
function assertSafeBranch(branch: string): void {
  // 禁止以 "-" 开头：否则可被当作 git 选项（当前靠"凑不出合法选项"侥幸安全）。
  if (!/^(?!-)[A-Za-z0-9._\/-]+$/.test(branch)) {
    throw new Error(`非法的分支名：${branch}`);
  }
}

/** git 部署的检查逻辑：从选定镜像 fetch + 对比本地 HEAD 与远端。 */
async function checkUpdateViaGit(
  root: string,
  branch: string,
  base: UpdateInfo,
  mirror: ResolvedMirror,
): Promise<UpdateInfo> {
  try {
    assertSafeBranch(branch);
  } catch (err) {
    return { ...base, message: (err as Error).message };
  }
  const inGit = await run("git rev-parse --is-inside-work-tree", root, 10000);
  if (!inGit.ok || inGit.stdout !== "true") {
    return { ...base, message: "当前目录不是 Git 工作区，无法检查更新。" };
  }

  const currentRes = await run("git rev-parse HEAD", root, 10000);
  const currentCommit = currentRes.ok ? currentRes.stdout : null;
  const currentDateRes = await run("git show -s --format=%cI HEAD", root, 10000);
  const currentCommitDate = currentDateRes.ok ? currentDateRes.stdout : null;

  // 直接从选定镜像取远端信息：不改动用户的 origin 配置，国内机器也不会去连 GitHub。
  const fetchRes = await run(`git fetch --prune ${mirror.url} ${branch}`, root, 60000);
  if (!fetchRes.ok) {
    return {
      ...base,
      currentCommit,
      currentCommitDate,
      message: `从 ${mirror.mirror} 拉取远端信息失败：${fetchRes.stderr || fetchRes.stdout || "未知错误"}`,
    };
  }

  const remoteRef = "FETCH_HEAD";
  const remoteCommitRes = await run(`git rev-parse ${remoteRef}`, root, 10000);
  const remoteCommit = remoteCommitRes.ok ? remoteCommitRes.stdout : null;
  const remoteDateRes = await run(`git show -s --format=%cI ${remoteRef}`, root, 10000);
  const remoteCommitDate = remoteDateRes.ok ? remoteDateRes.stdout : null;
  const remoteMsgRes = await run(`git show -s --format=%s ${remoteRef}`, root, 10000);
  const remoteMessage = remoteMsgRes.ok ? remoteMsgRes.stdout : null;

  let behind = 0;
  let ahead = 0;
  const countRes = await run(`git rev-list --left-right --count HEAD...${remoteRef}`, root, 15000);
  if (countRes.ok) {
    const [a, b] = countRes.stdout.split(/\s+/).map((n) => Number(n));
    ahead = Number.isFinite(a) ? a : 0;
    behind = Number.isFinite(b) ? b : 0;
  }

  return {
    ...base,
    available: behind > 0,
    ok: true,
    currentCommit,
    currentCommitDate,
    remoteCommit,
    remoteCommitDate,
    behind,
    ahead,
    remoteMessage,
    message:
      behind > 0
        ? `发现新版本，落后 ${mirror.mirror} 远端 ${behind} 个提交`
        : ahead > 0
          ? `本地领先远端 ${ahead} 个提交（无需更新）`
          : `已是最新版本（${mirror.mirror}）`,
  };
}

export interface UpdateStep {
  name: string;
  ok: boolean;
  output: string;
}

export interface UpdateResult {
  ok: boolean;
  mode: DeployMode;
  steps: UpdateStep[];
  message: string;
  previousCommit: string | null;
  newCommit: string | null;
  restartRequired: boolean;
  /** 无法自动更新时给用户的操作指引。 */
  guidance: string | null;
  /** 本次更新使用的镜像（失败时也可能为 null）。 */
  mirror?: string | null;
  /** 是否已经触发进程重启。 */
  restarting?: boolean;
}

export interface ApplyUpdateOptions {
  /** 进度回调（SSE 端点用）。 */
  onEvent?: UpdateProgressSink;
  /** 成功后是否自动重启进程（SSE 端点默认 true）。 */
  autoRestart?: boolean;
}

/** 触发进程重启：默认退出，由 systemd / pm2 / docker restart 策略拉起。 */
export function restartProcess(delayMs = 800): void {
  logger.info("self update finished, restarting process");
  setTimeout(() => process.exit(0), delayMs);
}

/** 更新过程中各步骤的进度权重（总和 100）。 */
const STEP_WEIGHT: Record<string, number> = {
  region: 4,
  mirror: 4,
  workspace: 4,
  fetch: 10,
  pull: 20,
  install: 26,
  build: 30,
  restart: 2,
};

/**
 * 执行一键更新（带进度回调）。
 *
 * 与旧实现的区别：
 * - 先检测地域并选择镜像（国内走 AtomGit），再从该镜像拉取；
 * - 每一步通过 onEvent 推送进度，前端可以显示全屏进度条；
 * - autoRestart=true 时构建成功后自动重启进程。
 */
export async function applyUpdate(opts: ApplyUpdateOptions = {}): Promise<UpdateResult> {
  const emit = opts.onEvent ?? (() => undefined);
  const steps: UpdateStep[] = [];
  let percent = 0;
  const advance = (step: string, ratio = 1) => {
    percent = Math.min(99, percent + (STEP_WEIGHT[step] ?? 5) * ratio);
    return Math.round(percent);
  };
  const stepStart = (step: string, name: string) => {
    emit({ type: "step", step, name, status: "start", percent: Math.round(percent) });
  };
  const stepEnd = (step: string, name: string, ok: boolean, output: string) => {
    emit({ type: "step", step, name, status: ok ? "ok" : "fail", percent: advance(step), message: output.slice(0, 4000) });
    steps.push({ name, ok, output });
  };

  const mode = detectDeployMode();
  if (mode === "docker" || mode === "unknown") {
    const result: UpdateResult = {
      ok: false,
      mode,
      steps: [],
      message:
        mode === "docker"
          ? "Docker 部署无法在容器内自动更新，请按下方指引在宿主机执行。"
          : "未识别到 Git 仓库，无法自动更新。",
      previousCommit: currentVersion(),
      newCommit: null,
      restartRequired: false,
      guidance: mode === "docker" ? DOCKER_GUIDANCE : null,
    };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  const root = repoRoot();
  if (!root) {
    const result: UpdateResult = { ok: false, mode, steps, message: "未找到 Git 仓库，无法自动更新。", previousCommit: null, newCommit: null, restartRequired: false, guidance: null };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  const settings = settingsService.get() as any;
  const branch = settings.updateBranch || "main";
  try {
    assertSafeBranch(branch);
  } catch (err) {
    const result: UpdateResult = { ok: false, mode, steps, message: (err as Error).message, previousCommit: null, newCommit: null, restartRequired: false, guidance: null };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  // 1. 地域检测
  stepStart("region", "检测部署地域");
  const region = await detectRegion();
  stepEnd("region", "检测部署地域", true, region.message);

  // 2. 选择镜像
  stepStart("mirror", "选择更新镜像");
  const origin = await currentOrigin(root);
  const mirror = resolveUpdateMirror({
    source: settings.updateMirrorSource,
    customRepoUrl: settings.updateRepoUrl,
    region,
    currentOrigin: origin,
  });
  stepEnd("mirror", "选择更新镜像", true, `${mirror.reason}\n仓库：${mirror.url}`);

  const previousRes = await run("git rev-parse HEAD", root, 10000);
  const previousCommit = previousRes.ok ? previousRes.stdout : null;

  // 3. 工作区检查
  stepStart("workspace", "检查工作区");
  const statusRes = await run("git status --porcelain", root, 10000);
  const dirty = statusRes.ok && statusRes.stdout.length > 0;
  if (dirty) {
    stepEnd("workspace", "检查工作区", false, "工作区存在未提交改动，已中止更新，避免覆盖你的修改。请先提交或备份后再试。");
    const result: UpdateResult = { ok: false, mode, steps, message: "工作区不干净，已中止更新。", previousCommit, newCommit: previousCommit, restartRequired: false, guidance: null, mirror: mirror.mirror };
    emit({ type: "done", percent: 100, result });
    return result;
  }
  stepEnd("workspace", "检查工作区", true, "工作区干净");

  // 4. 从选定镜像拉取
  stepStart("fetch", "拉取远端信息");
  const fetchRes = await run(`git fetch ${mirror.url} ${branch}`, root, 180000);
  stepEnd("fetch", "拉取远端信息", fetchRes.ok, fetchRes.stdout || fetchRes.stderr || `从 ${mirror.mirror} 获取 ${branch}`);
  if (!fetchRes.ok) {
    const result: UpdateResult = { ok: false, mode, steps, message: `拉取失败：${fetchRes.stderr || fetchRes.stdout}`, previousCommit, newCommit: previousCommit, restartRequired: false, guidance: null, mirror: mirror.mirror };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  stepStart("pull", "合入新代码");
  const pullRes = await run(`git pull --ff-only ${mirror.url} ${branch}`, root, 180000);
  stepEnd("pull", "合入新代码", pullRes.ok, pullRes.stdout + (pullRes.stderr ? `\n${pullRes.stderr}` : ""));
  if (!pullRes.ok) {
    const result: UpdateResult = { ok: false, mode, steps, message: `合入代码失败：${pullRes.stderr || pullRes.stdout}`, previousCommit, newCommit: previousCommit, restartRequired: false, guidance: null, mirror: mirror.mirror };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  // 拉取成功后代码已经是新提交：后续失败分支必须报告真实 HEAD，
  // 否则 UI 显示的提交号与会话里跑的代码不一致（旧实现直接写 previousCommit）。
  const headRes = await run("git rev-parse HEAD", root, 10000);
  const pulledCommit = headRes.ok ? headRes.stdout : previousCommit;
  const rollbackHint = `代码已更新到 ${pulledCommit?.slice(0, 8)}。如需回滚：git reset --hard ${previousCommit ?? "<原提交>"}`;

  // 供应链风险：拉下来的依赖与构建脚本会在同一进程权限下执行。
  // 因此用 `--ignore-scripts` 关闭依赖的 postinstall（一次性供应链 RCE 的主要入口），
  // 并只构建本项目自身的 TypeScript / Vite 产物。需要原生模块时请在宿主机手动安装。
  stepStart("install", "安装依赖");
  const installRes = await run("pnpm install --frozen-lockfile --ignore-scripts", root, 300000);
  stepEnd("install", "安装依赖（--ignore-scripts）", installRes.ok, installRes.stdout + (installRes.stderr ? `\n${installRes.stderr}` : ""));
  if (!installRes.ok) {
    const result: UpdateResult = { ok: false, mode, steps, message: `依赖安装失败。${rollbackHint}`, previousCommit, newCommit: pulledCommit, restartRequired: true, guidance: rollbackHint, mirror: mirror.mirror };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  stepStart("build", "构建");
  const buildRes = await run("pnpm build", root, 600000);
  stepEnd("build", "构建", buildRes.ok, buildRes.stdout + (buildRes.stderr ? `\n${buildRes.stderr}` : ""));
  if (!buildRes.ok) {
    const result: UpdateResult = { ok: false, mode, steps, message: `构建失败。${rollbackHint}`, previousCommit, newCommit: pulledCommit, restartRequired: true, guidance: rollbackHint, mirror: mirror.mirror };
    emit({ type: "done", percent: 100, result });
    return result;
  }

  const newRes = await run("git rev-parse HEAD", root, 10000);
  const newCommit = newRes.ok ? newRes.stdout : previousCommit;
  const changed = previousCommit !== newCommit;
  logger.info({ previousCommit, newCommit, changed, mirror: mirror.mirror }, "self update applied");
  const result: UpdateResult = {
    ok: true,
    mode,
    steps,
    message: changed ? "更新完成，服务即将自动重启。" : "已是最新版本，依赖与构建已刷新。",
    previousCommit,
    newCommit,
    restartRequired: true,
    guidance: null,
    mirror: mirror.mirror,
  };
  emit({ type: "done", percent: 100, result });

  if (opts.autoRestart !== false) {
    emit({ type: "restart", step: "restart", name: "重启服务", status: "start", percent: 100, message: "正在重启服务，稍后请刷新页面" });
    result.restarting = true;
    restartProcess();
  }
  return result;
}

export function updateRepoRoot(): string {
  return resolve(repoRoot() ?? process.cwd());
}

/** 当前 origin 地址（供地域/镜像展示与测试）。 */
export async function currentOriginUrl(): Promise<string | null> {
  return currentOrigin(repoRoot());
}

/** 当前镜像类型（供展示）。 */
export function mirrorKindOf(url: string | null | undefined): "atomgit" | "github" | null {
  return mirrorOf(url);
}
