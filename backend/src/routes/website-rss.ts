import { Hono } from "hono";
import { getDb } from "../db/schema";
import { sendNotification } from "../services/notification";
import type { WebsiteRssConfig, WebsiteRssCreate, WebsiteRssUpdate, FetchEngine } from "../types/feed";
import { scrapeWebsite, buildAuthHeaders, getAvailableFetchEngines, normalizeFetchEngine } from "../services/html-scraper";
import { buildRssXml, buildJsonFeed } from "../services/rss-builder";
import { getCacheService, buildCacheKey } from "../services/cache";
import { nanoid } from "../utils/nanoid";
import { fetchSiteMeta } from "../services/site-meta";

const router = new Hono();

// 辅助函数：获取当前登录用户
function getCurrentUser(c: import("hono").Context) {
  const user = c.get("user") as { id: string; username: string; role: string } | undefined;
  if (user) return user;
  const userId = c.req.header("X-User-Id");
  const userRole = c.req.header("X-User-Role") || "user";
  if (userId) return { id: userId, username: "", role: userRole };
  return null;
}

// ─── CRUD ────────────────────────────────────────────────────────────────────

router.get("/fetch-engines", (c) => {
  return c.json(getAvailableFetchEngines());
});

router.get("/", (c) => {
  const db = getDb();
  const user = getCurrentUser(c);
  let rows: WebsiteRssConfig[];
  if (!user || user.role === "admin") {
    rows = db.prepare("SELECT * FROM website_rss_configs ORDER BY createdAt DESC").all() as WebsiteRssConfig[];
  } else {
    rows = db.prepare("SELECT * FROM website_rss_configs WHERE userId = ? OR userId IS NULL ORDER BY createdAt DESC").all(user.id) as WebsiteRssConfig[];
  }
  return c.json(rows.map(deserialize));
});

router.get("/:id", (c) => {
  const row = findOrNull(c.req.param("id"));
  if (!row) return c.json({ error: "配置不存在" }, 404);
  return c.json(row);
});

