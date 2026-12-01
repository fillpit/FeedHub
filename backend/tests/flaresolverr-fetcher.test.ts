import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FlareSolverrFetcher,
  normalizeFlareSolverrUrl,
  parseCookieHeader,
} from "../src/services/flaresolverr-fetcher";
import { normalizeFetchEngine } from "../src/services/html-scraper";

interface StubServer {
  readonly baseUrl: string;
  readonly received: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

type StubResponder = (
  payload: Record<string, unknown>,
  reqIndex: number
) => unknown | Promise<unknown>;

function startFlareStub(responder: StubResponder): Promise<StubServer> {
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const payload = JSON.parse(
        Buffer.concat(chunks).toString("utf-8") || "{}"
      ) as Record<string, unknown>;
      const idx = received.length;
      received.push(payload);
      const body = await responder(payload, idx);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });

  return new Promise<StubServer>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        received,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

const SAMPLE_HTML = "<html><body><h1>FeedHub</h1><article>Post</article></body></html>";

describe("flaresolverr-fetcher - 地址规范化测试", () => {
  it("未带 /v1 的地址应自动补全接口路径", () => {
    assert.equal(normalizeFlareSolverrUrl("http://127.0.0.1:8191"), "http://127.0.0.1:8191/v1");
    assert.equal(normalizeFlareSolverrUrl("http://127.0.0.1:8191/"), "http://127.0.0.1:8191/v1");
  });

  it("已带 /v1 的地址不应重复拼接", () => {
    assert.equal(normalizeFlareSolverrUrl("http://flaresolverr:8191/v1/"), "http://flaresolverr:8191/v1");
  });

  it("空地址应返回空字符串", () => {
    assert.equal(normalizeFlareSolverrUrl("   "), "");
  });
});

describe("flaresolverr-fetcher - Cookie 请求头解析测试", () => {
  it("应正确拆分多组 Cookie 并保留值中的等号", () => {
    const cookies = parseCookieHeader("cf_clearance=abc=123; session=xyz; empty=");
    assert.deepEqual(cookies, [
      { name: "cf_clearance", value: "abc=123" },
      { name: "session", value: "xyz" },
      { name: "empty", value: "" },
    ]);
  });

  it("空字符串应返回空数组", () => {
    assert.deepEqual(parseCookieHeader("   "), []);
  });
});

describe("flaresolverr-fetcher - 求解接口交互与容错测试", () => {
  it("request.get 成功时应返回页面 HTML 并透传 maxTimeout 与 Cookie", async () => {
    const stub = await startFlareStub((payload) => {
      if (payload.cmd === "request.get") {
        return {
          status: "ok",
          message: "Challenge solved!",
          solution: {
            url: payload.url,
            status: 200,
            response: SAMPLE_HTML,
            cookies: [{ name: "cf_clearance", value: "token" }],
            headers: { "Content-Type": "text/html" },
          },
        };
      }
      return { status: "ok" };
    });

    const warnings: string[] = [];
    try {
      const fetcher = new FlareSolverrFetcher(stub.baseUrl, 5000);
      const html = await fetcher.fetch(
        "https://example.com/news",
        {
          Cookie: "session=abc; cf=1",
          "X-Custom": "value",
        },
        (msg) => warnings.push(msg)
      );
      assert.equal(html, SAMPLE_HTML);
      assert.equal(stub.received[0].cmd, "request.get");
      assert.equal(stub.received[0].url, "https://example.com/news");
      assert.equal(stub.received[0].maxTimeout, 5000);
      assert.deepEqual(stub.received[0].cookies, [
        { name: "session", value: "abc" },
        { name: "cf", value: "1" },
      ]);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /X-Custom/);
    } finally {
      await stub.close();
    }
  });

  it("服务返回 status=error 时应抛出可读错误", async () => {
    const stub = await startFlareStub(() => ({
      status: "error",
      message: "Error solving the challenge",
    }));
    try {
      const fetcher = new FlareSolverrFetcher(stub.baseUrl);
      await assert.rejects(
        () => fetcher.fetch("https://example.com/news"),
        /FlareSolverr 验证失败: Error solving the challenge/
      );
    } finally {
      await stub.close();
    }
  });

  it("目标站点返回 503 时应抛出 HTTP 状态错误", async () => {
    const stub = await startFlareStub(() => ({
      status: "ok",
      solution: { url: "https://example.com/news", status: 503, response: "busy", cookies: [] },
    }));
    try {
      const fetcher = new FlareSolverrFetcher(stub.baseUrl);
      await assert.rejects(
        () => fetcher.fetch("https://example.com/news"),
        /HTTP 503/
      );
    } finally {
      await stub.close();
    }
  });

  it("返回空响应体时应抛出错误", async () => {
    const stub = await startFlareStub(() => ({
      status: "ok",
      solution: { url: "https://example.com/news", status: 200, response: "", cookies: [] },
    }));
    try {
      const fetcher = new FlareSolverrFetcher(stub.baseUrl);
      await assert.rejects(
        () => fetcher.fetch("https://example.com/news"),
        /FlareSolverr 未返回页面内容/
      );
    } finally {
      await stub.close();
    }
  });

  it("无法连接服务时应给出端点提示", async () => {
    const fetcher = new FlareSolverrFetcher("http://127.0.0.1:1", 300);
    await assert.rejects(
      () => fetcher.testConnection(),
      /无法连接 FlareSolverr 服务/
    );
  });

  it("连通性测试应使用低开销的 sessions.list 命令", async () => {
    const stub = await startFlareStub(() => ({ status: "ok", sessions: [] }));
    try {
      const fetcher = new FlareSolverrFetcher(stub.baseUrl);
      const result = await fetcher.testConnection();
      assert.equal(stub.received[0].cmd, "sessions.list");
      assert.ok(result.version.includes("FlareSolverr"));
    } finally {
      await stub.close();
    }
  });

  it("默认并发限制应串行执行并发 solve 请求", async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const stub = await startFlareStub(async (payload) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;
      return {
        status: "ok",
        solution: {
          url: payload.url,
          status: 200,
          response: SAMPLE_HTML,
          cookies: [],
        },
      };
    });

    try {
      const fetcher = new FlareSolverrFetcher(stub.baseUrl, 5000);
      await Promise.all([
        fetcher.solve("https://example.com/1"),
        fetcher.solve("https://example.com/2"),
      ]);
      assert.equal(maxInFlight, 1);
      assert.equal(stub.received.length, 2);
    } finally {
      await stub.close();
    }
  });
});

describe("html-scraper - FetchEngine 校验", () => {
  it("normalizeFetchEngine('flaresolverr') 应返回 'flaresolverr'", () => {
    assert.equal(normalizeFetchEngine("flaresolverr"), "flaresolverr");
  });
});
