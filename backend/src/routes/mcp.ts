import { Hono } from "hono";
import { IncomingMessage, ServerResponse } from "http";
import jwt from "jsonwebtoken";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { JWT_SECRET } from "./auth";
import { verifyApiToken, ApiUser } from "../services/api-token";
import { createFeedHubMcpServer } from "../services/mcp-server";
import { getDb } from "../db/schema";

const router = new Hono();

interface McpSessionItem {
  transport: SSEServerTransport;
  user: ApiUser;
  createdAt: number;
}

// 活跃的 MCP SSE 会话池
const activeSessions = new Map<string, McpSessionItem>();

// 定期清理过期或僵死会话 (超过 24 小时未断开)
setInterval(() => {
  const now = Date.now();
  for (const [id, item] of activeSessions.entries()) {
    if (now - item.createdAt > 24 * 60 * 60 * 1000) {
      activeSessions.delete(id);
    }
  }
}, 60 * 60 * 1000);

/**
 * 校验鉴权凭据 (支持 Bearer API Token 或 JWT)
 */
function resolveUserFromRequest(c: import("hono").Context): ApiUser | null {
  const authHeader = c.req.header("Authorization");
  const queryToken = c.req.query("token");
  const rawToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : queryToken;

  if (!rawToken) {
    return null;
  }

  // 1. 如果是以 fh_ 开头的 API Token
  if (rawToken.startsWith("fh_")) {
    return verifyApiToken(rawToken);
  }

  // 2. 否则按 JWT 校验
  try {
    const decoded = jwt.verify(rawToken, JWT_SECRET) as { userId: string; username: string; role?: string };
    const db = getDb();
    const userRow = db.prepare("SELECT id, username, role FROM users WHERE id = ?").get(decoded.userId) as { id: string; username: string; role?: string } | undefined;
    if (userRow) {
      return {
        id: userRow.id,
        username: userRow.username,
        role: userRow.role || "user",
      };
    }
    return {
      id: decoded.userId,
      username: decoded.username,
      role: decoded.role || "user",
    };
  } catch {
    return null;
  }
}

// ─── 1. MCP SSE 连接端点 ─────────────────────────────────────────────────────
router.get("/sse", async (c) => {
  const user = resolveUserFromRequest(c);
  if (!user) {
    return c.json({ error: "MCP 鉴权失败：无效的 API Token 或凭据已过期" }, 401);
  }

  const req = (c.env as unknown as { incoming: IncomingMessage }).incoming;
  const res = (c.env as unknown as { outgoing: ServerResponse }).outgoing;

  if (!req || !res) {
    return c.json({ error: "当前运行环境不支持原生 Node.js 流式响应" }, 500);
  }

  // 构造标准 MCP SSEServerTransport
  // 第一个参数是客户端后续发送 JSON-RPC 消息的目标 POST 接口地址
  const transport = new SSEServerTransport("/api/mcp/message", res);
  const sessionId = transport.sessionId;

  activeSessions.set(sessionId, {
    transport,
    user,
    createdAt: Date.now(),
  });

  // 创建属于当前用户的隔离 MCP Server 实例
  const mcpServer = createFeedHubMcpServer(user);
  await mcpServer.connect(transport);

  // 监听客户端连接断开，自动清理会话
  req.on("close", () => {
    activeSessions.delete(sessionId);
  });

  // 保持长连接，挂起 Promise 避免 @hono/node-server 尝试重复写入 Header
  return new Promise(() => {});
});

// ─── 2. MCP 消息接收端点 (POST) ──────────────────────────────────────────────
router.post("/message", async (c) => {
  const sessionId = c.req.query("sessionId");
  if (!sessionId) {
    return c.json({ error: "缺少 sessionId 参数" }, 400);
  }

  const session = activeSessions.get(sessionId);
  if (!session) {
    return c.json({ error: "会话不存在或已关闭，请重新连接 SSE" }, 404);
  }

  const req = (c.env as unknown as { incoming: IncomingMessage }).incoming;
  const res = (c.env as unknown as { outgoing: ServerResponse }).outgoing;

  if (!req || !res) {
    return c.json({ error: "当前运行环境不支持原生 Node.js 流式响应" }, 500);
  }

  await session.transport.handlePostMessage(req, res);

  // 挂起 Promise，由 transport 内部接管并完成响应
  return new Promise(() => {});
});

export default router;

