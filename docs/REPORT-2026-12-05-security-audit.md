# PersonaBot 安全审计修复与近期更新报告

- **报告日期**：2026-12-05
- **对应提交**：`aa437da`（安全修复主提交）及后续文档 / CI 提交
- **审计依据**：`PersonaBot-漏洞报告-2026-12-04.md`（全量审计，26 项）
- **状态**：26 项均已处理；其中 V-25 按报告结论保持现状
- **验证**：服务端 / 管理端 TypeScript 类型检查通过；安全相关单元测试通过；服务端与前端生产构建通过

---

## 1. 摘要

本轮更新围绕三个目标展开：

1. **修复审计报告中的安全漏洞**：覆盖路径穿越、远程命令执行、供应链、日志与凭据泄露、SSRF、管理端 XSS 面、容器基线等。
2. **补齐首次安装体验**：新增初始化引导，首次登录即可完成安全基线、模型接入、模型启用与首个角色创建。
3. **修复持续集成**：修正 GitHub Actions 中 `pnpm/action-setup` 的版本重复指定问题，并统一 CI / Release 的依赖安装与容器冒烟流程。

### 修复数量

| 等级 | 数量 | 状态 |
| --- | ---: | --- |
| 严重 | 6（V-01 ~ V-06） | 已修复 |
| 高危 | 9（V-07 ~ V-15） | 已修复 |
| 中危 | 8（V-16 ~ V-23） | 已修复 |
| 低危 | 3（V-24 ~ V-26） | 已修复 / 按结论接受 |

> V-25 中 `GET /api/setup/probe` 仍公开，但只返回 `{ initialized: boolean }`，不包含账号、模型、配置等任何指纹信息；报告本身也将其标记为可接受。

---

## 2. 漏洞修复清单

### 2.1 严重

| ID | 问题 | 修复要点 |
| --- | --- | --- |
| V-01 | Agent shell 可被任意 QQ 用户调用 | 空白名单默认拒绝；`shouldExposeShellTool` + `createShellAgentTool` 双重鉴权；只认管理员配置的唯一命令前缀 |
| V-02 | 记忆文件路径穿越读取 | `personaId` / `userId` 统一经过 `assertSafePathSegment`，并断言最终路径仍在 `data/memory` 之下 |
| V-03 | 记忆文件路径穿越写入（可 RCE） | 写入只允许 `MEMORY.md` / `USER.md` / `persona-state.md`，路径越界直接拒绝 |
| V-04 | GET 请求即创建记忆目录并落盘 | 读取路径不再触发 `syncMemoryFiles`，目录创建收敛到明确写入流程 |
| V-05 | shell 黑名单可绕过 | 扩充下载即执行、编码 PowerShell、反弹 shell、读取凭据 / 系统账号文件、注册表 SAM 导出等规则 |
| V-06 | Skill 远程同步注入 System Prompt | 增加 Skill 内容风险审查、仓库 owner/repo 白名单、新 Skill 默认禁用、Prompt 标注外部内容 |

### 2.2 高危

| ID | 问题 | 修复要点 |
| --- | --- | --- |
| V-07 | 更新器 `git pull + install + build` 形成供应链 RCE | 安装改为 `--frozen-lockfile --ignore-scripts`；保留分支 / 仓库校验 |
| V-08 | 完整对话与 System Prompt 写入运行日志 | 默认只记录角色、长度、用量；日志读取时对历史 `content` / `reply` / `systemPrompt` 再做一次脱敏 |
| V-09 | 管理端 JWT 存在 localStorage、缺少 CSP | 管理端改为 httpOnly cookie 单通道；登出按 `jti` 立即吊销；下发 CSP |
| V-10 | 开放 API 与记忆导入缺少体积上限 | 流式 / 普通对话补字符上限；导入限制字节与字符数；记忆导入分块处理 |
| V-11 | 已禁用角色仍可通过开放 API 对话 | 普通与流式接口均校验 `persona.enabled`，并返回角色启用状态 |
| V-12 | 会话管理异步竞态导致删错用户会话 | 请求序号 + 卸载标记 + 返回体 persona/user 校验；删除使用详情键；确认框展示消息摘要 |
| V-13 | 模拟对话污染真实记忆 / 统计且不可中止 | 模拟默认 `dryRun`，不写会话 / 日志 / 统计 / 记忆；前端接入 `AbortController`，关闭弹窗即中止 |
| V-14 | `externalId` 可为 `.` / `..` | 统一接入 `assertSafePathSegment`，阻断从开放 API 绕到管理员路径的链路 |
| V-15 | Base URL 可被改写并携带已保存凭据 | 设置、模型、提供商、绘画、搜索地址均校验；拒绝私网 / 环回 / 内嵌凭据；更换主机时清零旧 Key 或要求重新填写 |

### 2.3 中危

