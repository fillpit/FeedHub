/**
 * FlareSolverr Fetcher Service
 * 通过自建的 FlareSolverr 微服务（真实 Chrome + 反检测驱动）完成
 * Cloudflare Turnstile / 5 秒盾、DDoS-GUARD 等人机验证，并回传验证后的页面内容。
 */

const DEFAULT_MAX_TIMEOUT_MS = 60000;
/** solve 请求的网络兜底时间，需长于 FlareSolverr 自身的 maxTimeout */
const REQUEST_TIMEOUT_MARGIN_MS = 15000;
const TEST_TIMEOUT_MS = 8000;
const MAX_ERROR_SNIPPET_LENGTH = 200;
const HTTP_ERROR_STATUS_MIN = 400;

/**
 * FlareSolverr 每次求解都会拉起一个真实浏览器进程，单实例并发过高会直接把容器打爆。
 * 这里做进程内排队，默认串行执行（可用 FLARESOLVERR_CONCURRENCY 调整）。
 */
const MAX_CONCURRENCY = Math.max(
  1,
  parseInt(process.env.FLARESOLVERR_CONCURRENCY || "1", 10) || 1
);
let activeSlots = 0;
const waitingSlots: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activeSlots < MAX_CONCURRENCY) {
    activeSlots++;
    return;
  }
  await new Promise<void>((resolve) => waitingSlots.push(resolve));
}

function releaseSlot(): void {
  const next = waitingSlots.shift();
  if (next) {
    next();
    return;
  }
  activeSlots = Math.max(0, activeSlots - 1);
}

export interface FlareSolverrCookie {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path?: string;
  readonly expires?: number;
}

export interface FlareSolverrSolution {
  readonly url: string;
  readonly status: number;
  readonly response: string;
  readonly cookies: readonly FlareSolverrCookie[];
  readonly userAgent?: string;
  readonly message?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

interface FlareSolverrSolutionPayload {
  readonly url?: string;
  readonly status?: number;
  readonly response?: string;
  readonly cookies?: FlareSolverrCookie[];
  readonly userAgent?: string;
  readonly headers?: Record<string, unknown>;
}

interface FlareSolverrApiResponse {
  readonly status?: string;
  readonly message?: string;
  readonly solution?: FlareSolverrSolutionPayload;
}

/** 将用户填写的地址规范化为 /v1 接口地址，兼容带或不带 /v1 的写法 */
export function normalizeFlareSolverrUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** 将 HTTP Cookie 请求头解析为 FlareSolverr 支持的 cookies 数组 */
export function parseCookieHeader(cookieHeader: string): FlareSolverrCookie[] {
  if (!cookieHeader || !cookieHeader.trim()) return [];
  const cookies: FlareSolverrCookie[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (name) {
      cookies.push({ name, value });
    }
  }
  return cookies;
}

function normalizeSolutionHeaders(
  rawHeaders: Record<string, unknown> | undefined
): Readonly<Record<string, string>> | undefined {
  if (!rawHeaders) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof value === "string" && value) {
      normalized[key.toLowerCase()] = value;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export class FlareSolverrFetcher {
  private readonly endpoint: string;
  private readonly maxTimeoutMs: number;

  constructor(baseUrl: string, maxTimeoutMs: number = DEFAULT_MAX_TIMEOUT_MS) {
    this.endpoint = normalizeFlareSolverrUrl(baseUrl);
    this.maxTimeoutMs =
      Number.isFinite(maxTimeoutMs) && maxTimeoutMs > 0 ? maxTimeoutMs : DEFAULT_MAX_TIMEOUT_MS;
  }

  get apiEndpoint(): string {
    return this.endpoint;
  }

  private async call(
    payload: Record<string, unknown>,
    timeoutMs: number
  ): Promise<FlareSolverrApiResponse> {
    if (!this.endpoint) {
      throw new Error("FlareSolverr 未配置地址");
    }

    let res: Response;
    try {
      res = await globalThis.fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`无法连接 FlareSolverr 服务 (${this.endpoint}): ${msg}`);
    }

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(
        `FlareSolverr 接口返回异常 (HTTP ${res.status}): ${rawText.slice(0, MAX_ERROR_SNIPPET_LENGTH)}`
      );
    }

    try {
      return JSON.parse(rawText) as FlareSolverrApiResponse;
    } catch {
      throw new Error(
        `FlareSolverr 返回内容不是合法 JSON: ${rawText.slice(0, MAX_ERROR_SNIPPET_LENGTH)}`
      );
    }
  }

