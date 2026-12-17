import type { RegionInfo } from "./region";

/**
 * 更新镜像（代码源）选择。
 *
 * 同一份代码发布在两个远端：国内 AtomGit 与境外 GitHub。
 * 部署在国内时优先 AtomGit（GitHub 常常拉不动），境外时优先 GitHub。
 * 用户可在设置里强制指定，或填自己的镜像地址。
 */
export type UpdateMirror = "auto" | "atomgit" | "github" | "custom";

export const DEFAULT_MIRRORS = {
  atomgit: "https://atomgit.com/Azapp_/PersonaBot.git",
  github: "https://github.com/Azapp888/PersonaBot.git",
} as const;

export interface ResolvedMirror {
  /** 实际使用的远端地址。 */
  url: string;
  /** 实际使用的镜像类型（auto 已被解析成具体类型）。 */
  mirror: "atomgit" | "github" | "custom";
  /** 为什么选它，用于界面展示。 */
  reason: string;
  /** 是否是国内镜像。 */
  isChina: boolean;
}

/** 归一化 git 地址，便于比较「设置里的地址」与「已知镜像」。 */
export function normalizeRepoUrl(url: string | null | undefined): string {
  return String(url ?? "")
    .trim()
    // 先去掉尾部斜杠再去 .git：`repo.git/` 与 `repo/` 都要归一成同一个地址
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/** 地址属于哪个已知镜像（AtomGit / GitHub），未知返回 null。 */
export function mirrorOf(url: string | null | undefined): "atomgit" | "github" | null {
  const host = normalizeRepoUrl(url).replace(/^[a-z]+:\/\//, "").split("/")[0];
  if (!host) return null;
  if (host.includes("atomgit.com")) return "atomgit";
  if (host.includes("github.com")) return "github";
  return null;
}

export interface MirrorInput {
  /** 设置项 updateMirrorSource。 */
  source: UpdateMirror | string | null | undefined;
  /** 设置项 updateRepoUrl（用户自定义地址，可为空）。 */
  customRepoUrl?: string | null;
  /** 地域检测结果。 */
  region: Pick<RegionInfo, "isChina">;
  /** 本地仓库当前的 origin 地址（可选，用于 auto 时「本来就配好了就不动它」）。 */
  currentOrigin?: string | null;
}

/**
 * 决定这次更新/检查使用哪个远端。纯函数，便于单测。
 *
 * - custom：用用户填的 updateRepoUrl（非空时）；
 * - atomgit / github：用对应镜像的内置地址，用户填了地址时以用户地址优先；
 * - auto：国内 → AtomGit，境外 → GitHub；若本地 origin 已经是目标镜像则保持原地址。
 */
export function resolveUpdateMirror(input: MirrorInput): ResolvedMirror {
  const { region } = input;
  const source = (input.source || "auto") as UpdateMirror;
  const custom = (input.customRepoUrl ?? "").trim();
  const originMirror = mirrorOf(input.currentOrigin);

  const pick = (mirror: "atomgit" | "github", reason: string): ResolvedMirror => {
    const defaultUrl = DEFAULT_MIRRORS[mirror];
    // 用户填写的地址：只有当它属于同一个镜像（或 user 根本没填镜像地址）时才使用
    const userMirror = mirrorOf(custom);
    const url = custom && userMirror === mirror ? custom : defaultUrl;
    const isChina = mirror === "atomgit";
    return {
      url,
      mirror,
      reason:
        userMirror === mirror && custom
          ? `${reason}（使用设置中的仓库地址）`
          : originMirror === mirror && input.currentOrigin
            ? `${reason}（沿用本地 origin）`
            : reason,
      isChina,
    };
  };

  if (source === "custom" && custom) {
    const mirror = mirrorOf(custom);
    return {
      url: custom,
      mirror: mirror ?? "custom",
      reason: "使用设置中自定义的仓库地址",
      isChina: mirror === "atomgit",
    };
  }

  if (source === "atomgit") return pick("atomgit", "已强制使用国内镜像 AtomGit");
  if (source === "github") return pick("github", "已强制使用 GitHub");

  // auto
  if (region.isChina) return pick("atomgit", "部署在中国大陆，优先从国内 AtomGit 更新");
  return pick("github", "部署在境外，使用 GitHub 更新");
}
