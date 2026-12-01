import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { FeedItem, WebsiteRssSelector, SelectorField, ScrapeResult, ScrapeDebugInfo, ScrapeItemDebug, ScrapeFieldDebug, FetchEngine, FetchEngineInfo } from "../types/feed";
import { getDb } from "../db/schema";
import { ChromeFetcher } from "./chrome-fetcher";
import { BrowserlessFetcher } from "./browserless-fetcher";
import { KitesurfFetcher } from "./kitesurf-fetcher";
import { FlareSolverrFetcher } from "./flaresolverr-fetcher";
import { resolveRelativeUrl } from "../utils/url";

/**
 * 网页抓取服务 - 支持按监控源指定抓取工具、状态/拦截页检测与防空覆盖兜底
 */

export const VALID_FETCH_ENGINES: readonly FetchEngine[] = [
  "impit",
  "auto",
  "kitesurf",
  "cloak",
  "lightpanda",
  "cdp",
  "browserless",
  "flaresolverr",
];

export function normalizeFetchEngine(value: unknown, fallback: FetchEngine = "auto"): FetchEngine {
  if (typeof value === "string" && (VALID_FETCH_ENGINES as readonly string[]).includes(value)) {
    return value as FetchEngine;
  }
  return fallback;
}

interface ScrapeOptions {
  url: string;
  selector: WebsiteRssSelector;
  authHeaders?: Record<string, string>;
  debug?: boolean;
  fetchEngine?: FetchEngine;
  fallbackToDirect?: boolean;
}

interface ExtractFieldResult {
  value: string;
  debug: ScrapeFieldDebug;
}

interface XPathModule {
  select: (selector: string, doc: unknown) => unknown[];
}

interface XmlDomModule {
  DOMParser: new () => {
    parseFromString: (xml: string, mimeType: string) => unknown;
  };
}

