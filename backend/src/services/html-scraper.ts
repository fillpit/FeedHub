import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { FeedItem, WebsiteRssSelector, SelectorField, ScrapeResult, ScrapeDebugInfo, ScrapeItemDebug, ScrapeFieldDebug } from "../types/feed";
import { getDb } from "../db/schema";
import { ChromeFetcher } from "./chrome-fetcher";
import { BrowserlessFetcher } from "./browserless-fetcher";
import { KitesurfFetcher } from "./kitesurf-fetcher";
import { resolveRelativeUrl } from "../utils/url";

/**
 * 网页抓取服务 - 带诊断和调试支持
 */

interface ScrapeOptions {
  url: string;
  selector: WebsiteRssSelector;
  authHeaders?: Record<string, string>;
  debug?: boolean;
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

export async function scrapeWebsite({ url, selector, authHeaders = {}, debug = false }: ScrapeOptions): Promise<ScrapeResult> {
  const startTime = Date.now();
  const logs: string[] = [];
  addLog(logs, `开始抓取网站: ${url}`);
  addLog(logs, `解析模式: ${selector.selectorType}`);

  let html: string;
  try {
    html = await fetchHtml(url, authHeaders, logs);
    addLog(logs, `获取 HTML 成功, 长度: ${html.length} 字符`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addLog(logs, `网络请求失败: ${message}`);
    return { items: [], error: `网络请求失败: ${message}`, executionTime: Date.now() - startTime };
  }

  const result = selector.selectorType === "xpath"
    ? await runXPathScraping(html, selector, url, startTime, debug, logs)
    : await runCheerioScraping(html, selector, url, startTime, debug, logs);

  return result;
}

async function runCheerioScraping(
  html: string,
  selector: WebsiteRssSelector,
  baseUrl: string,
  startTime: number,
  debug: boolean,
  logs: string[]
): Promise<ScrapeResult> {
  try {
    addLog(logs, "加载 cheerio 模块成功，开始解析 HTML...");
    return parseWithCheerio(html, selector, baseUrl, startTime, debug, logs);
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
  logs: string[]
): Promise<ScrapeResult> {
  const xpathModule = await tryLoadXpath();
  const xmldomModule = await tryLoadXmldom();
  if (!xpathModule || !xmldomModule) {
    addLog(logs, "未找到 xpath 或 xmldom 依赖包");
    return { items: [], error: "解析模块 (xpath/xmldom) 不可用，请重试", executionTime: Date.now() - startTime };
  }
  try {
    addLog(logs, "加载 XPath 解析依赖包成功，开始解析 XML/HTML...");
    return parseWithXPath(html, selector, baseUrl, xpathModule, xmldomModule, startTime, debug, logs);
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
  logs?: string[]
): Promise<string> {
  const db = getDb();
  
  // 1. 读取设置
  const rows = db.prepare("SELECT key, value FROM system_settings WHERE key IN ('cloak_enabled', 'cloak_url', 'kitesurf_enabled', 'kitesurf_url', 'kitesurf_token', 'cdp_enabled', 'cdp_url', 'browserless_enabled', 'browserless_url', 'browserless_token', 'lightpanda_enabled', 'lightpanda_url')").all() as { key: string; value: string }[];
  
  const settings: Record<string, string> = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }

  const cloakEnabled = settings.cloak_enabled === "1";
  const cloakUrl = settings.cloak_url || "http://localhost:9122";
  const kitesurfEnabled = settings.kitesurf_enabled === "1";
  const kitesurfUrl = settings.kitesurf_url || "";
  const kitesurfToken = settings.kitesurf_token || "";
  const lightpandaEnabled = settings.lightpanda_enabled === "1";
  const lightpandaUrl = settings.lightpanda_url || "http://localhost:9222";
  const cdpEnabled = settings.cdp_enabled === "1";
  const cdpUrl = settings.cdp_url || "http://localhost:9222";
  const browserlessEnabled = settings.browserless_enabled === "1";
  const browserlessUrl = settings.browserless_url || "http://localhost:3000";
  const browserlessToken = settings.browserless_token || "";

  const errors: string[] = [];

  const log = (msg: string) => {
    console.log(`[html-scraper] ${msg}`);
    if (logs) {
      addLog(logs, msg);
    }
  };
  const logError = (msg: string) => {
    console.error(`[html-scraper] ${msg}`);
    if (logs) {
      addLog(logs, `错误: ${msg}`);
    }
  };

  // 2. 尝试 Cloudflare Kitesurf（云端高性能无头浏览器，最高优先级）
  if (kitesurfEnabled && kitesurfUrl && kitesurfToken) {
    try {
      log(`尝试使用 Cloudflare Kitesurf 抓取: ${url}`);
      const fetcher = new KitesurfFetcher(kitesurfUrl, kitesurfToken);
      const res = await fetcher.fetch(url, 30000, headers);
      log(`Cloudflare Kitesurf 抓取成功`);
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "未知错误";
      logError(`Cloudflare Kitesurf 抓取失败: ${message}`);
      errors.push(`Kitesurf 失败: ${message}`);
    }
  }

  // 3. 尝试 CloakBrowser（次高优先级）
  if (cloakEnabled && cloakUrl) {
    try {
      log(`尝试使用 CloakBrowser 抓取: ${url}`);
      const fetcher = new ChromeFetcher(cloakUrl);
      const res = await fetcher.fetch(url, headers);
      log(`CloakBrowser 抓取成功`);
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "未知错误";
      logError(`CloakBrowser 抓取失败: ${message}`);
      errors.push(`CloakBrowser 失败: ${message}`);
    }
  }


  // 3. 尝试 Lightpanda（优先级低于 CloakBrowser，但高于 Chrome CDP）
  if (lightpandaEnabled && lightpandaUrl) {
    try {
      log(`尝试使用 Lightpanda 抓取: ${url}`);
      const fetcher = new ChromeFetcher(lightpandaUrl);
      const res = await fetcher.fetch(url, headers);
      log(`Lightpanda 抓取成功`);
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "未知错误";
      logError(`Lightpanda 抓取失败: ${message}`);
      errors.push(`Lightpanda 失败: ${message}`);
    }
  }

  // 4. 尝试 CDP
  if (cdpEnabled && cdpUrl) {
    try {
      log(`尝试使用 Chrome CDP 抓取: ${url}`);
      const fetcher = new ChromeFetcher(cdpUrl);
      const res = await fetcher.fetch(url, headers);
      log(`Chrome CDP 抓取成功`);
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "未知错误";
      logError(`Chrome CDP 抓取失败: ${message}`);
      errors.push(`CDP 失败: ${message}`);
    }
  }

  // 5. 尝试 Browserless
  if (browserlessEnabled && browserlessUrl) {
    try {
      log(`尝试使用 Browserless 抓取: ${url}`);
      const fetcher = new BrowserlessFetcher(browserlessUrl, browserlessToken);
      const res = await fetcher.fetch(url, headers);
      log(`Browserless 抓取成功`);
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "未知错误";
      logError(`Browserless 抓取失败: ${message}`);
      errors.push(`Browserless 失败: ${message}`);
    }
  }

  // 6. 使用 impit（Apify / Crawlee 官方浏览器指纹伪装 HTTP 客户端，作为 HTTP 终极兜底）
  try {
    log(`使用 impit (Chrome 指纹模拟) 抓取: ${url}`);
    const { Impit } = require("impit");
    const client = new Impit({ browser: "chrome", timeout: 30000 });
    const response = await client.fetch(url, { headers });
    if (response.ok) {
      const text = await response.text();
      log(`impit 抓取成功`);
      return text;
    }
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "未知错误";
    logError(`impit 抓取失败: ${message}`);
    errors.push(`impit 失败: ${message}`);
    throw new Error(`所有抓取方式均失败: ${errors.join(" | ")}`);
  }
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
  logs: string[]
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
  logs: string[]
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
