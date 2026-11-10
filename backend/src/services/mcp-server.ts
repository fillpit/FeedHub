import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as cheerio from "cheerio";
import { getDb } from "../db/schema";
import { ApiUser } from "./api-token";
import { fetchSiteMeta } from "./site-meta";
import { scrapeWebsite, fetchHtml, buildAuthHeaders } from "./html-scraper";
import { npmManager } from "./npm-manager";
import { nanoid } from "../utils/nanoid";
import type { WebsiteRssConfig, WebsiteRssSelector } from "../types/feed";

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
      let sql = "SELECT id, key, title, url, renderMode, fetchInterval, lastFetchStatus, lastFetchTime, createdAt, userId FROM website_rss_configs WHERE 1=1";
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
        fetchInterval: number;
        lastFetchStatus: string | null;
        lastFetchTime: string | null;
        createdAt: string;
      }>;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                currentUser: user.username,
                count: rows.length,
                feeds: rows.map((r) => ({
                  ...r,
                  subUrl: `/api/website/sub/${r.key}`,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ─── 2. 抓取网页元数据与 HTML 结构摘要 ───────────────────────────────────────
  server.tool(
    "feedhub_fetch_site_meta",
    "抓取目标网页的基础元数据（标题、图标、描述）以及页面的 HTML 结构与文本摘要，供推断 CSS 选择器。",
    {
      url: z.string().url().describe("目标网页的完整 URL 地址"),
    },
    async ({ url }) => {
      try {
        const meta = await fetchSiteMeta(url);
        let htmlSnippet = "";
        try {
          const rawHtml = await fetchHtml(url);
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

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: true,
                  url,
                  meta,
                  htmlSnippetHint: htmlSnippet
                    ? `以下为清洗后页面主体部分 HTML 片段（用于分析选择器）：\n${htmlSnippet}`
                    : "未抓取到 HTML 片段，请尝试使用 preview_selector 直接调试。",
                },
                null,
                2
              ),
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
                error: err instanceof Error ? err.message : "抓取网站信息失败",
              }),
            },
          ],
        };
      }
    }
  );

  // ─── 3. 试跑/调试 CSS 选择器（闭环验证） ───────────────────────────────────
  server.tool(
    "feedhub_preview_selector",
    "在服务端真实试跑 CSS 选择器，返回解析抓取出的条目结果及耗时。请在创建订阅前调用此工具验证选择器是否准确有效！",
    {
      url: z.string().url().describe("目标网页 URL"),
      container: z.string().describe("单条文章/新闻列表项容器选择器，如 article 或 div.post-item"),
      titleSelector: z.string().describe("标题选择器，如 h2 或 a.title"),
      linkSelector: z.string().optional().describe("链接选择器，如 a 或 h2 a（默认同 titleSelector）"),
      contentSelector: z.string().optional().describe("正文/描述选择器，如 p.summary 或 div.content"),
      dateSelector: z.string().optional().describe("发布时间选择器，如 time 或 span.date"),
      authorSelector: z.string().optional().describe("作者选择器，如 span.author"),
      authCredentialId: z.number().optional().describe("若目标网站需要登录 Cookie 或鉴权 Header，传入对应的凭据 ID"),
    },
    async ({
      url,
      container,
      titleSelector,
      linkSelector,
      contentSelector,
      dateSelector,
      authorSelector,
      authCredentialId,
    }) => {
      try {
        const selector: WebsiteRssSelector = {
          selectorType: "css",
          container,
          title: { selector: titleSelector, extractType: "text" },
          link: { selector: linkSelector || titleSelector, extractType: "attr", attrName: "href" },
          content: { selector: contentSelector || titleSelector, extractType: "text" },
          date: dateSelector ? { selector: dateSelector, extractType: "text" } : undefined,
          author: authorSelector ? { selector: authorSelector, extractType: "text" } : undefined,
        };

        let authHeaders: Record<string, string> = {};
        if (authCredentialId) {
          const db = getDb();
          const cred = db.prepare("SELECT authType, credential FROM auth_credentials WHERE id = ?").get(authCredentialId) as { authType: string; credential: string } | undefined;
          if (cred) {
            const credential = typeof cred.credential === "string" ? JSON.parse(cred.credential) : cred.credential;
            authHeaders = await buildAuthHeaders(credential, cred.authType);
          }
        }

        const result = await scrapeWebsite({ url, selector, authHeaders, debug: true });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: !result.error,
                  error: result.error,
                  executionTimeMs: result.executionTime,
                  matchedItemsCount: result.items.length,
                  previewTopItems: result.items.slice(0, 5), // 展示前 5 条预览
                },
                null,
                2
              ),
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
                error: err instanceof Error ? err.message : "调试出错",
              }),
            },
          ],
        };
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
    }) => {
      const db = getDb();
      const key = nanoid(8);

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
          (key, title, url, selector, renderMode, authCredentialId, fetchInterval, rssDescription, userId)
        VALUES (?, ?, ?, ?, 'static', ?, ?, ?, ?)
      `);

      const result = stmt.run(
        key,
        title.trim(),
        url.trim(),
        JSON.stringify(selector),
        authCredentialId ?? null,
        fetchInterval,
        rssDescription ?? null,
        user.id // 关联当前操作用户
      );

      const created = db.prepare("SELECT id, key, title, url, fetchInterval, createdAt FROM website_rss_configs WHERE id = ?").get(result.lastInsertRowid) as WebsiteRssConfig;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                success: true,
                message: "RSS 订阅源创建成功！",
                feed: created,
                rssUrl: `/api/website/sub/${key}`,
                jsonFeedUrl: `/api/website/sub/${key}?type=json`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ─── 5. 更新已有订阅源 ───────────────────────────────────────────────────
  server.tool(
    "feedhub_update_feed",
    "更新已有订阅源的配置（例如网页改版时调整选择器），受用户权限保护。",
    {
      id: z.number().describe("订阅源 ID"),
      title: z.string().optional().describe("新的标题"),
      url: z.string().url().optional().describe("新的目标 URL"),
      container: z.string().optional().describe("新的列表项容器选择器"),
      titleSelector: z.string().optional().describe("新的标题选择器"),
      linkSelector: z.string().optional().describe("新的链接选择器"),
      contentSelector: z.string().optional().describe("新的正文选择器"),
      fetchInterval: z.number().optional().describe("新的抓取间隔分钟数"),
    },
    async ({ id, title, url, container, titleSelector, linkSelector, contentSelector, fetchInterval }) => {
      const db = getDb();
      const existing = db.prepare("SELECT * FROM website_rss_configs WHERE id = ?").get(id) as WebsiteRssConfig | undefined;
      if (!existing) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "订阅源不存在" }) }] };
      }

      // 权限检查：非管理员无法修改他人订阅
      if (!isAdmin && existing.userId && existing.userId !== user.id) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "无权修改该订阅源（归属于其他用户）" }) }] };
      }

      const updates: string[] = [];
      const params: unknown[] = [];

      if (title !== undefined) { updates.push("title = ?"); params.push(title); }
      if (url !== undefined) { updates.push("url = ?"); params.push(url); }
      if (fetchInterval !== undefined) { updates.push("fetchInterval = ?"); params.push(fetchInterval); }

      // 如果有选择器修改
      if (container !== undefined || titleSelector !== undefined || linkSelector !== undefined || contentSelector !== undefined) {
        const curSelector: WebsiteRssSelector = typeof existing.selector === "string" ? JSON.parse(existing.selector) : existing.selector;
        if (container !== undefined) curSelector.container = container;
        if (titleSelector !== undefined) curSelector.title = { selector: titleSelector, extractType: "text" };
        if (linkSelector !== undefined) curSelector.link = { selector: linkSelector, extractType: "attr", attrName: "href" };
        if (contentSelector !== undefined) curSelector.content = { selector: contentSelector, extractType: "text" };

        updates.push("selector = ?");
        params.push(JSON.stringify(curSelector));
      }

      if (updates.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({ message: "未提供任何更新内容" }) }] };
      }

      updates.push("updatedAt = datetime('now')");
      params.push(id);

      db.prepare(`UPDATE website_rss_configs SET ${updates.join(", ")} WHERE id = ?`).run(...params);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ success: true, message: "订阅源更新成功", id }),
          },
        ],
      };
    }
  );

  // ─── 6. 获取订阅源运行状态与日志 ──────────────────────────────────────────
  server.tool(
    "feedhub_get_feed_status",
    "查询某个订阅源的抓取状态、最后执行时间与错误详情。",
    {
      id: z.number().describe("订阅源 ID"),
    },
    async ({ id }) => {
      const db = getDb();
      const row = db.prepare(`
        SELECT id, key, title, url, lastFetchStatus, lastFetchError, lastFetchTime, fetchInterval, updatedAt
        FROM website_rss_configs
        WHERE id = ?
      `).get(id) as Record<string, unknown> | undefined;

      if (!row) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "订阅源不存在" }) }] };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(row, null, 2) }],
      };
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

  return server;
}