| ID | 问题 | 修复要点 |
| --- | --- | --- |
| V-16 | 容器以 root 运行、携带 devDependencies | 运行阶段仅生产依赖、非 root 用户、`--frozen-lockfile`、`HEALTHCHECK` |
| V-17 | 默认密钥可带入生产，`.env.example` 占位值未识别 | 占位值纳入不安全默认检测；生产环境命中直接拒绝启动 |
| V-18 | 解密失败静默返回密文 | 解密失败抛出 `SecretDecryptError`；业务读取使用宽松版本并记录告警 |
| V-19 | 4xx 回显内部异常细节 | 4xx 返回固定文案，详细错误只写日志 |
| V-20 | Google 图片 URL 裸 `fetch` 导致 SSRF | 统一走带私网校验的 `downloadImageAsDataUrl` |
| V-21 | SSE hijack 后缺少安全响应头 | 在 `reply.hijack()` 前手动补齐 `nosniff` / `DENY` / `no-referrer` 等头 |
| V-22 | 登录限流仅按 IP，易绕过 | 增加账号维度限流；登录成功 / 失败写审计日志 |
| V-23 | 管理员敏感操作无审计 | 新增 `audit` 分类，覆盖登录 / 登出、Bot、角色、会话、API Key、设置、模型与提供商、搜索提供商 |

### 2.4 低危

| ID | 问题 | 修复要点 |
| --- | --- | --- |
| V-24 | 前端写操作缺少 catch / AbortController，Button 默认类型不明 | 统一错误提示；模拟流可中止；`Button` 默认 `type="button"` |
| V-25 | `/api/setup/probe` 公开 | 按报告结论接受；仅返回初始化布尔值 |
| V-26 | 前端 URL 拼接未编码 | 统一使用 `encodeURIComponent` / `toQuery()` |

---

## 3. 重点安全设计

### 3.1 服务器 Agent

- 空白名单 = **关闭**，不再等同于允许所有人。
- 命令前缀只认管理员配置的那一个，硬编码的 `/shell`、`!sh`、`!shell` 已失效。
- 「前缀命令」与「模型工具调用」共用授权闸门，工具执行前再次校验。
- 黑名单覆盖灾难性命令和常见数据窃取手法，但黑名单不是唯一防线，白名单与二次鉴权才是核心。

### 3.2 记忆文件隔离

- 目录名只允许安全字符，拒绝 `.`、`..`、斜杠、反斜杠、控制字符。
- 断言最终路径必须位于 `data/memory` 下。
- 只允许三个固定文件名，避免任意文件读写。
- 读取接口不再产生副作用，避免 GET 请求创建目录或覆盖文件。

### 3.3 管理端会话

- 浏览器端不再保存 JWT 到 `localStorage`。
- 登录后由服务端下发 `httpOnly` + `SameSite=Lax` cookie，生产环境自动 `Secure`。
- 登出按 `jti` 吊销，7 天 TTL 不再是唯一失效手段。
- 页面加载通过 `/api/auth/me` 恢复登录态。

### 3.4 地址与凭据

- 会被服务端携带密钥访问的地址（设置、模型、提供商、绘画、搜索）统一校验：
  - 只允许 http / https；
  - 拒绝 URL 内嵌用户名 / 密码；
  - 拒绝私网、环回、链路本地地址。
- 更换 API Base 主机时：
  - 不自动复用旧 Key；
  - 要求显式填写新 Key，或主动清空旧 Key。

### 3.5 日志

- 新日志默认只记录结构、长度、用量、耗时与错误分类。
- 历史日志在读取 / 导出时再次脱敏，避免旧数据继续泄露聊天原文。
- Pino 对 `clientSecret` / `apiKey` / `password` 等字段做 redact。

### 3.6 容器

- 运行镜像仅安装生产依赖。
- 使用非 root 用户运行。
- 提供 `HEALTHCHECK`，并在 Release 流程中启动容器做冒烟测试。
- 构建来源可信，因此保留 `better-sqlite3` 的原生模块安装脚本；仅更新器处理外部仓库时才强制 `--ignore-scripts`。

---

## 4. 初始化引导与体验改进

首次登录且未初始化时，管理后台自动进入 `/setup`：

| 步骤 | 内容 |
| --- | --- |
| 01 安全基线 | 检查 `ADMIN_PASSWORD` / `JWT_SECRET` / `ENCRYPTION_KEY`，仍是默认值或占位值时提示加固 |
| 02 模型提供商 | 选择预设、填写 API Key，一键检测可用模型 |
| 03 启用模型 | 勾选并批量启用常用模型 |
| 04 首个角色 | 创建角色名称与人设提示词，可跳过 |
| 05 完成 | 汇总配置，给出 Bot 接入、角色完善与安全加固建议 |

引导状态保存在 `settings.setupState`：

- 老库若已有启用模型，升级后不会被强制拉进引导；
- 进入引导页会幂等写入 `pending`；
- 可在「系统设置 → 系统信息与运维操作」中重新运行，不会清空现有模型与角色。

