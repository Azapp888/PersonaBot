import type Database from "better-sqlite3";
import { getDb } from "../index";
import type { ModelRecord, ModelProvider } from "../../types";
import { newId, now } from "../../utils/id";
import { encryptSecret, tryDecryptSecret } from "../../utils/crypto";
import { normalizeBase } from "../../llm/provider-classify";
import { parseHeaders, serializeHeaders, type HeaderMap } from "../../llm/headers";

/**
 * 取出地址的协议（http / https）。normalizeBase 会丢掉协议，
 * 而复用已保存密钥的场景必须把协议算进「同一地址」的判定里。
 */
function schemeOf(raw: string | null | undefined): string {
  const m = /^(https?):\/\//i.exec(String(raw ?? "").trim());
  return m ? m[1].toLowerCase() : "";
}

function map(row: any): ModelRecord {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    apiKey: row.api_key,
    apiBase: row.api_base,
    modelId: row.model_id,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    enabled: !!row.enabled,
    supportsVision: !!row.supports_vision,
    headers: parseHeaders(row.headers),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface ModelInput {
  name: string;
  provider: ModelProvider;
  apiKey?: string | null;
  apiBase?: string | null;
  modelId: string;
  temperature?: number;
  maxTokens?: number;
  enabled?: boolean;
  supportsVision?: boolean;
  /** 自定义请求头（JSON 落库；未配置为空对象）。 */
  headers?: HeaderMap;
}

export const modelRepo = {
  db(): Database.Database {
    return getDb();
  },
  list(): ModelRecord[] {
    return this.db().prepare(`SELECT * FROM models ORDER BY created_at DESC`).all().map(map);
  },
  listEnabled(): ModelRecord[] {
    return this.db().prepare(`SELECT * FROM models WHERE enabled = 1`).all().map(map);
  },
  find(id: string): ModelRecord | null {
    const row = this.db().prepare(`SELECT * FROM models WHERE id = ?`).get(id);
    return row ? map(row) : null;
  },
  create(input: ModelInput): ModelRecord {
    const id = newId("mdl_");
    const ts = now();
    this.db()
      .prepare(
        `INSERT INTO models (id, name, provider, api_key, api_base, model_id, temperature, max_tokens, enabled, supports_vision, headers, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.provider,
        input.apiKey ? encryptSecret(input.apiKey) : null,
        input.apiBase ?? null,
        input.modelId,
        input.temperature ?? 0.8,
        input.maxTokens ?? 2048,
        input.enabled === false ? 0 : 1,
        input.supportsVision ? 1 : 0,
        serializeHeaders(input.headers),
        ts,
        ts,
      );
    return this.find(id)!;
  },
  update(id: string, input: Partial<ModelInput>): ModelRecord | null {
    const current = this.find(id);
    if (!current) return null;
    // 空字符串表示显式清空密钥；undefined/null 表示不修改；其他值重新加密。
    const nextKey =
      input.apiKey === ""
        ? ""
        : input.apiKey !== undefined && input.apiKey !== null && input.apiKey !== current.apiKey
          ? encryptSecret(input.apiKey)
          : current.apiKey;
    this.db()
      .prepare(
        `UPDATE models SET name = ?, provider = ?, api_key = ?, api_base = ?, model_id = ?, temperature = ?, max_tokens = ?, enabled = ?, supports_vision = ?, headers = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        input.name ?? current.name,
        input.provider ?? current.provider,
        nextKey,
        input.apiBase !== undefined ? input.apiBase : current.apiBase,
        input.modelId ?? current.modelId,
        input.temperature ?? current.temperature,
        input.maxTokens ?? current.maxTokens,
        input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled ? 1 : 0,
        input.supportsVision !== undefined ? (input.supportsVision ? 1 : 0) : current.supportsVision ? 1 : 0,
        input.headers !== undefined ? serializeHeaders(input.headers) : serializeHeaders(current.headers),
        now(),
        id,
      );
    return this.find(id);
  },
  remove(id: string): void {
    this.db().prepare(`DELETE FROM models WHERE id = ?`).run(id);
  },
  decryptedKey(model: ModelRecord): string {
    return tryDecryptSecret(model.apiKey ?? "", { modelId: model.id });
  },
  /** 同一提供商下已存储的第一个可用密钥（明文），用于新模型复用。 */
  findProviderKey(provider: string): string | null {
    const rows = this.db()
      .prepare(`SELECT * FROM models WHERE provider = ? AND api_key IS NOT NULL AND api_key != '' ORDER BY created_at DESC`)
      .all(provider) as any[];
    for (const row of rows) {
      const key = tryDecryptSecret(row.api_key ?? "", { provider });
      if (key) return key;
    }
    return null;
  },
  /**
   * 同一「提供商地址」下已存储的第一个可用密钥（明文），用于新模型复用。
   * 以归一化 apiBase 为分组事实：地址相同即可复用密钥，与 provider 名无关。
   *
   * 但 normalizeBase 会丢掉协议，所以这里必须自己比一次 scheme：
   * 否则 https 下保存的 Key 会被 http 同主机地址复用（明文经明文通道外发）。
   */
  findKeyByBase(apiBase: string): string | null {
    const rows = this.db()
      .prepare(`SELECT * FROM models WHERE api_base IS NOT NULL AND api_base != '' ORDER BY created_at DESC`)
      .all() as any[];
    const normalized = normalizeBase(apiBase);
    if (!normalized) return null;
    const scheme = schemeOf(apiBase);
    for (const row of rows) {
      if (normalizeBase(row.api_base) !== normalized) continue;
      if (schemeOf(row.api_base) !== scheme) continue;
      const key = tryDecryptSecret(row.api_key ?? "", { apiBase: row.api_base });
      if (key) return key;
    }
    return null;
  },
  /** 同一提供商下已存储的 API Base，用于新模型复用。 */
  findProviderApiBase(provider: string): string | null {
    const row = this.db()
      .prepare(`SELECT api_base FROM models WHERE provider = ? AND api_base IS NOT NULL AND api_base != '' ORDER BY created_at DESC`)
      .get(provider) as any;
    return row ? (row.api_base as string) : null;
  },
};