router.post("/", async (c) => {
  const user = getCurrentUser(c);
  const body = await c.req.json<WebsiteRssCreate>();
  if (!body.title) return c.json({ error: "网站名称不能为空" }, 400);
  if (!body.url) return c.json({ error: "网站 URL 不能为空" }, 400);

  const db = getDb();
  const key = body.key?.trim() || nanoid(8);
  const fetchEngine = normalizeFetchEngine(body.fetchEngine, "impit");
  const fallbackToDirect = body.fallbackToDirect !== false;
  const renderMode = body.renderMode ?? (fetchEngine === "impit" ? "static" : "rendered");

  const stmt = db.prepare(`
    INSERT INTO website_rss_configs
      (key, title, url, selector, renderMode, fetchEngine, fallbackToDirect, authCredentialId, headers, fetchInterval, rssDescription, favicon, userId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    key, body.title, body.url,
    JSON.stringify(body.selector ?? {}),
    renderMode,
    fetchEngine,
    fallbackToDirect ? 1 : 0,
    body.authCredentialId ?? null,
    body.headers ? JSON.stringify(body.headers) : null,
    body.fetchInterval ?? 60,
    body.rssDescription ?? null,
    body.favicon ?? null,
    user?.id ?? null,
  );

  const created = db.prepare("SELECT * FROM website_rss_configs WHERE id = ?").get(result.lastInsertRowid) as WebsiteRssConfig;
  return c.json(deserialize(created), 201);
});

router.put("/:id", async (c) => {
  const id = c.req.param("id");
  const existing = findOrNull(id);
  if (!existing) return c.json({ error: "配置不存在" }, 404);

  const user = getCurrentUser(c);
  if (user && user.role !== "admin" && existing.userId && existing.userId !== user.id) {
    return c.json({ error: "无权操作该配置（归属其他用户）" }, 403);
  }

  const body = await c.req.json<WebsiteRssUpdate>();
  const updates: string[] = [];
  const params: unknown[] = [];

  const nextFetchEngine = body.fetchEngine !== undefined ? normalizeFetchEngine(body.fetchEngine, "auto") : undefined;
  const nextRenderMode = body.renderMode !== undefined
    ? body.renderMode
    : nextFetchEngine !== undefined
      ? (nextFetchEngine === "impit" ? "static" : "rendered")
      : undefined;
  const nextFallbackToDirect = body.fallbackToDirect !== undefined ? (body.fallbackToDirect ? 1 : 0) : undefined;

  const fields = [
    ["title", body.title],
    ["url", body.url],
    ["selector", body.selector !== undefined ? JSON.stringify(body.selector) : undefined],
    ["renderMode", nextRenderMode],
    ["fetchEngine", nextFetchEngine],
    ["fallbackToDirect", nextFallbackToDirect],
    ["authCredentialId", body.authCredentialId],
    ["headers", body.headers !== undefined ? (body.headers ? JSON.stringify(body.headers) : null) : undefined],
    ["fetchInterval", body.fetchInterval],
    ["rssDescription", body.rssDescription],
    ["favicon", body.favicon],
  ] as const;

  for (const [col, val] of fields) {
    if (val !== undefined) { updates.push(`${col} = ?`); params.push(val); }
  }

  if (updates.length === 0) return c.json({ error: "没有要更新的内容" }, 400);
  updates.push("updatedAt = datetime('now')");
  params.push(id);

  getDb().prepare(`UPDATE website_rss_configs SET ${updates.join(", ")} WHERE id = ?`).run(...params);
  const cache = await getCacheService();
  await cache.deletePattern(`website:${existing.key}:*`);

  const updated = getDb().prepare("SELECT * FROM website_rss_configs WHERE id = ?").get(id) as WebsiteRssConfig;
  return c.json(deserialize(updated));
});

router.delete("/:id", (c) => {
  const id = c.req.param("id");
  const existing = findOrNull(id);
  if (!existing) return c.json({ error: "配置不存在" }, 404);

  const user = getCurrentUser(c);
  if (user && user.role !== "admin" && existing.userId && existing.userId !== user.id) {
    return c.json({ error: "无权操作该配置（归属其他用户）" }, 403);
  }

  getDb().prepare("DELETE FROM website_rss_configs WHERE id = ?").run(id);
  return c.json({ success: true });
});

// ─── 调试选择器 ─────────────────────────────────────────────────────────────

router.post("/fetch-meta", async (c) => {
  try {
    const { url, fetchEngine } = await c.req.json<{ url: string; fetchEngine?: FetchEngine }>();
    if (!url) {
      return c.json({ error: "URL 不能为空" }, 400);
    }
    const meta = await fetchSiteMeta(url, fetchEngine ? normalizeFetchEngine(fetchEngine, "impit") : undefined);
    return c.json({ success: true, data: meta });
  } catch (err) {
    const message = err instanceof Error ? err.message : "获取网站信息失败";
    return c.json({ error: message }, 500);
  }
});

router.post("/debug-ad-hoc", async (c) => {
  try {
    const body = await c.req.json<{
      url: string;
      selector: import("../types/feed").WebsiteRssSelector;
      authCredentialId?: number;
      headers?: Record<string, string>;
      fetchEngine?: FetchEngine;
      fallbackToDirect?: boolean;
    }>();
    if (!body.url) return c.json({ error: "网站 URL 不能为空" }, 400);
    if (!body.selector) return c.json({ error: "选择器配置不能为空" }, 400);

    let authHeaders: Record<string, string> = {};
    if (body.authCredentialId) {
      const db = getDb();
      const cred = db.prepare("SELECT authType, credential FROM auth_credentials WHERE id = ?").get(body.authCredentialId) as { authType: string; credential: string } | undefined;
      if (cred) {
        const credential = typeof cred.credential === "string" ? JSON.parse(cred.credential) : cred.credential;
        authHeaders = await buildAuthHeaders(credential, cred.authType);
      }
    }
    const finalHeaders = { ...authHeaders, ...(body.headers || {}) };

    const result = await scrapeWebsite({
      url: body.url,
      selector: body.selector,
      authHeaders: finalHeaders,
      debug: true,
      fetchEngine: body.fetchEngine ? normalizeFetchEngine(body.fetchEngine, "auto") : undefined,
      fallbackToDirect: body.fallbackToDirect,
    });
    return c.json({ ...result, success: !result.error, url: body.url, selectorType: body.selector.selectorType });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "调试出错" }, 500);
  }
});

router.post("/:id/debug", async (c) => {
  const row = findOrNull(c.req.param("id"));
  if (!row) return c.json({ error: "配置不存在" }, 404);

  const authHeaders = await resolveAuthHeaders(row);
  const result = await scrapeWebsite({
    url: row.url,
    selector: row.selector,
    authHeaders,
    debug: true,
    fetchEngine: row.fetchEngine,
    fallbackToDirect: row.fallbackToDirect,
  });
  return c.json({ ...result, success: !result.error, url: row.url, selectorType: row.selector.selectorType });
});

// ─── 手动刷新 ───────────────────────────────────────────────────────────────

router.post("/:id/refresh", async (c) => {
  const id = c.req.param("id");
  const row = findOrNull(id);
  if (!row) return c.json({ error: "配置不存在" }, 404);

  const authHeaders = await resolveAuthHeaders(row);
  const { items, error } = await scrapeWebsite({
    url: row.url,
    selector: row.selector,
    authHeaders,
    fetchEngine: row.fetchEngine,
    fallbackToDirect: row.fallbackToDirect,
  });

  const numId = Number(id);
  if (error) {
    updateFetchStatus({ id: numId, status: "failure", error });
    return c.json({ success: false, error }, 500);
  }

  const feedData = { title: row.title, description: row.rssDescription, link: row.url, items };
  const feedJson = JSON.stringify(feedData);
  updateFetchStatus({ id: numId, status: "success", content: feedJson });

  const cache = await getCacheService();
  await cache.deletePattern(`website:${row.key}:*`);

  return c.json({ success: true, itemCount: items.length });
});

// ─── 工具函数 ───────────────────────────────────────────────────────────────

function findOrNull(id: string): WebsiteRssConfig | null {
  const row = getDb().prepare("SELECT * FROM website_rss_configs WHERE id = ?").get(id) as WebsiteRssConfig | undefined;
  return row ? deserialize(row) : null;
}

function deserialize(row: WebsiteRssConfig): WebsiteRssConfig {
  let headers: Record<string, string> | undefined = undefined;
  if (row.headers) {
    try {
      headers = typeof row.headers === "string" ? JSON.parse(row.headers) : row.headers;
    } catch {}
  }
  const rawFallback = (row as unknown as { fallbackToDirect?: unknown }).fallbackToDirect;
  return {
    ...row,
    selector: typeof row.selector === "string" ? JSON.parse(row.selector) : row.selector,
    fetchEngine: normalizeFetchEngine(row.fetchEngine, "auto"),
    fallbackToDirect: rawFallback === undefined || rawFallback === null ? true : Number(rawFallback) !== 0,
    headers,
  };
}

async function resolveAuthHeaders(config: WebsiteRssConfig): Promise<Record<string, string>> {
  let authHeaders: Record<string, string> = {};
  if (config.authCredentialId) {
    const db = getDb();
    const cred = db.prepare("SELECT authType, credential FROM auth_credentials WHERE id = ?").get(config.authCredentialId) as { authType: string; credential: string } | undefined;
    if (cred) {
      const credential = typeof cred.credential === "string" ? JSON.parse(cred.credential) : cred.credential;
      authHeaders = buildAuthHeaders(credential, cred.authType);
    }
  }
  const customHeaders = config.headers || {};
  return { ...authHeaders, ...customHeaders };
}

interface FetchStatusUpdate {
  readonly id: number;
  readonly status: "success" | "failure";
  readonly error?: string;
  readonly content?: string;
}

async function handleWebsiteFailureNotification(id: number, error: string): Promise<void> {
  try {
    const db = getDb();
    const notifySetting = db.prepare("SELECT value FROM system_settings WHERE key = 'feed_notify_website_failure'").get() as { value: string } | undefined;
    if (notifySetting?.value !== "true") return;

    const config = db.prepare("SELECT title, url, lastFetchStatus FROM website_rss_configs WHERE id = ?").get(id) as { title: string; url: string; lastFetchStatus: string | null } | undefined;
    if (!config || config.lastFetchStatus === "failure") return;

    await sendNotification("网页监控抓取失败", `配置: ${config.title}\nURL: ${config.url}\n原因: ${error}`);
  } catch (err: unknown) {
    console.error("Failed to handle website failure notification:", err);
  }
}

function updateFetchStatus(params: FetchStatusUpdate): void {
  const db = getDb();
  const now = new Date().toISOString();
  if (params.status === "failure") {
    handleWebsiteFailureNotification(params.id, params.error ?? "未知错误");
    db.prepare("UPDATE website_rss_configs SET lastFetchStatus = ?, lastFetchError = ?, lastFetchTime = ?, updatedAt = ? WHERE id = ?")
      .run("failure", params.error ?? null, now, now, params.id);
  } else {
    db.prepare("UPDATE website_rss_configs SET lastContent = ?, lastFetchStatus = ?, lastFetchError = NULL, lastFetchTime = ?, updatedAt = ? WHERE id = ?")
      .run(params.content ?? null, "success", now, now, params.id);
  }
}

// ─── 公开 Feed 输出 ───────────────────────────────────────────────────────────

export async function handleWebsiteFeed(c: import("hono").Context): Promise<Response> {
  const key = c.req.param("key");
  const type = (c.req.query("type") ?? "rss") as "rss" | "json";
  const db = getDb();

  const row = db.prepare("SELECT * FROM website_rss_configs WHERE key = ?").get(key) as WebsiteRssConfig | undefined;
  if (!row) return c.json({ error: "配置不存在" }, 404);

  const config = deserialize(row);
  const cache = await getCacheService();
  const cacheKey = buildCacheKey(`website:${key}`, { type });
  const cached = await cache.get(cacheKey);
  if (cached) return new Response(cached, { headers: contentTypeHeader(type) });

  const authHeaders = await resolveAuthHeaders(config);
  const { items, error } = await scrapeWebsite({
    url: config.url,
    selector: config.selector,
    authHeaders,
    fetchEngine: config.fetchEngine,
    fallbackToDirect: config.fallbackToDirect,
  });

  if (error) {
    updateFetchStatus({ id: config.id, status: "failure", error });
    return c.json({ error }, 500);
  }

  const feedData = { title: config.title, description: config.rssDescription, link: config.url, items };
  const feedJson = JSON.stringify(feedData);
  updateFetchStatus({ id: config.id, status: "success", content: feedJson });

  const output = type === "json"
    ? JSON.stringify(buildJsonFeed(feedData, c.req.url))
    : buildRssXml(feedData, c.req.url);

  await cache.set(cacheKey, output, config.fetchInterval * 60);
  return new Response(output, { headers: contentTypeHeader(type) });
}

function contentTypeHeader(type: "rss" | "json"): Record<string, string> {
  return {
    "Content-Type": type === "json" ? "application/feed+json; charset=utf-8" : "application/rss+xml; charset=utf-8",
  };
}

export default router;