---

## 5. CI / 发布流程修复

### 问题

GitHub Actions 在 `pnpm/action-setup@v4` 步骤失败：

- `package.json` 已声明 `packageManager: pnpm@9.0.0`；
- workflow 又写了 `with: version: 9`；
- 两处版本声明冲突，action 直接退出，后续 typecheck / test / build 全部被跳过。

### 修复

- CI 与 Release 均移除 `version: 9`，改由 `packageManager` 自动决定版本。
- Release 的依赖安装改为 `pnpm install --frozen-lockfile`。
- Release 包补充多语言 README 目录。
- 容器冒烟测试增加失败退出码，健康检查不通过时任务会真正失败。
- CI 增加 `workflow_dispatch`、只读权限与并发取消，避免重复运行占用额度。

---

## 6. 验证结果

| 项目 | 结果 |
| --- | --- |
| 服务端 `tsc --noEmit` | 通过 |
| 管理端 `tsc --noEmit` | 通过 |
| `shell.test.ts` + `url.test.ts` | 13 项通过 |
| 管理端生产构建 | 通过 |
| 服务端生产构建 + 资源复制 | 通过 |
| 本地完整测试 | 受 Node v26 与 better-sqlite3（Node 20 编译）不兼容影响，部分测试 `ERR_DLOPEN_FAILED`；属于本机环境问题，CI 使用 Node 20 验证 |

---

## 7. 升级与部署注意事项

1. **重新构建**：源码修复需要重新执行 `pnpm build`；仅替换源码不会更新已运行的 `dist/`。
2. **生产环境变量**：生产必须设置非默认的 `ADMIN_PASSWORD` / `JWT_SECRET` / `ENCRYPTION_KEY`，否则服务会拒绝启动。
3. **登录方式变化**：管理后台改为 cookie 会话；如果使用反向代理，请确保同源访问或正确配置 `CORS_ORIGINS`。
4. **Agent 白名单**：升级后空白名单保持关闭；需要服务器命令时，显式配置 `AGENT_SHELL_ALLOWED_USERS` 与命令前缀。
5. **Base URL**：如果使用内网自建模型 / 搜索服务，会被新的私网地址校验拒绝；请通过受信任的同源网关暴露，或等待后续提供显式内网白名单配置。
6. **容器**：使用新的 Dockerfile 构建，确认数据目录与日志目录对非 root 用户可写。

---

## 8. 遗留与后续建议

- V-25 按报告结论接受，若后续需要进一步降低指纹，可把 probe 合并进登录页初始化状态接口。
- 建议在 CI 中增加依赖审计与容器镜像扫描（如 `pnpm audit`、Trivy），作为后续独立任务。
- 建议为 Base URL 增加可配置的「允许私网地址」白名单，兼顾自托管模型与 SSRF 防护。
- 本地开发建议使用 Node 20，或重新编译 `better-sqlite3` 后再运行完整测试。

---

## 9. 相关文件

- 安全修复主提交：`aa437da`
- 漏洞报告：`PersonaBot-漏洞报告-2026-12-04.md`
- CI：`.github/workflows/ci.yml`
- 发布：`.github/workflows/release.yml`
- 多语言 README：`README.md`、`docs/readme/`
- 关键实现：
  - `packages/server/src/memory/service.ts`
  - `packages/server/src/agent/shell.ts`
  - `packages/server/src/agent/index.ts`
  - `packages/server/src/routes/models.ts`
  - `packages/server/src/routes/logs.ts`
  - `packages/server/src/pipeline/message-pipeline.ts`
  - `packages/server/src/audit/log.ts`
  - `packages/server/src/utils/url.ts`
  - `packages/admin/src/lib/api.ts`
  - `packages/admin/src/lib/auth.tsx`
  - `packages/admin/src/pages/Personas.tsx`

---

## 10. 发布产物与下载

Release 工作流已重构，打 `v*` 标签后自动构建并发布：

| 产物 | 说明 |
| --- | --- |
| `personabot-<版本>-windows-x64.zip` | Windows 免安装包，内置 Node.js 运行时与生产依赖，解压后运行 `start.cmd` |
| `personabot-<版本>-linux-x64.tar.gz` | Linux 免安装包，内置 Node.js 运行时与生产依赖，解压后运行 `./start.sh` |
| `personabot-<版本>-deploy.tar.gz` | 部署包：源码 + 前后端构建产物 + Dockerfile / Compose |
| `SHA256SUMS.txt` | 所有发布产物的 SHA-256 校验和 |

Docker 镜像同时推送到 GitHub Container Registry：

- `ghcr.io/azapp888/personabot:<版本>`
- `ghcr.io/azapp888/personabot:latest`

发布页会附上安装步骤、Docker 运行命令与升级提示，README 顶部提供 Release 徽章与下载入口。
