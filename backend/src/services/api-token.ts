import crypto from "crypto";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/schema";

export interface ApiTokenRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  userId: string;
  lastUsedAt?: string | null;
  createdAt: string;
  expiresAt?: string | null;
}

export interface ApiUser {
  id: string;
  username: string;
  role: string;
}

/**
 * 创建新的 API 令牌
 * @param userId 用户 ID
 * @param name 令牌备注名称 (如 "Claude Desktop" / "Cursor")
 * @param expiresDays 有效天数 (可选，不传或 0 则永久有效)
 */
export function createApiToken(
  userId: string,
  name: string,
  expiresDays?: number
): { token: string; record: ApiTokenRecord } {
  const db = getDb();
  const id = uuid();

  // 生成高熵安全随机令牌: fh_live_ + 48位十六进制
  const secret = crypto.randomBytes(24).toString("hex");
  const token = `fh_live_${secret}`;

  // SHA256 哈希后入库保存
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const tokenPrefix = `${token.slice(0, 11)}...${token.slice(-4)}`;

  let expiresAt: string | null = null;
  if (expiresDays && expiresDays > 0) {
    const exp = new Date(Date.now() + expiresDays * 24 * 60 * 60 * 1000);
    expiresAt = exp.toISOString();
  }

  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO api_tokens (id, name, tokenHash, tokenPrefix, userId, createdAt, expiresAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, name.trim() || "未命名令牌", tokenHash, tokenPrefix, userId, now, expiresAt);

  const record: ApiTokenRecord = {
    id,
    name: name.trim() || "未命名令牌",
    tokenPrefix,
    userId,
    createdAt: now,
    expiresAt,
  };

  return { token, record };
}

/**
 * 校验 API Token 并返回对应的用户信息
 */
export function verifyApiToken(rawToken: string): ApiUser | null {
  if (!rawToken || !rawToken.startsWith("fh_")) {
    return null;
  }

  const db = getDb();
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

  const row = db.prepare(`
    SELECT t.id, t.userId, t.expiresAt, u.username, u.role
    FROM api_tokens t
    JOIN users u ON t.userId = u.id
    WHERE t.tokenHash = ?
  `).get(tokenHash) as { id: string; userId: string; expiresAt?: string | null; username: string; role?: string } | undefined;

  if (!row) {
    return null;
  }

  // 检查是否过期
  if (row.expiresAt) {
    const exp = new Date(row.expiresAt).getTime();
    if (Date.now() > exp) {
      return null;
    }
  }

  // 异步或同步更新最近使用时间
  try {
    const now = new Date().toISOString();
    db.prepare("UPDATE api_tokens SET lastUsedAt = ? WHERE id = ?").run(now, row.id);
  } catch {
    // 忽略更新错误
  }

  return {
    id: row.userId,
    username: row.username,
    role: row.role || "user",
  };
}

/**
 * 列出当前用户的令牌列表
 */
export function listApiTokens(userId: string, isAdmin = false): ApiTokenRecord[] {
  const db = getDb();
  let rows: ApiTokenRecord[];
  if (isAdmin) {
    rows = db.prepare(`
      SELECT id, name, tokenPrefix, userId, lastUsedAt, createdAt, expiresAt
      FROM api_tokens
      ORDER BY createdAt DESC
    `).all() as ApiTokenRecord[];
  } else {
    rows = db.prepare(`
      SELECT id, name, tokenPrefix, userId, lastUsedAt, createdAt, expiresAt
      FROM api_tokens
      WHERE userId = ?
      ORDER BY createdAt DESC
    `).all(userId) as ApiTokenRecord[];
  }

  return rows;
}

/**
 * 吊销/删除指定令牌
 */
export function revokeApiToken(tokenId: string, userId: string, isAdmin = false): boolean {
  const db = getDb();
  let info: { changes: number };
  if (isAdmin) {
    info = db.prepare("DELETE FROM api_tokens WHERE id = ?").run(tokenId);
  } else {
    info = db.prepare("DELETE FROM api_tokens WHERE id = ? AND userId = ?").run(tokenId, userId);
  }
  return info.changes > 0;
}