const addLog = (logs: string[], msg: string) => {
  logs.push(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
};

function loadFetcherSettings(): Record<string, string> {
  const db = getDb();
  const rows = db.prepare(
    "SELECT key, value FROM system_settings WHERE key IN ('cloak_enabled', 'cloak_url', 'kitesurf_enabled', 'kitesurf_url', 'kitesurf_token', 'cdp_enabled', 'cdp_url', 'browserless_enabled', 'browserless_url', 'browserless_token', 'lightpanda_enabled', 'lightpanda_url', 'flaresolverr_enabled', 'flaresolverr_url', 'flaresolverr_timeout_ms')"
  ).all() as { key: string; value: string }[];

  const settings: Record<string, string> = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  return settings;
}

function parsePositiveInt(raw: string | undefined): number | null {
  const parsed = parseInt(raw || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function resolveFlareSolverrSettings(settings: Record<string, string>): {
  enabled: boolean;
  url: string;
  timeoutMs: number;
} {
  const envUrl = process.env.FLARESOLVERR_URL?.trim() || "";
  const enabled =
    settings.flaresolverr_enabled !== undefined
      ? settings.flaresolverr_enabled === "1"
      : Boolean(envUrl);
  const url = settings.flaresolverr_url?.trim() || envUrl || "http://127.0.0.1:8191";
  const timeoutMs =
    parsePositiveInt(settings.flaresolverr_timeout_ms) ??
    parsePositiveInt(process.env.FLARESOLVERR_TIMEOUT_MS) ??
    60000;
  return { enabled, url, timeoutMs };
}

export function getAvailableFetchEngines(): FetchEngineInfo[] {
  const settings = loadFetcherSettings();
  const flare = resolveFlareSolverrSettings(settings);
  return [
    {
      id: "impit",
      name: "内置直连 (impit)",
      description: "Chrome 指纹伪装 HTTP 直连，速度快，适合静态网页与接口站",
      enabled: true,
      builtin: true,
    },
    {
      id: "auto",
      name: "自动调度 (按集成服务优先级)",
      description: "按全局集成优先级依次尝试已启用的浏览器，最后由内置直连兜底",
      enabled: true,
      builtin: true,
    },
    {
      id: "kitesurf",
      name: "Cloudflare Kitesurf",
      description: "Cloudflare Browser Rendering 云端无头浏览器",
      enabled: settings.kitesurf_enabled === "1" && Boolean(settings.kitesurf_url?.trim()) && Boolean(settings.kitesurf_token?.trim()),
    },
    {
      id: "cloak",
      name: "CloakBrowser",
      description: "防关联指纹浏览器 (Stealth CDP)",
      enabled: settings.cloak_enabled === "1" && Boolean(settings.cloak_url?.trim()),
    },
    {
      id: "lightpanda",
      name: "Lightpanda",
      description: "极速轻量级无头浏览器",
      enabled: settings.lightpanda_enabled === "1" && Boolean(settings.lightpanda_url?.trim()),
    },
    {
      id: "cdp",
      name: "Chrome 远程调试 (CDP)",
      description: "连接本地或远程 Chrome 实例，可复用已登录会话",
      enabled: settings.cdp_enabled === "1" && Boolean(settings.cdp_url?.trim()),
    },
    {
      id: "browserless",
      name: "Browserless",
      description: "私有化或云端 Browserless Chrome 服务",
      enabled: settings.browserless_enabled === "1" && Boolean(settings.browserless_url?.trim()),
    },
    {
      id: "flaresolverr",
      name: "FlareSolverr",
      description: "人机验证求解网关，专治 Cloudflare 5 秒盾 / Turnstile、DDoS-GUARD 等拦截（仅在单独指定时生效，不参与自动调度）",
      enabled: flare.enabled && Boolean(flare.url),
    },
  ];
}

export function detectBlockedHtmlError(html: string): string | null {
  if (!html) return null;

  const isCloudflareErrorPage =
    (html.includes('id="cf-wrapper"') || html.includes('id="cf-error-details"')) &&
    (html.includes("Access denied") ||
      html.includes("banned your IP") ||
      /data-translate="error"/i.test(html) ||
      html.includes("Attention Required"));

  if (isCloudflareErrorPage) {
    const code =
      html.match(/data-translate="error"[^>]*>[^<]*<\/span>\s*<span[^>]*>(\d+)<\/span>/i)?.[1] ??
      html.match(/Error\s+(\d{3,4})/i)?.[1];
    const reason = html.match(/<h2[^>]*>([^<]+)<\/h2>/i)?.[1]?.trim();
    const detail = [code ? `Error ${code}` : "", reason || ""].filter(Boolean).join(": ");
    return detail ? `目标站点拒绝访问 (Cloudflare ${detail})` : "目标站点拒绝访问 (Cloudflare 拦截)";
  }

  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || "";
  const isChallengePage =
    html.length < 30000 &&
    (/just a moment/i.test(titleMatch) || /attention required.*cloudflare/i.test(titleMatch)) &&
    (html.includes("challenge-platform") ||
      html.includes("cf-browser-verification") ||
      html.includes("turnstile") ||
      html.includes("cf_chl_"));

  if (isChallengePage) {
    return "目标站点触发了 Cloudflare 安全验证拦截页";
  }

  return null;
}

async function fetchWithSingleEngine(
  engine: Exclude<FetchEngine, "auto">,
  url: string,
  headers: Record<string, string>,
  settings: Record<string, string>,
  logs?: string[]
): Promise<string> {
  const log = (msg: string) => {
    console.log(`[html-scraper] ${msg}`);
    if (logs) addLog(logs, msg);
  };
  const logError = (msg: string) => {
    console.error(`[html-scraper] ${msg}`);
    if (logs) addLog(logs, `错误: ${msg}`);
  };

  const assertNotBlocked = (html: string, engineLabel: string): string => {
    const blockedReason = detectBlockedHtmlError(html);
    if (blockedReason) {
      throw new Error(`${engineLabel} 返回拦截页: ${blockedReason}`);
    }
    return html;
  };

  switch (engine) {
    case "kitesurf": {
      if (settings.kitesurf_enabled !== "1" || !settings.kitesurf_url || !settings.kitesurf_token) {
        throw new Error("指定的抓取工具 (Cloudflare Kitesurf) 当前未启用或配置不完整");
      }
      try {
        log(`尝试使用 Cloudflare Kitesurf 抓取: ${url}`);
        const fetcher = new KitesurfFetcher(settings.kitesurf_url, settings.kitesurf_token);
        const res = assertNotBlocked(await fetcher.fetch(url, 30000, headers), "Cloudflare Kitesurf");
        log("Cloudflare Kitesurf 抓取成功");
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`Cloudflare Kitesurf 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
    case "cloak": {
      const cloakUrl = settings.cloak_url || "http://localhost:9122";
      if (settings.cloak_enabled !== "1" || !cloakUrl) {
        throw new Error("指定的抓取工具 (CloakBrowser) 当前未启用或配置不完整");
      }
      try {
        log(`尝试使用 CloakBrowser 抓取: ${url}`);
        const fetcher = new ChromeFetcher(cloakUrl);
        const res = assertNotBlocked(await fetcher.fetch(url, headers), "CloakBrowser");
        log("CloakBrowser 抓取成功");
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`CloakBrowser 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
    case "lightpanda": {
      const lightpandaUrl = settings.lightpanda_url || "http://localhost:9222";
      if (settings.lightpanda_enabled !== "1" || !lightpandaUrl) {
        throw new Error("指定的抓取工具 (Lightpanda) 当前未启用或配置不完整");
      }
      try {
        log(`尝试使用 Lightpanda 抓取: ${url}`);
        const fetcher = new ChromeFetcher(lightpandaUrl);
        const res = assertNotBlocked(await fetcher.fetch(url, headers), "Lightpanda");
        log("Lightpanda 抓取成功");
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`Lightpanda 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
    case "cdp": {
      const cdpUrl = settings.cdp_url || "http://localhost:9222";
      if (settings.cdp_enabled !== "1" || !cdpUrl) {
        throw new Error("指定的抓取工具 (Chrome CDP) 当前未启用或配置不完整");
      }
      try {
        log(`尝试使用 Chrome CDP 抓取: ${url}`);
        const fetcher = new ChromeFetcher(cdpUrl);
        const res = assertNotBlocked(await fetcher.fetch(url, headers), "Chrome CDP");
        log("Chrome CDP 抓取成功");
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`Chrome CDP 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
    case "browserless": {
      const browserlessUrl = settings.browserless_url || "http://localhost:3000";
      const browserlessToken = settings.browserless_token || "";
      if (settings.browserless_enabled !== "1" || !browserlessUrl) {
        throw new Error("指定的抓取工具 (Browserless) 当前未启用或配置不完整");
      }
      try {
        log(`尝试使用 Browserless 抓取: ${url}`);
        const fetcher = new BrowserlessFetcher(browserlessUrl, browserlessToken);
        const res = assertNotBlocked(await fetcher.fetch(url, headers), "Browserless");
        log("Browserless 抓取成功");
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`Browserless 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
    case "flaresolverr": {
      const flare = resolveFlareSolverrSettings(settings);
      if (!flare.enabled || !flare.url) {
        throw new Error("指定的抓取工具 (FlareSolverr) 当前未启用或配置不完整");
      }
      try {
        log(`尝试使用 FlareSolverr 求解抓取: ${url}`);
        const fetcher = new FlareSolverrFetcher(flare.url, flare.timeoutMs);
        const res = assertNotBlocked(
          await fetcher.fetch(url, headers, (warn) => log(warn)),
          "FlareSolverr"
        );
        log("FlareSolverr 抓取成功");
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`FlareSolverr 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
    case "impit": {
      try {
        log(`使用 impit (Chrome 指纹模拟) 抓取: ${url}`);
        const { Impit } = require("impit");
        const client = new Impit({ browser: "chrome", timeout: 30000 });
        const response = await client.fetch(url, { headers });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        const text = assertNotBlocked(await response.text(), "impit");
        log("impit 抓取成功");
        return text;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "未知错误";
        logError(`impit 抓取失败: ${message}`);
        throw new Error(message);
      }
    }
  }
}

async function parseFetchedHtml(
  html: string,
  selector: WebsiteRssSelector,
  url: string,
  startTime: number,
  debug: boolean,
  logs: string[],
  usedEngine?: FetchEngine,
  fallbackUsed?: boolean
): Promise<ScrapeResult> {
  const result = selector.selectorType === "xpath"
    ? await runXPathScraping(html, selector, url, startTime, debug, logs, usedEngine, fallbackUsed)
    : await runCheerioScraping(html, selector, url, startTime, debug, logs, usedEngine, fallbackUsed);
  return result;
}

export async function scrapeWebsite({
  url,
  selector,
  authHeaders = {},
  debug = false,
  fetchEngine = "auto",
  fallbackToDirect = true,
}: ScrapeOptions): Promise<ScrapeResult> {
  const startTime = Date.now();
  const logs: string[] = [];
  const engine = normalizeFetchEngine(fetchEngine, "auto");

  addLog(logs, `开始抓取网站: ${url}`);
  addLog(logs, `解析模式: ${selector.selectorType}`);
  addLog(
    logs,
    `抓取引擎: ${engine}${engine !== "auto" && engine !== "impit" ? ` (直连兜底: ${fallbackToDirect ? "开启" : "关闭"})` : ""}`
  );

  const createEmptyDebug = (usedEngine?: FetchEngine, fallbackUsed?: boolean): ScrapeDebugInfo => ({
    htmlLength: 0,
    containerCount: 0,
    selectorType: selector.selectorType === "xpath" ? "xpath" : "css",
    usedEngine,
    fallbackUsed,
    items: [],
    logs,
  });

  if (engine === "auto" || engine === "impit") {
    try {
      const html = await fetchHtml(url, authHeaders, logs, { fetchEngine: engine });
      addLog(logs, `获取 HTML 成功, 长度: ${html.length} 字符`);
      return await parseFetchedHtml(html, selector, url, startTime, debug, logs, engine, false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addLog(logs, `网络请求失败: ${message}`);
      return {
        items: [],
        error: `网络请求失败: ${message}`,
        executionTime: Date.now() - startTime,
        debug: debug ? createEmptyDebug(engine, false) : undefined,
      };
    }
  }

  const settings = loadFetcherSettings();
  let primaryError = "";

  try {
    const html = await fetchWithSingleEngine(engine, url, authHeaders, settings, logs);
    addLog(logs, `获取 HTML 成功, 长度: ${html.length} 字符`);
    return await parseFetchedHtml(html, selector, url, startTime, debug, logs, engine, false);
  } catch (err: unknown) {
    primaryError = err instanceof Error ? err.message : String(err);
  }

  if (!fallbackToDirect) {
    addLog(logs, `指定工具 (${engine}) 失败且未开启直连兜底: ${primaryError}`);
    return {
      items: [],
      error: primaryError,
      executionTime: Date.now() - startTime,
      debug: debug ? createEmptyDebug(engine, false) : undefined,
    };
  }

  addLog(logs, `指定工具 (${engine}) 失败 (${primaryError})，尝试内置直连 (impit) 兜底...`);
  try {
    const fallbackHtml = await fetchWithSingleEngine("impit", url, authHeaders, settings, logs);
    addLog(logs, `兜底直连获取 HTML 成功, 长度: ${fallbackHtml.length} 字符`);
    const fallbackResult = await parseFetchedHtml(fallbackHtml, selector, url, startTime, debug, logs, "impit", true);

    if (!fallbackResult.error && fallbackResult.items.length > 0) {
      addLog(logs, `已通过内置直连 (impit) 兜底成功解析 ${fallbackResult.items.length} 条`);
      return fallbackResult;
    }

    const fallbackReason = fallbackResult.error || "兜底抓取解析出 0 条有效条目";
    addLog(logs, `直连兜底未获取到有效内容 (${fallbackReason})，保留原工具报错`);
    return {
      items: [],
      error: `${primaryError}（直连兜底未获取到有效内容：${fallbackReason}）`,
      executionTime: Date.now() - startTime,
      debug: debug
        ? {
            ...(fallbackResult.debug ?? createEmptyDebug("impit", true)),
            usedEngine: engine,
            fallbackUsed: true,
          }
        : undefined,
    };
  } catch (fbErr: unknown) {
    const fallbackReason = fbErr instanceof Error ? fbErr.message : String(fbErr);
    addLog(logs, `直连兜底请求失败 (${fallbackReason})，保留原工具报错`);
    return {
      items: [],
      error: `${primaryError}（直连兜底失败：${fallbackReason}）`,
      executionTime: Date.now() - startTime,
      debug: debug ? createEmptyDebug(engine, true) : undefined,
    };
  }
}

async function runCheerioScraping(
  html: string,
  selector: WebsiteRssSelector,
  baseUrl: string,
  startTime: number,
  debug: boolean,
  logs: string[],
  usedEngine?: FetchEngine,
  fallbackUsed?: boolean
): Promise<ScrapeResult> {
  try {
    addLog(logs, "加载 cheerio 模块成功，开始解析 HTML...");
    return parseWithCheerio(html, selector, baseUrl, startTime, debug, logs, usedEngine, fallbackUsed);
  } catch (error) {
    console.error("Scraping parse error:", error);
    const message = error instanceof Error ? error.message : String(error);
    addLog(logs, `解析失败: ${message}`);
    return { items: [], error: `解析失败: ${message}`, executionTime: Date.now() - startTime };
  }
}

async function runXPathScraping(
  html: string,
  selector: WebsiteRssSelector,
  baseUrl: string,
  startTime: number,
  debug: boolean,
  logs: string[],
  usedEngine?: FetchEngine,
  fallbackUsed?: boolean
): Promise<ScrapeResult> {
  const xpathModule = await tryLoadXpath();
  const xmldomModule = await tryLoadXmldom();
  if (!xpathModule || !xmldomModule) {
    addLog(logs, "未找到 xpath 或 xmldom 依赖包");
    return { items: [], error: "解析模块 (xpath/xmldom) 不可用，请重试", executionTime: Date.now() - startTime };
  }
  try {
    addLog(logs, "加载 XPath 解析依赖包成功，开始解析 XML/HTML...");
    return parseWithXPath(html, selector, baseUrl, xpathModule, xmldomModule, startTime, debug, logs, usedEngine, fallbackUsed);
  } catch (error) {
    console.error("Scraping parse XPath error:", error);
    const message = error instanceof Error ? error.message : String(error);
    addLog(logs, `XPath 解析失败: ${message}`);
    return { items: [], error: `解析失败 (XPath): ${message}`, executionTime: Date.now() - startTime };
  }
}

export async function fetchHtml(
  url: string,
  headers: Record<string, string> = {},
  logs?: string[],
  options?: { fetchEngine?: FetchEngine }
): Promise<string> {
  const settings = loadFetcherSettings();
  const engine = normalizeFetchEngine(options?.fetchEngine, "auto");

  if (engine !== "auto") {
    return await fetchWithSingleEngine(engine, url, headers, settings, logs);
  }

  const errors: string[] = [];
  // 注意：flaresolverr 每次求解均启动真实浏览器且默认串行，仅在显式指定时使用，不加入 auto 自动调度
  const autoCandidates: Array<{
    id: Exclude<FetchEngine, "auto">;
    label: string;
    enabled: boolean;
  }> = [
    {
      id: "kitesurf",
      label: "Kitesurf",
      enabled: settings.kitesurf_enabled === "1" && Boolean(settings.kitesurf_url) && Boolean(settings.kitesurf_token),
    },
    {
      id: "cloak",
      label: "CloakBrowser",
      enabled: settings.cloak_enabled === "1" && Boolean(settings.cloak_url || "http://localhost:9122"),
    },
    {
      id: "lightpanda",
      label: "Lightpanda",
      enabled: settings.lightpanda_enabled === "1" && Boolean(settings.lightpanda_url || "http://localhost:9222"),
    },
    {
      id: "cdp",
      label: "CDP",
      enabled: settings.cdp_enabled === "1" && Boolean(settings.cdp_url || "http://localhost:9222"),
    },
    {
      id: "browserless",
      label: "Browserless",
      enabled: settings.browserless_enabled === "1" && Boolean(settings.browserless_url || "http://localhost:3000"),
    },
    {
      id: "impit",
      label: "impit",
      enabled: true,
    },
  ];

  for (const candidate of autoCandidates) {
    if (!candidate.enabled) continue;
    try {
      return await fetchWithSingleEngine(candidate.id, url, headers, settings, logs);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "未知错误";
      errors.push(`${candidate.label} 失败: ${message}`);
    }
  }

  throw new Error(`所有抓取方式均失败: ${errors.join(" | ")}`);
}

async function tryLoadXpath(): Promise<XPathModule | null> {
  try {
    return require("xpath") as XPathModule;
  } catch {
    return null;
  }
}

async function tryLoadXmldom(): Promise<XmlDomModule | null> {
  try {
    return require("xmldom") as XmlDomModule;
  } catch {
    return null;
  }
}

function parseWithCheerio(
  html: string,
  selector: WebsiteRssSelector,
  baseUrl: string,
  startTime: number,
  debug: boolean,
  logs: string[],
  usedEngine?: FetchEngine,
  fallbackUsed?: boolean
): ScrapeResult {
  const $ = cheerio.load(html);
  const items: FeedItem[] = [];
  const debugItems: ScrapeItemDebug[] = [];

  const containerSelector = selector.container?.trim() || "";
  if (!containerSelector) {
    addLog(logs, "错误：列表容器选择器为空！");
    return { items: [], executionTime: Date.now() - startTime };
  }

  const containerNodes = $(containerSelector);
  addLog(logs, `使用列表容器选择器 "${containerSelector}" 匹配到 ${containerNodes.length} 个节点`);

  const debugInfo: ScrapeDebugInfo = {
    htmlLength: html.length,
    containerCount: containerNodes.length,
    selectorType: "css",
    usedEngine,
    fallbackUsed,
    items: debugItems,
    logs,
    htmlSource: html.length > 200000
      ? html.slice(0, 200000) + `\n\n... [数据过大已截断，原始 HTML 长度为 ${html.length} 字符]`
      : html,
  };

  processCheerioNodes($, containerNodes, selector, baseUrl, items, debugItems, debug, logs);

  return {
    items,
    executionTime: Date.now() - startTime,
    debug: debug ? debugInfo : undefined,
  };
}

function processCheerioNodes(
  $: cheerio.CheerioAPI,
  containerNodes: cheerio.Cheerio<AnyNode>,
  selector: WebsiteRssSelector,
  baseUrl: string,
  items: FeedItem[],
  debugItems: ScrapeItemDebug[],
  debug: boolean,
  logs: string[]
): void {
  const maxDebugCount = 10;
  containerNodes.each((idx: number, el: AnyNode) => {
    const container = $(el);
    const { item, itemDebug } = processSingleCheerioNode(container, selector, baseUrl, idx);

    if (item) {
      items.push(item);
    }
    
    if (debug && idx < maxDebugCount) {
      debugItems.push(itemDebug);
      addLog(logs, `容器 #${idx + 1}: ${itemDebug.passed ? "成功解析" : `跳过 (${itemDebug.reason})`}`);
    }
  });
}

function processSingleCheerioNode(
  container: cheerio.Cheerio<AnyNode>,
  selector: WebsiteRssSelector,
  baseUrl: string,
  index: number
): { item: FeedItem | null; itemDebug: ScrapeItemDebug } {
  const fieldsDebug: ScrapeFieldDebug[] = [];
  const { value: title, debug: titleDebug } = extractFieldDebug(container, selector.title, "title");
  fieldsDebug.push(titleDebug);

  const { value: rawLink, debug: linkDebug } = extractFieldDebug(container, selector.link, "link");
  const link = resolveRelativeUrl(rawLink, baseUrl);
  if (link && link !== rawLink) {
    linkDebug.finalValue = link;
  }
  fieldsDebug.push(linkDebug);

  const { value: content, debug: contentDebug } = extractFieldDebug(container, selector.content, "content");
  fieldsDebug.push(contentDebug);

  const { value: author, debug: authorDebug } = extractFieldDebug(container, selector.author, "author");
  fieldsDebug.push(authorDebug);

  const { value: date, debug: dateDebug } = extractFieldDebug(container, selector.date, "date");
  fieldsDebug.push(dateDebug);

  const containerHtmlSnippet = getContainerHtmlSnippet(container);
  const passed = !!title;
  const reason = passed ? undefined : "标题 (Title) 提取结果为空";

  const item: FeedItem | null = passed
    ? { title, link: link || "", content: content || undefined, author: author || undefined, pubDate: date || undefined }
    : null;

  return {
    item,
    itemDebug: { index, containerHtmlSnippet, fields: fieldsDebug, passed, reason },
  };
}

function getContainerHtmlSnippet(container: cheerio.Cheerio<AnyNode>): string {
  try {
    const outerHtml = container.toString() || "";
    return outerHtml.length > 300 ? outerHtml.slice(0, 300) + "..." : outerHtml;
  } catch {
    return "[无法获取 HTML 片段]";
  }
}

function extractFieldDebug(
  container: cheerio.Cheerio<AnyNode>,
  field: SelectorField | undefined,
  fieldName: string
): ExtractFieldResult {
  const selector = field?.selector ?? "";
  const extractType = field?.extractType ?? "text";
  const debug: ScrapeFieldDebug = {
    name: fieldName,
    selector,
    extractType,
    matched: false,
    rawValue: "",
    finalValue: "",
  };

  if (!field || !selector.trim()) {
    return { value: "", debug };
  }

  const trimmedSelector = selector.trim();
  const el = (trimmedSelector === "." || trimmedSelector === ":self")
    ? container
    : container.find(trimmedSelector).first();

  if (!el.length) {
    debug.error = `未找到匹配选择器 "${selector}" 的子元素`;
    return { value: "", debug };
  }

  debug.matched = true;
  const rawValue = getElementRawValue(el, field);
  debug.rawValue = rawValue;

  const finalValue = applyRegex(rawValue, field);
  debug.finalValue = finalValue;

  return { value: finalValue, debug };
}

function getElementRawValue(el: cheerio.Cheerio<AnyNode>, field: SelectorField): string {
  if (field.extractType === "attr") {
    return el.attr(field.attrName ?? "") ?? "";
  }
  if (field.extractType === "html") {
    return el.html() ?? "";
  }
  return el.text().trim();
}

function applyRegex(value: string, field: SelectorField): string {
  if (!field.regexPattern) return value;
  try {
    const regex = new RegExp(field.regexPattern, field.regexFlags ?? "");
    const match = value.match(regex);
    if (!match) return value;
    const group = field.regexGroup ?? 1;
    return match[group] ?? value;
  } catch {
    return value;
  }
}

export function buildAuthHeaders(credential: Record<string, string>, authType: string): Record<string, string> {
  switch (authType) {
    case "cookie":
      return { Cookie: credential.cookie ?? "" };
    case "token":
      return { Authorization: `Bearer ${credential.token ?? ""}` };
    case "basic": {
      const encoded = Buffer.from(`${credential.username ?? ""}:${credential.password ?? ""}`).toString("base64");
      return { Authorization: `Basic ${encoded}` };
    }
    case "headers": {
      if (typeof credential.headers === "string") {
        try {
          return JSON.parse(credential.headers);
        } catch {
          return {};
        }
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(credential)) {
        if (k && v && typeof v === "string") {
          headers[k] = v;
        }
      }
      return headers;
    }
    default:
      return {};
  }
}

function parseWithXPath(
  html: string,
  selector: WebsiteRssSelector,
  baseUrl: string,
  xpathModule: XPathModule,
  xmldomModule: XmlDomModule,
  startTime: number,
  debug: boolean,
  logs: string[],
  usedEngine?: FetchEngine,
  fallbackUsed?: boolean
): ScrapeResult {
  const $ = cheerio.load(html);
  const cleanXml = $.xml();
  const doc = new xmldomModule.DOMParser().parseFromString(cleanXml, "text/xml");
  const items: FeedItem[] = [];
  const debugItems: ScrapeItemDebug[] = [];

  const containerSelector = selector.container?.trim() || "";
  if (!containerSelector) {
    addLog(logs, "错误：XPath 列表容器选择器为空！");
    return { items: [], executionTime: Date.now() - startTime };
  }

  const containerNodes = xpathModule.select(containerSelector, doc);
  const nodeCount = Array.isArray(containerNodes) ? containerNodes.length : 0;
  addLog(logs, `使用 XPath 列表容器 "${containerSelector}" 匹配到 ${nodeCount} 个节点`);

  const debugInfo: ScrapeDebugInfo = {
    htmlLength: html.length,
    containerCount: nodeCount,
    selectorType: "xpath",
    usedEngine,
    fallbackUsed,
    items: debugItems,
    logs,
    htmlSource: html.length > 200000
      ? html.slice(0, 200000) + `\n\n... [数据过大已截断，原始 HTML 长度为 ${html.length} 字符]`
      : html,
  };

  if (Array.isArray(containerNodes)) {
    processXPathNodes(containerNodes, selector, baseUrl, xpathModule, items, debugItems, debug, logs);
  }

  return {
    items,
    executionTime: Date.now() - startTime,
    debug: debug ? debugInfo : undefined,
  };
}

function processXPathNodes(
  containerNodes: unknown[],
  selector: WebsiteRssSelector,
  baseUrl: string,
  xpathModule: XPathModule,
  items: FeedItem[],
  debugItems: ScrapeItemDebug[],
  debug: boolean,
  logs: string[]
): void {
  const maxDebugCount = 10;
  containerNodes.forEach((node, idx) => {
    const { item, itemDebug } = processSingleXPathNode(node, selector, baseUrl, xpathModule, idx);

    if (item) {
      items.push(item);
    }

    if (debug && idx < maxDebugCount) {
      debugItems.push(itemDebug);
      addLog(logs, `XPath 容器 #${idx + 1}: ${itemDebug.passed ? "成功解析" : `跳过 (${itemDebug.reason})`}`);
    }
  });
}

function processSingleXPathNode(
  containerNode: unknown,
  selector: WebsiteRssSelector,
  baseUrl: string,
  xpathModule: XPathModule,
  index: number
): { item: FeedItem | null; itemDebug: ScrapeItemDebug } {
  const fieldsDebug: ScrapeFieldDebug[] = [];
  const { value: title, debug: titleDebug } = extractFieldXPathDebug(containerNode, selector.title, "title", xpathModule);
  fieldsDebug.push(titleDebug);

  const { value: rawLink, debug: linkDebug } = extractFieldXPathDebug(containerNode, selector.link, "link", xpathModule);
  const link = resolveRelativeUrl(rawLink, baseUrl);
  if (link && link !== rawLink) {
    linkDebug.finalValue = link;
  }
  fieldsDebug.push(linkDebug);

  const { value: content, debug: contentDebug } = extractFieldXPathDebug(containerNode, selector.content, "content", xpathModule);
  fieldsDebug.push(contentDebug);

  const { value: author, debug: authorDebug } = extractFieldXPathDebug(containerNode, selector.author, "author", xpathModule);
  fieldsDebug.push(authorDebug);

  const { value: date, debug: dateDebug } = extractFieldXPathDebug(containerNode, selector.date, "date", xpathModule);
  fieldsDebug.push(dateDebug);

  const containerHtmlSnippet = getXPathNodeSnippet(containerNode);
  const passed = !!title;
  const reason = passed ? undefined : "标题 (Title) XPath 提取结果为空";

  const item: FeedItem | null = passed
    ? { title, link: link || "", content: content || undefined, author: author || undefined, pubDate: date || undefined }
    : null;

  return {
    item,
    itemDebug: { index, containerHtmlSnippet, fields: fieldsDebug, passed, reason },
  };
}

function getXPathNodeSnippet(node: unknown): string {
  try {
    const outerHtml = node ? String(node) : "";
    return outerHtml.length > 300 ? outerHtml.slice(0, 300) + "..." : outerHtml;
  } catch {
    return "[无法获取 XPath 节点片段]";
  }
}

function extractFieldXPathDebug(
  containerNode: unknown,
  field: SelectorField | undefined,
  fieldName: string,
  xpathModule: XPathModule
): ExtractFieldResult {
  const selector = field?.selector ?? "";
  const extractType = field?.extractType ?? "text";
  const debug: ScrapeFieldDebug = {
    name: fieldName,
    selector,
    extractType,
    matched: false,
    rawValue: "",
    finalValue: "",
  };

  if (!field || !selector.trim()) {
    return { value: "", debug };
  }

  const nodes = xpathModule.select(selector, containerNode);
  const el = Array.isArray(nodes) && nodes.length > 0 ? nodes[0] : null;
  if (!el) {
    debug.error = `未找到匹配 XPath "${selector}" 的子元素`;
    return { value: "", debug };
  }

  debug.matched = true;
  const rawValue = extractNodeValue(el, field);
  debug.rawValue = rawValue;

  const finalValue = applyRegex(rawValue, field);
  debug.finalValue = finalValue;

  return { value: finalValue, debug };
}

function extractNodeValue(el: unknown, field: SelectorField): string {
  const node = el as { nodeType: number; nodeValue?: string; textContent?: string; getAttribute?: (name: string) => string | null };
  if (node.nodeType === 2) {
    return node.nodeValue ?? "";
  }
  if (node.nodeType === 1) {
    if (field.extractType === "attr") {
      return node.getAttribute ? (node.getAttribute(field.attrName ?? "") ?? "") : "";
    }
    if (field.extractType === "html") {
      return String(node);
    }
  }
  return node.textContent?.trim() ?? node.nodeValue?.trim() ?? "";
}
