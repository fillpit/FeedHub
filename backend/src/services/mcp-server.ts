import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as cheerio from "cheerio";
import { getDb } from "../db/schema";
import { ApiUser } from "./api-token";
import { fetchSiteMeta } from "./site-meta";
import { scrapeWebsite, fetchHtml, buildAuthHeaders, getAvailableFetchEngines, normalizeFetchEngine } from "./html-scraper";
import { getCacheService } from "./cache";
import { npmManager } from "./npm-manager";
import { nanoid } from "../utils/nanoid";
import { clearRouteCache, resolveRouteAuth, deserializeRoute } from "../routes/dynamic-routes";
import {
  listScriptFiles,
  readScriptFile,
  writeScriptFile,
  createScriptDirectory,
  deleteScriptDirectory,
} from "./script-file";
import { runScript } from "./script-runner";
import type {
  WebsiteRssConfig,
  WebsiteRssSelector,
  DynamicRoute,
  RouteParam,
  RouteScript,
} from "../types/feed";

/**
 * 为已认证的用户创建独立的 MCP Server 实例
 * @param user 经过 API Token 校验得到的用户上下文 (严格用于数据隔离)
 */
export function createFeedHubMcpServer(user: ApiUser): McpServer {
  const server = new McpServer({
    name: "FeedHub MCP Server",
    version: "1.0.0",
  });

  const isAdmin = user.role === "admin";

  const jsonTextResult = (payload: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  });

  const parseWebsiteSelector = (raw: unknown): WebsiteRssSelector => {
    const fallback: WebsiteRssSelector = {
      selectorType: "css",
      container: "",
      title: { selector: "", extractType: "text" },
      content: { selector: "", extractType: "text" },
    };
    try {
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!parsed || typeof parsed !== "object") return fallback;
      const obj = parsed as Partial<WebsiteRssSelector>;
      return {
        ...obj,
        selectorType: obj.selectorType === "xpath" ? "xpath" : "css",
        container: typeof obj.container === "string" ? obj.container : "",
        title: obj.title && typeof obj.title === "object" ? obj.title : fallback.title,
        content: obj.content && typeof obj.content === "object" ? obj.content : fallback.content,
      };
    } catch {
      return fallback;
    }
  };

  const parseWebsiteHeaders = (raw: unknown): Record<string, string> => {
    if (!raw) return {};
    try {
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (k && typeof v === "string") {
          result[k] = v;
        }
      }
      return result;
    } catch {
      return {};
    }
  };

  const resolveWebsiteAuthHeaders = (
    authCredentialId?: number | null,
    customHeaders?: Record<string, string>
  ): Record<string, string> => {
    let authHeaders: Record<string, string> = {};
    if (authCredentialId) {
      const db = getDb();
      const cred = db
        .prepare("SELECT authType, credential FROM auth_credentials WHERE id = ?")
        .get(authCredentialId) as { authType: string; credential: string } | undefined;
      if (cred) {
        try {
          const credential = (
            typeof cred.credential === "string" ? JSON.parse(cred.credential) : cred.credential
          ) as Record<string, string>;
          authHeaders = buildAuthHeaders(credential, cred.authType);
        } catch {
          authHeaders = {};
        }
      }
    }
    return { ...authHeaders, ...(customHeaders ?? {}) };
  };

  const hasWebsiteFeedAccess = (row: { userId?: string | null }): boolean =>
    isAdmin || !row.userId || row.userId === user.id;

  const fetchEngineSchema = z.enum(["impit", "auto", "kitesurf", "cloak", "lightpanda", "cdp", "browserless", "flaresolverr"]);

  // ─── 1. 列出已有订阅源 ───────────────────────────────────────────────────
  server.tool(
    "feedhub_list_feeds",
    "列出当前用户拥有的 RSS 订阅源列表。用于检查是否已存在类似订阅或查看已有订阅配置。",
    {
      keyword: z.string().optional().describe("按标题或 URL 搜索关键词"),
      limit: z.number().optional().describe("返回条数限制，默认 30"),
    },
    async ({ keyword, limit = 30 }) => {
      const db = getDb();
      let sql = "SELECT id, key, title, url, renderMode, fetchEngine, fallbackToDirect, fetchInterval, lastFetchStatus, lastFetchTime, createdAt, userId FROM website_rss_configs WHERE 1=1";
      const params: unknown[] = [];

      // 用户隔离：非管理员只能查属于自己的或公共订阅
      if (!isAdmin) {
        sql += " AND (userId = ? OR userId IS NULL)";
        params.push(user.id);
      }

      if (keyword && keyword.trim()) {
        sql += " AND (title LIKE ? OR url LIKE ?)";
        const pattern = `%${keyword.trim()}%`;
        params.push(pattern, pattern);
      }

      sql += " ORDER BY createdAt DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as Array<{
        id: number;
        key: string;
        title: string;
        url: string;
        renderMode: string;
        fetchEngine: string | null;
        fallbackToDirect: number | null;
        fetchInterval: number;
        lastFetchStatus: string | null;
        lastFetchTime: string | null;
        createdAt: string;
      }>;

      return jsonTextResult({
        currentUser: user.username,
        count: rows.length,
        feeds: rows.map((r) => ({
          ...r,
          fetchEngine: normalizeFetchEngine(r.fetchEngine, "auto"),
          fallbackToDirect: r.fallbackToDirect === null || r.fallbackToDirect === undefined ? true : Number(r.fallbackToDirect) !== 0,
          subUrl: `/api/website/sub/${r.key}`,
        })),
      });
    }
  );

  // ─── 2. 抓取网页元数据与 HTML 结构摘要 ───────────────────────────────────────
  server.tool(
    "feedhub_fetch_site_meta",
    "抓取目标网页的基础元数据（标题、图标、描述）以及页面的 HTML 结构与文本摘要，供推断 CSS 选择器。",
    {
      url: z.string().url().describe("目标网页的完整 URL 地址"),
      fetchEngine: fetchEngineSchema.optional().describe("指定抓取工具，不传则优先使用内置直连 impit，失败后回退自动调度"),
    },
    async ({ url, fetchEngine }) => {
      try {
        const meta = await fetchSiteMeta(url, fetchEngine);
        let htmlSnippet = "";
        try {
          let rawHtml = "";
          if (fetchEngine) {
            rawHtml = await fetchHtml(url, {}, undefined, { fetchEngine });
          } else {
            try {
              rawHtml = await fetchHtml(url, {}, undefined, { fetchEngine: "impit" });
            } catch {
              rawHtml = await fetchHtml(url, {}, undefined, { fetchEngine: "auto" });
            }
          }
          const $ = cheerio.load(rawHtml);
          $("script, style, svg, noscript, iframe").remove();

          // 优先寻找列表容器常见的语义标签或容器
          const candidates = $("article, ul, ol, main, .list, .posts, .news, .content, #content, #main");
          if (candidates.length > 0) {
            htmlSnippet = candidates.first().html()?.slice(0, 3500) || "";
          } else {
            htmlSnippet = $("body").html()?.slice(0, 3500) || "";
          }
        } catch {
          // 仅作为分析辅助，失败可忽略
        }

        return jsonTextResult({
          success: true,
          url,
          meta,
          htmlSnippetHint: htmlSnippet
            ? `以下为清洗后页面主体部分 HTML 片段（用于分析选择器）：\n${htmlSnippet}`
            : "未抓取到 HTML 片段，请尝试使用 preview_selector 直接调试。",
        });
      } catch (err) {
        return jsonTextResult({
          success: false,
          error: err instanceof Error ? err.message : "抓取网站信息失败",
        });
      }
    }
  );

  // ─── 3. 试跑/调试 CSS/XPath 选择器（闭环验证） ───────────────────────────────
  server.tool(
    "feedhub_preview_selector",
    "在服务端真实试跑 CSS 或 XPath 选择器，返回解析抓取出的条目结果、容器命中数及调试日志。请在创建或更新订阅前调用此工具验证选择器是否准确有效！",
    {
      url: z.string().url().describe("目标网页 URL"),
      selectorType: z.enum(["css", "xpath"]).optional().describe("选择器类型，默认 css"),
      container: z.string().describe("单条文章/新闻列表项容器选择器，如 article 或 div.post-item"),
      titleSelector: z.string().describe("标题选择器，如 h2 或 a.title"),
      linkSelector: z.string().optional().describe("链接选择器，如 a 或 h2 a（默认同 titleSelector）"),
      contentSelector: z.string().optional().describe("正文/描述选择器，如 p.summary 或 div.content"),
      dateSelector: z.string().optional().describe("发布时间选择器，如 time 或 span.date"),
      authorSelector: z.string().optional().describe("作者选择器，如 span.author"),
      authCredentialId: z.number().optional().describe("若目标网站需要登录 Cookie 或鉴权 Header，传入对应的凭据 ID"),
      fetchEngine: fetchEngineSchema.optional().describe("指定抓取工具，默认 auto"),
      fallbackToDirect: z.boolean().optional().describe("指定工具不可用时是否尝试内置直连 impit 兜底，默认 true"),
    },
    async ({
      url,
      selectorType,
      container,
      titleSelector,
      linkSelector,
      contentSelector,
      dateSelector,
      authorSelector,
      authCredentialId,
      fetchEngine,
      fallbackToDirect,
    }) => {
      try {
        const selector: WebsiteRssSelector = {
          selectorType: selectorType ?? "css",
          container,
          title: { selector: titleSelector, extractType: "text" },
          link: { selector: linkSelector || titleSelector, extractType: "attr", attrName: "href" },
          content: { selector: contentSelector || titleSelector, extractType: "text" },
          date: dateSelector ? { selector: dateSelector, extractType: "text" } : undefined,
          author: authorSelector ? { selector: authorSelector, extractType: "text" } : undefined,
        };

        const authHeaders = resolveWebsiteAuthHeaders(authCredentialId);
        const result = await scrapeWebsite({
          url,
          selector,
          authHeaders,
          debug: true,
          fetchEngine,
          fallbackToDirect,
        });

        return jsonTextResult({
          success: !result.error,
          error: result.error,
          executionTimeMs: result.executionTime,
          usedEngine: result.debug?.usedEngine,
          fallbackUsed: result.debug?.fallbackUsed ?? false,
          matchedContainerCount: result.debug?.containerCount ?? 0,
          matchedItemsCount: result.items.length,
          previewTopItems: result.items.slice(0, 5), // 展示前 5 条预览
          logs: (result.debug?.logs ?? []).slice(0, 30),
          ...(result.items.length === 0 ? { sampleItemDebug: result.debug?.items.slice(0, 3) ?? [] } : {}),
        });
      } catch (err) {
        return jsonTextResult({
          success: false,
          error: err instanceof Error ? err.message : "调试出错",
        });
      }
    }
  );

  // ─── 4. 创建新的选择器式 RSS 订阅源 ──────────────────────────────────────────
  server.tool(
    "feedhub_create_feed",
    "在 FeedHub 中创建新的网页监控 RSS 订阅源，自动关联当前用户权限。",
    {
      title: z.string().describe("订阅源名称，如 ' Hacker News 热帖 '"),
      url: z.string().url().describe("监控的目标网页 URL"),
      container: z.string().describe("列表项容器选择器，如 'article.item'"),
      titleSelector: z.string().describe("标题选择器，如 'h2.title'"),
      linkSelector: z.string().optional().describe("链接选择器，如 'h2.title a'"),
      contentSelector: z.string().optional().describe("摘要/正文选择器"),
      dateSelector: z.string().optional().describe("发布日期选择器"),
      authorSelector: z.string().optional().describe("作者选择器"),
      fetchInterval: z.number().optional().describe("刷新间隔时间（分钟），默认 60"),
      rssDescription: z.string().optional().describe("订阅源说明文字"),
      authCredentialId: z.number().optional().describe("授权凭据 ID"),
      fetchEngine: fetchEngineSchema.optional().describe("指定抓取工具，默认 impit（内置直连）"),
      fallbackToDirect: z.boolean().optional().describe("指定工具不可用时是否尝试内置直连 impit 兜底，默认 true"),
    },
    async ({
      title,
      url,
      container,
      titleSelector,
      linkSelector,
      contentSelector,
      dateSelector,
      authorSelector,
      fetchInterval = 60,
      rssDescription,
      authCredentialId,
      fetchEngine = "impit",
      fallbackToDirect = true,
    }) => {
      const db = getDb();
      const key = nanoid(8);
      const normalizedEngine = normalizeFetchEngine(fetchEngine, "impit");
      const renderMode = normalizedEngine === "impit" ? "static" : "rendered";

      const selector: WebsiteRssSelector = {
        selectorType: "css",
        container,
        title: { selector: titleSelector, extractType: "text" },
        link: { selector: linkSelector || titleSelector, extractType: "attr", attrName: "href" },
        content: { selector: contentSelector || titleSelector, extractType: "text" },
        date: dateSelector ? { selector: dateSelector, extractType: "text" } : undefined,
        author: authorSelector ? { selector: authorSelector, extractType: "text" } : undefined,
      };

      const stmt = db.prepare(`
        INSERT INTO website_rss_configs
          (key, title, url, selector, renderMode, fetchEngine, fallbackToDirect, authCredentialId, fetchInterval, rssDescription, userId)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const result = stmt.run(
        key,
        title.trim(),
        url.trim(),
        JSON.stringify(selector),
        renderMode,
        normalizedEngine,
        fallbackToDirect ? 1 : 0,
        authCredentialId ?? null,
        fetchInterval,
        rssDescription ?? null,
        user.id // 关联当前操作用户
      );

      const created = db
        .prepare("SELECT id, key, title, url, fetchEngine, fallbackToDirect, fetchInterval, createdAt FROM website_rss_configs WHERE id = ?")
        .get(result.lastInsertRowid) as WebsiteRssConfig;

      return jsonTextResult({
        success: true,
        message: "RSS 订阅源创建成功！",
        feed: {
          ...created,
          fallbackToDirect: Boolean(created.fallbackToDirect),
        },
        rssUrl: `/api/website/sub/${key}`,
        jsonFeedUrl: `/api/website/sub/${key}?type=json`,
      });
    }
  );

  // ─── 5. 更新已有订阅源 ───────────────────────────────────────────────────
  server.tool(
    "feedhub_update_feed",
    "更新已有订阅源的配置（例如网页改版时调整选择器、清除失效字段、修改抓取工具或凭据），更新后会自动清除该订阅源缓存，受用户权限保护。",
    {
      id: z.number().describe("订阅源 ID"),
      title: z.string().optional().describe("新的标题"),
      url: z.string().url().optional().describe("新的目标 URL"),
      selectorType: z.enum(["css", "xpath"]).optional().describe("选择器类型（css 或 xpath）"),
      container: z.string().optional().describe("新的列表项容器选择器"),
      titleSelector: z.string().optional().describe("新的标题选择器"),
      linkSelector: z.string().nullable().optional().describe("新的链接选择器，传 null 或空字符串表示清除"),
      contentSelector: z.string().optional().describe("新的正文选择器"),
      authorSelector: z.string().nullable().optional().describe("新的作者选择器，传 null 或空字符串表示清除"),
      dateSelector: z.string().nullable().optional().describe("新的发布时间选择器，传 null 或空字符串表示清除"),
      fetchInterval: z.number().optional().describe("新的抓取间隔分钟数"),
      authCredentialId: z.number().nullable().optional().describe("关联的授权凭据 ID，传 null 表示解除关联"),
      rssDescription: z.string().optional().describe("新的订阅源描述"),
      fetchEngine: fetchEngineSchema.optional().describe("新的抓取工具（impit/auto/kitesurf/cloak/lightpanda/cdp/browserless/flaresolverr）"),
      fallbackToDirect: z.boolean().optional().describe("指定工具不可用时是否尝试内置直连 impit 兜底"),
    },
    async ({
      id,
      title,
      url,
      selectorType,
      container,
      titleSelector,
      linkSelector,
      contentSelector,
      authorSelector,
      dateSelector,
      fetchInterval,
      authCredentialId,
      rssDescription,
      fetchEngine,
      fallbackToDirect,
    }) => {
      const db = getDb();
      const existing = db.prepare("SELECT * FROM website_rss_configs WHERE id = ?").get(id) as WebsiteRssConfig | undefined;
      if (!existing) {
        return jsonTextResult({ success: false, error: "订阅源不存在" });
      }

      // 权限检查：非管理员无法修改他人订阅
      if (!hasWebsiteFeedAccess(existing)) {
        return jsonTextResult({ success: false, error: "无权修改该订阅源（归属于其他用户）" });
      }

      const updates: string[] = [];
      const params: unknown[] = [];

      if (title !== undefined) { updates.push("title = ?"); params.push(title); }
      if (url !== undefined) { updates.push("url = ?"); params.push(url); }
      if (fetchInterval !== undefined) { updates.push("fetchInterval = ?"); params.push(fetchInterval); }
      if (authCredentialId !== undefined) { updates.push("authCredentialId = ?"); params.push(authCredentialId); }
      if (rssDescription !== undefined) { updates.push("rssDescription = ?"); params.push(rssDescription); }

      const nextFetchEngine = fetchEngine !== undefined ? normalizeFetchEngine(fetchEngine, "auto") : undefined;
      if (nextFetchEngine !== undefined) {
        updates.push("fetchEngine = ?");
        params.push(nextFetchEngine);
        updates.push("renderMode = ?");
        params.push(nextFetchEngine === "impit" ? "static" : "rendered");
      }
      if (fallbackToDirect !== undefined) {
        updates.push("fallbackToDirect = ?");
        params.push(fallbackToDirect ? 1 : 0);
      }

      const hasSelectorChange =
        selectorType !== undefined ||
        container !== undefined ||
        titleSelector !== undefined ||
        linkSelector !== undefined ||
        contentSelector !== undefined ||
        authorSelector !== undefined ||
        dateSelector !== undefined;

      let updatedSelector: WebsiteRssSelector | undefined;
      if (hasSelectorChange) {
        const curSelector = parseWebsiteSelector(existing.selector);
        if (selectorType !== undefined) curSelector.selectorType = selectorType;
        if (container !== undefined) curSelector.container = container;
        if (titleSelector !== undefined) curSelector.title = { selector: titleSelector, extractType: "text" };
        if (contentSelector !== undefined) curSelector.content = { selector: contentSelector, extractType: "text" };

        const applyOptionalField = (
          key: "link" | "author" | "date",
          val: string | null | undefined,
          fieldFactory: (sel: string) => WebsiteRssSelector["title"]
        ) => {
          if (val === undefined) return;
          const trimmed = val?.trim() ?? "";
          if (!trimmed) {
            delete curSelector[key];
          } else {
            curSelector[key] = fieldFactory(trimmed);
          }
        };

        applyOptionalField("link", linkSelector, (sel) => ({ selector: sel, extractType: "attr", attrName: "href" }));
        applyOptionalField("author", authorSelector, (sel) => ({ selector: sel, extractType: "text" }));
        applyOptionalField("date", dateSelector, (sel) => ({ selector: sel, extractType: "text" }));

        updatedSelector = curSelector;
        updates.push("selector = ?");
        params.push(JSON.stringify(curSelector));
      }

      if (updates.length === 0) {
        return jsonTextResult({ success: false, message: "未提供任何更新内容" });
      }

      updates.push("updatedAt = datetime('now')");
      params.push(id);

      db.prepare(`UPDATE website_rss_configs SET ${updates.join(", ")} WHERE id = ?`).run(...params);

      const cache = await getCacheService();
      await cache.deletePattern(`website:${existing.key}:*`);

      const currentFallback = fallbackToDirect !== undefined
        ? fallbackToDirect
        : (existing.fallbackToDirect === undefined || existing.fallbackToDirect === null ? true : Boolean(existing.fallbackToDirect));

      return jsonTextResult({
        success: true,
        message: "订阅源更新成功并已清除缓存",
        id,
        fetchEngine: nextFetchEngine ?? normalizeFetchEngine(existing.fetchEngine, "auto"),
        fallbackToDirect: currentFallback,
        selector: updatedSelector ?? parseWebsiteSelector(existing.selector),
        cacheCleared: true,
      });
    }
  );

  // ─── 6. 获取订阅源运行状态、当前选择器与最近抓取摘要 ──────────────────────────
  server.tool(
    "feedhub_get_feed_status",
    "查询某个订阅源的抓取状态、当前保存的抓取工具与选择器配置、系统可用抓取工具列表、上次抓到的条目数与错误详情。",
    {
      id: z.number().describe("订阅源 ID"),
    },
    async ({ id }) => {
      const db = getDb();
      const row = db.prepare(`
        SELECT id, key, title, url, selector, renderMode, fetchEngine, fallbackToDirect, authCredentialId, headers, lastContent,
               lastFetchStatus, lastFetchError, lastFetchTime, fetchInterval, rssDescription, userId, createdAt, updatedAt
        FROM website_rss_configs
        WHERE id = ?
      `).get(id) as (Omit<WebsiteRssConfig, "selector" | "headers" | "fallbackToDirect"> & {
        selector: string;
        headers: string | null;
        lastContent: string | null;
        fallbackToDirect: number | null;
      }) | undefined;

      if (!row) {
        return jsonTextResult({ success: false, error: "订阅源不存在" });
      }

      if (!hasWebsiteFeedAccess(row)) {
        return jsonTextResult({ success: false, error: "无权查看该订阅源（归属于其他用户）" });
      }

      let lastItemCount: number | null = null;
      let lastPreviewItems: Array<{ title?: string; link?: string; pubDate?: string }> = [];
      if (row.lastContent) {
        try {
          const parsed = JSON.parse(row.lastContent) as {
            items?: Array<{ title?: string; link?: string; pubDate?: string }>;
          };
          if (Array.isArray(parsed.items)) {
            lastItemCount = parsed.items.length;
            lastPreviewItems = parsed.items.slice(0, 3).map((item) => ({
              title: item.title,
              link: item.link,
              pubDate: item.pubDate,
            }));
          }
        } catch {
          // 忽略非 JSON 历史内容
        }
      }

      const customHeaderKeys = Object.keys(parseWebsiteHeaders(row.headers));

      return jsonTextResult({
        id: row.id,
        key: row.key,
        title: row.title,
        url: row.url,
        renderMode: row.renderMode,
        fetchEngine: normalizeFetchEngine(row.fetchEngine, "auto"),
        fallbackToDirect: row.fallbackToDirect === null || row.fallbackToDirect === undefined ? true : Number(row.fallbackToDirect) !== 0,
        availableFetchEngines: getAvailableFetchEngines(),
        authCredentialId: row.authCredentialId,
        customHeaderKeys,
        selector: parseWebsiteSelector(row.selector),
        rssDescription: row.rssDescription,
        lastFetchStatus: row.lastFetchStatus,
        lastFetchError: row.lastFetchError,
        lastFetchTime: row.lastFetchTime,
        lastItemCount,
        lastPreviewItems,
        fetchInterval: row.fetchInterval,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        subUrl: `/api/website/sub/${row.key}`,
        jsonFeedUrl: `/api/website/sub/${row.key}?type=json`,
      });
    }
  );

  // ─── 6.5 真实调试/刷新指定订阅源 ────────────────────────────────────────────
  server.tool(
    "feedhub_debug_feed",
    "使用订阅源当前保存的 URL、选择器、抓取工具、鉴权凭据和自定义 Header 在服务端真实抓取一次，返回容器命中数、实际使用引擎与字段级调试详情；可选临时指定抓取工具试跑或立即写回数据库并清除缓存。",
    {
      id: z.number().describe("订阅源 ID"),
      refresh: z.boolean().optional().describe("是否将本次抓取结果写回数据库并清除缓存（相当于手动刷新），默认 false"),
      fetchEngine: fetchEngineSchema.optional().describe("可选：临时覆盖本次调试使用的抓取工具（不会修改数据库配置）"),
      fallbackToDirect: z.boolean().optional().describe("可选：临时覆盖本次调试是否允许直连兜底"),
    },
    async ({ id, refresh = false, fetchEngine, fallbackToDirect }) => {
      const db = getDb();
      const row = db.prepare("SELECT * FROM website_rss_configs WHERE id = ?").get(id) as (Omit<WebsiteRssConfig, "selector" | "headers" | "fallbackToDirect"> & {
        selector: string;
        headers: string | null;
        fallbackToDirect: number | null;
      }) | undefined;

      if (!row) {
        return jsonTextResult({ success: false, error: "订阅源不存在" });
      }

      if (!hasWebsiteFeedAccess(row)) {
        return jsonTextResult({ success: false, error: "无权调试该订阅源（归属于其他用户）" });
      }

      const selector = parseWebsiteSelector(row.selector);
      const customHeaders = parseWebsiteHeaders(row.headers);
      const authHeaders = resolveWebsiteAuthHeaders(row.authCredentialId, customHeaders);
      const effectiveEngine = fetchEngine
        ? normalizeFetchEngine(fetchEngine, "auto")
        : normalizeFetchEngine(row.fetchEngine, "auto");
      const effectiveFallback = fallbackToDirect !== undefined
        ? fallbackToDirect
        : (row.fallbackToDirect === null || row.fallbackToDirect === undefined ? true : Number(row.fallbackToDirect) !== 0);

      const result = await scrapeWebsite({
        url: row.url,
        selector,
        authHeaders,
        debug: true,
        fetchEngine: effectiveEngine,
        fallbackToDirect: effectiveFallback,
      });

      if (refresh) {
        const now = new Date().toISOString();
        if (result.error) {
          db.prepare(
            "UPDATE website_rss_configs SET lastFetchStatus = ?, lastFetchError = ?, lastFetchTime = ?, updatedAt = ? WHERE id = ?"
          ).run("failure", result.error, now, now, id);
        } else {
          const feedData = {
            title: row.title,
            description: row.rssDescription ?? undefined,
            link: row.url,
            items: result.items,
          };
          db.prepare(
            "UPDATE website_rss_configs SET lastContent = ?, lastFetchStatus = ?, lastFetchError = NULL, lastFetchTime = ?, updatedAt = ? WHERE id = ?"
          ).run(JSON.stringify(feedData), "success", now, now, id);

          const cache = await getCacheService();
          await cache.deletePattern(`website:${row.key}:*`);
        }
      }

      return jsonTextResult({
        success: !result.error,
        id: row.id,
        key: row.key,
        title: row.title,
        url: row.url,
        fetchEngine: effectiveEngine,
        usedEngine: result.debug?.usedEngine,
        fallbackUsed: result.debug?.fallbackUsed ?? false,
        refreshed: Boolean(refresh),
        error: result.error,
        executionTimeMs: result.executionTime,
        selector,
        htmlLength: result.debug?.htmlLength ?? 0,
        matchedContainerCount: result.debug?.containerCount ?? 0,
        matchedItemsCount: result.items.length,
        previewTopItems: result.items.slice(0, 5),
        sampleItemDebug: result.debug?.items.slice(0, 3) ?? [],
        logs: (result.debug?.logs ?? []).slice(0, 30),
      });
    }
  );

  // ─── 7. 列出可用凭据 ─────────────────────────────────────────────────────
  server.tool(
    "feedhub_list_auth_credentials",
    "列出系统内已保存的鉴权凭据名称和类型（敏感凭证内容已自动脱敏脱密），可供需要 Cookie/Token 登录的站点使用。",
    {},
    async () => {
      const db = getDb();
      const rows = db.prepare("SELECT id, name, authType, createdAt FROM auth_credentials ORDER BY createdAt DESC").all();
      return {
        content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
      };
    }
  );

  // ─── 8. 搜索 NPM 注册表包 ────────────────────────────────────────────────
  server.tool(
    "feedhub_search_npm_package",
    "在 NPM 官方注册表搜索依赖包信息。",
    {
      query: z.string().describe("包搜索关键词，如 'dayjs' 或 'cheerio'"),
    },
    async ({ query }) => {
      try {
        const res = await fetch(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=5`);
        if (!res.ok) throw new Error("NPM 注册表查询失败");
        const data = (await res.json()) as { objects: Array<{ package: { name: string; version: string; description: string } }> };
        const results = data.objects.map((obj) => ({
          name: obj.package.name,
          version: obj.package.version,
          description: obj.package.description,
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : "搜索失败" }) }],
        };
      }
    }
  );

  // ─── 9. 列出已安装的 NPM 包 ───────────────────────────────────────────────
  server.tool(
    "feedhub_list_installed_npm_packages",
    "列出系统中已安装的所有 NPM 软件包及其状态。",
    {},
    async () => {
      const packages = await npmManager.getInstalledPackages();
      return {
        content: [{ type: "text", text: JSON.stringify(packages, null, 2) }],
      };
    }
  );

  // ─── 10. 安装 NPM 依赖包 (带安全开关控制) ───────────────────────────────────
  server.tool(
    "feedhub_install_npm_package",
    "为系统安装新的 NPM 软件包依赖。此功能受系统后台开关控制（默认关闭以确保安全）。",
    {
      name: z.string().describe("需要安装的 NPM 包名称，如 'lodash'"),
      version: z.string().optional().describe("指定版本号，默认为 'latest'"),
    },
    async ({ name, version }) => {
      const db = getDb();
      const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'mcp_enable_npm_install'").get() as { value: string } | undefined;
      const isEnabled = setting ? setting.value === "1" : false;

      if (!isEnabled) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: false,
                error: "【操作已拦截】系统当前未允许通过 MCP 自动安装 NPM 包。如需允许，请管理员在 FeedHub Web 控制台设置中开启「允许通过 MCP 安装 NPM 包」开关。",
              }),
            },
          ],
        };
      }

      try {
        await npmManager.addPackage(name, version || "latest");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `已提交安装任务: ${name}@${version || "latest"}，后台正在下载构建。`,
              }),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: false,
                error: err instanceof Error ? err.message : "安装失败",
              }),
            },
          ],
        };
      }
    }
  );

  // ─── 动态路由管控辅助函数与守卫 ───────────────────────────────────────────────
  const checkDynamicRouteMcpAccess = ():
    | { allowed: true }
    | { allowed: false; response: { content: Array<{ type: "text"; text: string }> } } => {
    if (!isAdmin) {
      return {
        allowed: false,
        response: jsonTextResult({
          success: false,
          error: "【权限不足】通过 MCP 管控动态路由仅限管理员账号使用。",
        }),
      };
    }

    const db = getDb();
    const setting = db
      .prepare("SELECT value FROM system_settings WHERE key = 'mcp_enable_dynamic_routes'")
      .get() as { value: string } | undefined;
    const isEnabled = setting ? setting.value === "1" : false;

    if (!isEnabled) {
      return {
        allowed: false,
        response: jsonTextResult({
          success: false,
          error:
            "【操作已拦截】系统当前未允许通过 MCP 管控动态路由。如需允许，请管理员在 FeedHub Web 控制台的 MCP 设置中开启「允许通过 MCP 管控动态路由」开关。",
        }),
      };
    }

    return { allowed: true };
  };

  const sanitizeRouteScript = (script: RouteScript): RouteScript => {
    if (!script.githubConfig?.token) return script;
    return {
      ...script,
      githubConfig: {
        ...script.githubConfig,
        token: "[REDACTED]",
      },
    };
  };

  const routeParamSchema = z.object({
    name: z.string().describe("参数名称"),
    type: z.enum(["string", "number", "boolean"]).default("string").describe("参数类型"),
    required: z.boolean().default(false).describe("是否必填"),
    defaultValue: z.string().optional().describe("默认值"),
    description: z.string().optional().describe("参数说明"),
  });

  // ─── 11. 列出动态路由 ───────────────────────────────────────────────────────
  server.tool(
    "feedhub_list_dynamic_routes",
    "列出当前系统中的动态路由配置列表（仅管理员可用，且受系统设置开关控制）。",
    {
      keyword: z.string().optional().describe("按名称、路径或描述搜索关键词"),
      limit: z.number().optional().describe("返回条数限制，默认 30"),
    },
    async ({ keyword, limit = 30 }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const db = getDb();
      let sql = "SELECT * FROM dynamic_routes WHERE 1=1";
      const params: unknown[] = [];

      if (keyword && keyword.trim()) {
        sql += " AND (name LIKE ? OR path LIKE ? OR description LIKE ?)";
        const pattern = `%${keyword.trim()}%`;
        params.push(pattern, pattern, pattern);
      }

      sql += " ORDER BY createdAt DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as DynamicRoute[];
      const routes = rows.map((row) => {
        const route = deserializeRoute(row);
        return {
          id: route.id,
          name: route.name,
          path: route.path,
          method: route.method,
          description: route.description,
          refreshInterval: route.refreshInterval,
          authCredentialId: route.authCredentialId,
          scriptFolder: route.script?.folder ?? "",
          lastRunAt: route.lastRunAt,
          lastRunStatus: route.lastRunStatus,
          lastRunError: route.lastRunError,
          createdAt: route.createdAt,
          updatedAt: route.updatedAt,
          subUrl: `/api/dynamic/sub${route.path}`,
          jsonFeedUrl: `/api/dynamic/sub${route.path}?type=json`,
        };
      });

      return jsonTextResult({
        success: true,
        count: routes.length,
        routes,
      });
    }
  );

  // ─── 12. 获取单个动态路由详情与文件清单 ───────────────────────────────────────
  server.tool(
    "feedhub_get_dynamic_route",
    "获取指定动态路由的完整配置、运行状态及脚本目录文件清单（敏感 Token 已脱敏）。",
    {
      id: z.number().describe("动态路由 ID"),
    },
    async ({ id }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const db = getDb();
      const row = db.prepare("SELECT * FROM dynamic_routes WHERE id = ?").get(id) as DynamicRoute | undefined;
      if (!row) {
        return jsonTextResult({ success: false, error: "动态路由不存在" });
      }

      const route = deserializeRoute(row);
      const files = route.script?.folder ? listScriptFiles(route.script.folder) : [];

      return jsonTextResult({
        success: true,
        route: {
          ...route,
          script: sanitizeRouteScript(route.script),
        },
        files,
        subUrl: `/api/dynamic/sub${route.path}`,
        jsonFeedUrl: `/api/dynamic/sub${route.path}?type=json`,
      });
    }
  );

  // ─── 13. 读取动态路由脚本文件内容 ─────────────────────────────────────────────
  server.tool(
    "feedhub_read_dynamic_route_file",
    "读取动态路由脚本目录下的指定文件内容，默认读取入口文件 main.js。",
    {
      id: z.number().describe("动态路由 ID"),
      filePath: z.string().optional().describe("相对于脚本目录的文件路径，默认为 main.js"),
    },
    async ({ id, filePath = "main.js" }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const db = getDb();
      const row = db.prepare("SELECT * FROM dynamic_routes WHERE id = ?").get(id) as DynamicRoute | undefined;
      if (!row) {
        return jsonTextResult({ success: false, error: "动态路由不存在" });
      }

      const route = deserializeRoute(row);
      if (!route.script?.folder) {
        return jsonTextResult({ success: false, error: "脚本目录尚未初始化" });
      }

      try {
        const content = readScriptFile(route.script.folder, filePath);
        return jsonTextResult({
          success: true,
          id,
          folder: route.script.folder,
          filePath,
          content,
        });
      } catch (err) {
        return jsonTextResult({
          success: false,
          error: err instanceof Error ? err.message : "读取脚本文件失败",
        });
      }
    }
  );

  // ─── 14. 创建动态路由（自动初始化脚本目录） ─────────────────────────────────────
  server.tool(
    "feedhub_create_dynamic_route",
    "在 FeedHub 中创建新的动态路由并自动初始化脚本目录，可选传入初始 main.js 代码。",
    {
      name: z.string().describe("路由名称，如 'GitHub Releases'"),
      path: z.string().describe("路由路径，必须以 / 开头，支持 :param 占位符，如 '/github/releases/:owner/:repo'"),
      method: z.enum(["GET", "POST"]).optional().describe("请求方法，默认 GET"),
      description: z.string().optional().describe("路由描述"),
      refreshInterval: z.number().optional().describe("缓存刷新间隔（分钟），默认 60"),
      timeout: z.number().optional().describe("脚本执行超时时间（毫秒），默认 30000"),
      authCredentialId: z.number().optional().describe("关联的授权凭据 ID"),
      params: z.array(routeParamSchema).optional().describe("查询参数声明列表"),
      code: z.string().optional().describe("可选的初始 main.js 脚本代码"),
    },
    async ({
      name,
      path: routePath,
      method = "GET",
      description,
      refreshInterval = 60,
      timeout = 30000,
      authCredentialId,
      params = [],
      code,
    }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const trimmedName = name.trim();
      const trimmedPath = routePath.trim();
      if (!trimmedName) {
        return jsonTextResult({ success: false, error: "路由名称不能为空" });
      }
      if (!trimmedPath || !trimmedPath.startsWith("/")) {
        return jsonTextResult({ success: false, error: "路由路径必须以 / 开头" });
      }

      const db = getDb();
      const existing = db.prepare("SELECT id FROM dynamic_routes WHERE path = ?").get(trimmedPath);
      if (existing) {
        return jsonTextResult({ success: false, error: "路由路径已存在" });
      }

      let folder = "";
      try {
        folder = createScriptDirectory(trimmedName);
        if (code !== undefined) {
          writeScriptFile(folder, "main.js", code);
        }

        const scriptConfig: RouteScript = {
          sourceType: "inline",
          source: "local",
          folder,
          timeout,
        };

        const result = db
          .prepare(`
            INSERT INTO dynamic_routes (name, path, method, params, script, description, refreshInterval, authCredentialId)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            trimmedName,
            trimmedPath,
            method,
            JSON.stringify(params as RouteParam[]),
            JSON.stringify(scriptConfig),
            description ?? null,
            refreshInterval,
            authCredentialId ?? null
          );

        const created = db
          .prepare("SELECT * FROM dynamic_routes WHERE id = ?")
          .get(result.lastInsertRowid) as DynamicRoute;
        const route = deserializeRoute(created);

        return jsonTextResult({
          success: true,
          message: "动态路由创建成功并已初始化脚本目录",
          route: {
            ...route,
            script: sanitizeRouteScript(route.script),
          },
          subUrl: `/api/dynamic/sub${route.path}`,
          jsonFeedUrl: `/api/dynamic/sub${route.path}?type=json`,
        });
      } catch (err) {
        if (folder) {
          deleteScriptDirectory(folder);
        }
        return jsonTextResult({
          success: false,
          error: err instanceof Error ? err.message : "创建动态路由失败",
        });
      }
    }
  );

  // ─── 15. 更新动态路由配置 ────────────────────────────────────────────────────
  server.tool(
    "feedhub_update_dynamic_route",
    "更新已有动态路由的基础配置与元信息（如名称、路径、缓存时间、超时、凭据或参数定义）。",
    {
      id: z.number().describe("动态路由 ID"),
      name: z.string().optional().describe("新的路由名称"),
      path: z.string().optional().describe("新的路由路径，必须以 / 开头"),
      method: z.enum(["GET", "POST"]).optional().describe("新的请求方法"),
      description: z.string().optional().describe("新的描述"),
      refreshInterval: z.number().optional().describe("新的缓存刷新间隔（分钟）"),
      timeout: z.number().optional().describe("新的脚本超时时间（毫秒）"),
      authCredentialId: z.number().nullable().optional().describe("关联凭据 ID，传 null 表示解除关联"),
      params: z.array(routeParamSchema).optional().describe("新的查询参数声明列表"),
    },
    async ({ id, name, path: routePath, method, description, refreshInterval, timeout, authCredentialId, params }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const db = getDb();
      const existingRow = db.prepare("SELECT * FROM dynamic_routes WHERE id = ?").get(id) as DynamicRoute | undefined;
      if (!existingRow) {
        return jsonTextResult({ success: false, error: "动态路由不存在" });
      }

      const existing = deserializeRoute(existingRow);

      let nextPath: string | undefined;
      if (routePath !== undefined) {
        nextPath = routePath.trim();
        if (!nextPath.startsWith("/")) {
          return jsonTextResult({ success: false, error: "路由路径必须以 / 开头" });
        }
        if (nextPath !== existing.path) {
          const conflict = db
            .prepare("SELECT id FROM dynamic_routes WHERE path = ? AND id != ?")
            .get(nextPath, id);
          if (conflict) {
            return jsonTextResult({ success: false, error: "路由路径已存在" });
          }
        }
      }

      const updates: string[] = [];
      const sqlParams: unknown[] = [];

      if (name !== undefined) {
        const trimmedName = name.trim();
        if (!trimmedName) {
          return jsonTextResult({ success: false, error: "路由名称不能为空" });
        }
        updates.push("name = ?");
        sqlParams.push(trimmedName);
      }
      if (nextPath !== undefined) {
        updates.push("path = ?");
        sqlParams.push(nextPath);
      }
      if (method !== undefined) {
        updates.push("method = ?");
        sqlParams.push(method);
      }
      if (description !== undefined) {
        updates.push("description = ?");
        sqlParams.push(description);
      }
      if (refreshInterval !== undefined) {
        updates.push("refreshInterval = ?");
        sqlParams.push(refreshInterval);
      }
      if (authCredentialId !== undefined) {
        updates.push("authCredentialId = ?");
        sqlParams.push(authCredentialId);
      }
      if (params !== undefined) {
        updates.push("params = ?");
        sqlParams.push(JSON.stringify(params as RouteParam[]));
      }
      if (timeout !== undefined) {
        const nextScript: RouteScript = {
          ...existing.script,
          timeout,
        };
        updates.push("script = ?");
        sqlParams.push(JSON.stringify(nextScript));
      }

      if (updates.length === 0) {
        return jsonTextResult({ success: false, message: "未提供任何更新内容" });
      }

      updates.push("updatedAt = datetime('now')");
      sqlParams.push(id);

      db.prepare(`UPDATE dynamic_routes SET ${updates.join(", ")} WHERE id = ?`).run(...sqlParams);
      await clearRouteCache(id);

      const updatedRow = db.prepare("SELECT * FROM dynamic_routes WHERE id = ?").get(id) as DynamicRoute;
      const updated = deserializeRoute(updatedRow);

      return jsonTextResult({
        success: true,
        message: "动态路由更新成功",
        route: {
          ...updated,
          script: sanitizeRouteScript(updated.script),
        },
      });
    }
  );

  // ─── 16. 写入或更新动态路由脚本文件 ───────────────────────────────────────────
  server.tool(
    "feedhub_write_dynamic_route_file",
    "写入或更新动态路由脚本目录中的文件（默认 main.js），写入后自动清除对应路由缓存。",
    {
      id: z.number().describe("动态路由 ID"),
      content: z.string().describe("要写入的完整文件内容"),
      filePath: z.string().optional().describe("相对于脚本目录的文件路径，默认为 main.js"),
    },
    async ({ id, content, filePath = "main.js" }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const db = getDb();
      const row = db.prepare("SELECT * FROM dynamic_routes WHERE id = ?").get(id) as DynamicRoute | undefined;
      if (!row) {
        return jsonTextResult({ success: false, error: "动态路由不存在" });
      }

      const route = deserializeRoute(row);
      let folder = route.script?.folder || "";
      if (!folder) {
        folder = createScriptDirectory(route.name);
        const nextScript: RouteScript = {
          ...(route.script || { sourceType: "inline", timeout: 30000 }),
          folder,
        };
        db.prepare("UPDATE dynamic_routes SET script = ?, updatedAt = datetime('now') WHERE id = ?")
          .run(JSON.stringify(nextScript), id);
      }

      try {
        writeScriptFile(folder, filePath, content);
        await clearRouteCache(id);
        return jsonTextResult({
          success: true,
          id,
          folder,
          filePath,
          message: `文件 ${filePath} 写入成功并已清除路由缓存`,
        });
      } catch (err) {
        return jsonTextResult({
          success: false,
          error: err instanceof Error ? err.message : "写入脚本文件失败",
        });
      }
    }
  );

  // ─── 17. 在服务端调试运行动态路由脚本 ─────────────────────────────────────────
  server.tool(
    "feedhub_debug_dynamic_route",
    "在服务端真实调试执行指定动态路由脚本，返回抓取条目预览、执行耗时与脱敏后的运行日志。",
    {
      id: z.number().describe("动态路由 ID"),
      params: z.record(z.string(), z.string()).optional().describe("传入脚本 params 的查询参数键值对"),
      routeParams: z.record(z.string(), z.string()).optional().describe("传入脚本 routeParams 的路径参数键值对"),
    },
    async ({ id, params, routeParams }) => {
      const access = checkDynamicRouteMcpAccess();
      if (!access.allowed) return access.response;

      const db = getDb();
      const row = db.prepare("SELECT * FROM dynamic_routes WHERE id = ?").get(id) as DynamicRoute | undefined;
      if (!row) {
        return jsonTextResult({ success: false, error: "动态路由不存在" });
      }

      const route = deserializeRoute(row);
      if (!route.script?.folder) {
        return jsonTextResult({ success: false, error: "脚本未初始化" });
      }

      try {
        const { authInfo, authHeaders } = await resolveRouteAuth(route.authCredentialId);
        if (!authInfo.token && process.env.GITHUB_TOKEN) {
          authInfo.token = process.env.GITHUB_TOKEN;
        }

        const result = await runScript({
          scriptFolder: route.script.folder,
          context: {
            params: params ?? {},
            routeParams: routeParams ?? {},
            authInfo,
            authHeaders,
          },
          timeoutMs: route.script.timeout ?? 30000,
        });

        return jsonTextResult({
          success: result.success,
          error: result.error,
          executionTimeMs: result.executionTime,
          feedMeta: result.data
            ? {
                title: result.data.title,
                description: result.data.description,
                link: result.data.link,
              }
            : undefined,
          itemsCount: result.data?.items.length ?? 0,
          previewTopItems: result.data?.items.slice(0, 5) ?? [],
          logs: (result.logs ?? []).slice(0, 50),
        });
      } catch (err) {
        return jsonTextResult({
          success: false,
          error: err instanceof Error ? err.message : "调试动态路由失败",
        });
      }
    }
  );

  return server;
}

