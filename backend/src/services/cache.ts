import { getDb } from "../db/schema";
import Redis from "ioredis";

/**
 * 缓存服务：优先 Redis，无 Redis 配置则降级为内存 Map
 */

interface CacheEntry {
  value: string;
  expiresAt: number;
}

const memoryStore = new Map<string, CacheEntry>();

function pruneExpired() {
  const now = Date.now();
  for (const [key, entry] of memoryStore) {
    if (entry.expiresAt < now) memoryStore.delete(key);
  }
}

export interface CacheService {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  deletePattern(pattern: string): Promise<void>;
}

const memoryCacheService: CacheService = {
  async get(key) {
    pruneExpired();
    const entry = memoryStore.get(key);
    if (!entry || entry.expiresAt < Date.now()) return null;
    return entry.value;
  },
  async set(key, value, ttlSeconds) {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
    memoryStore.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  },
  async deletePattern(pattern) {
    const prefix = pattern.replace(/\*$/, "");
    for (const key of memoryStore.keys()) {
      if (key.startsWith(prefix)) memoryStore.delete(key);
    }
  },
};

let resolvedService: CacheService | null = null;
let redisClient: Redis | null = null;

function waitForInitialConnection(client: Redis, timeoutMs = 500): Promise<void> {
  if (client.status === "ready") return Promise.resolve();
  return new Promise((resolve) => {
    const cleanup = () => {
      clearTimeout(timer);
      client.off("ready", onDone);
      client.off("error", onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(onDone, timeoutMs);
    client.once("ready", onDone);
    client.once("error", onDone);
  });
}

function createRedisCacheService(client: Redis): CacheService {
  return {
    async get(key) {
      if (client.status !== "ready") {
        return memoryCacheService.get(key);
      }
      try {
        return await client.get(key);
      } catch (err) {
        console.warn("[Cache] Redis get 失败，降级内存缓存:", err instanceof Error ? err.message : err);
        return memoryCacheService.get(key);
      }
    },
    async set(key, value, ttlSeconds) {
      const safeTtl = Math.floor(ttlSeconds);
      if (!Number.isFinite(safeTtl) || safeTtl <= 0) return;
      if (client.status !== "ready") {
        await memoryCacheService.set(key, value, safeTtl);
        return;
      }
      try {
        await client.set(key, value, "EX", safeTtl);
      } catch (err) {
        console.warn("[Cache] Redis set 失败，降级内存缓存:", err instanceof Error ? err.message : err);
        await memoryCacheService.set(key, value, safeTtl);
      }
    },
    async deletePattern(pattern) {
      await memoryCacheService.deletePattern(pattern);
      if (client.status !== "ready") return;
      try {
        const keys = await client.keys(pattern);
        if (keys.length > 0) await client.del(keys);
      } catch (err) {
        console.warn("[Cache] Redis deletePattern 失败:", err instanceof Error ? err.message : err);
      }
    },
  };
}

export async function getCacheService(): Promise<CacheService> {
  if (resolvedService) return resolvedService;

  const db = getDb();
  
  // 从数据库读取配置
  const enabledSetting = db.prepare("SELECT value FROM system_settings WHERE key = 'redis_enabled'").get() as { value: string } | undefined;
  const isEnabled = enabledSetting?.value === "1";

  if (!isEnabled) {
    resolvedService = memoryCacheService;
    console.log("[Cache] 使用内存缓存 (Redis 未启用)");
    return resolvedService;
  }

  const urlSetting = db.prepare("SELECT value FROM system_settings WHERE key = 'redis_url'").get() as { value: string } | undefined;
  const redisUrl = urlSetting?.value || process.env.REDIS_URL || "redis://localhost:6379";

  try {
    const client = new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 5000,
      retryStrategy: (times) => Math.min(times * 500, 30000),
    });

    client.on("ready", () => {
      console.log(`[Cache] Redis 已就绪 (${redisUrl})`);
    });

    client.on("error", (err) => {
      console.error("[Cache] Redis Error:", err.message);
    });

    redisClient = client;
    await waitForInitialConnection(client, 500);
    resolvedService = createRedisCacheService(client);

    console.log(`[Cache] 使用 Redis 缓存 (${redisUrl})`);
    return resolvedService;
  } catch (err) {
    console.warn("[Cache] Redis 初始化失败，降级为内存缓存", err);
    resolvedService = memoryCacheService;
    return resolvedService;
  }
}

export function buildCacheKey(prefix: string, parts: Record<string, unknown>): string {
  const sorted = JSON.stringify(parts, Object.keys(parts).sort());
  return `${prefix}:${Buffer.from(sorted).toString("base64")}`;
}

export async function testRedisConnection(url: string): Promise<{ success: boolean; message: string }> {
  const client = new Redis(url, {
    maxRetriesPerRequest: 0, // don't retry for testing
    connectTimeout: 5000,
    retryStrategy: () => null,
  });
  client.on("error", () => undefined);
  
  try {
    await client.ping();
    await client.quit();
    return { success: true, message: "Redis 连接成功！" };
  } catch (err: unknown) {
    try { client.disconnect(); } catch {}
    return { success: false, message: `Redis 连接失败: ${err instanceof Error ? err.message : "连接失败"}` };
  }
}

export function clearCacheServiceInstance() {
  if (redisClient) {
    try {
      redisClient.disconnect();
    } catch {}
    redisClient = null;
  }
  resolvedService = null;
}
