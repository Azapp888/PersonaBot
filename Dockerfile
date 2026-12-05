# syntax=docker/dockerfile:1

# ---------- 构建阶段：安装全部依赖并编译前端 / 服务端 ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.0.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/server/package.json packages/server/package.json
COPY packages/admin/package.json packages/admin/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# ---------- 生产依赖阶段：只保留 runtime 依赖，不复制 devDependencies ----------
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.0.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/server/package.json packages/server/package.json
COPY packages/admin/package.json packages/admin/package.json
# better-sqlite3 需要执行 install 脚本编译/下载原生二进制，这里保留脚本但锁定 lockfile。
# 更新器（updater）执行的外部仓库安装才必须 --ignore-scripts，镜像构建来源可信。
RUN pnpm install --prod --frozen-lockfile && pnpm store prune

# ---------- 运行阶段：非 root、仅生产依赖、只带构建产物 ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN corepack enable \
    && groupadd --system app \
    && useradd --system --gid app --create-home --shell /usr/sbin/nologin app
# 构建时注入当前提交，供「检查更新」在容器内对比版本
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=${GIT_COMMIT}
ENV NODE_ENV=production
ENV PERSONABOT_DEPLOY=docker
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/packages/server/package.json ./packages/server/package.json
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/admin/dist ./packages/server/public
RUN mkdir -p /app/data /app/logs && chown -R app:app /app/data /app/logs
USER app
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "packages/server/dist/index.js"]