  /** 让 FlareSolverr 打开目标地址并完成人机验证，返回完整求解结果 */
  async solve(
    targetUrl: string,
    options?: { cookies?: readonly FlareSolverrCookie[] }
  ): Promise<FlareSolverrSolution> {
    await acquireSlot();
    try {
      return await this.requestSolution(targetUrl, options?.cookies);
    } finally {
      releaseSlot();
    }
  }

  private async requestSolution(
    targetUrl: string,
    cookies?: readonly FlareSolverrCookie[]
  ): Promise<FlareSolverrSolution> {
    const payload: Record<string, unknown> = {
      cmd: "request.get",
      url: targetUrl,
      maxTimeout: this.maxTimeoutMs,
    };
    if (cookies && cookies.length > 0) {
      payload.cookies = cookies;
    }

    const data = await this.call(payload, this.maxTimeoutMs + REQUEST_TIMEOUT_MARGIN_MS);

    if (data.status !== "ok") {
      throw new Error(`FlareSolverr 验证失败: ${data.message || "未知错误"}`);
    }
    if (!data.solution) {
      throw new Error("FlareSolverr 未返回验证结果");
    }

    return {
      url: data.solution.url || targetUrl,
      status: data.solution.status ?? 200,
      response: data.solution.response || "",
      cookies: data.solution.cookies || [],
      userAgent: data.solution.userAgent || undefined,
      message: data.message || undefined,
      headers: normalizeSolutionHeaders(data.solution.headers),
    };
  }

  /** 抓取页面渲染后的 HTML 源码 */
  async fetch(
    targetUrl: string,
    headers?: Record<string, string>,
    onWarn?: (msg: string) => void
  ): Promise<string> {
    let cookies: FlareSolverrCookie[] = [];
    const ignoredHeaders: string[] = [];

    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        if (!value) continue;
        if (key.toLowerCase() === "cookie") {
          cookies = cookies.concat(parseCookieHeader(value));
        } else {
          ignoredHeaders.push(key);
        }
      }
    }

    if (ignoredHeaders.length > 0) {
      onWarn?.(
        `注意: FlareSolverr v3 仅支持转发 Cookie，以下自定义请求头将被忽略: ${ignoredHeaders.join(", ")}`
      );
    }

    const solution = await this.solve(targetUrl, cookies.length > 0 ? { cookies } : undefined);
    if (solution.status >= HTTP_ERROR_STATUS_MIN) {
      throw new Error(`FlareSolverr 抓取失败 (HTTP ${solution.status}): ${targetUrl}`);
    }
    if (!solution.response) {
      throw new Error(`FlareSolverr 未返回页面内容: ${targetUrl}`);
    }
    return solution.response;
  }

  /** 测试微服务连通性：sessions.list 不启动浏览器，开销最低 */
  async testConnection(): Promise<{ version: string }> {
    const data = await this.call({ cmd: "sessions.list" }, TEST_TIMEOUT_MS);
    if (data.status !== "ok") {
      throw new Error(data.message || "FlareSolverr 服务未就绪");
    }
    console.log(`[FlareSolverrFetcher] 连通性检查通过: ${this.endpoint}`);
    return { version: `FlareSolverr API v1 (${this.endpoint})` };
  }
}
