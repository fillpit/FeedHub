import { Hono } from "hono";
import { getDb } from "../db/schema";
import {
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from "../services/api-token";

const router = new Hono<{
  Variables: {
    user?: { id: string; username: string; role: string };
  };
}>();

// 辅助函数：获取当前登录用户
function getCurrentUser(c: import("hono").Context) {
  const user = c.get("user") as { id: string; username: string; role: string } | undefined;
  if (user) return user;

  const userId = c.req.header("X-User-Id");
  const userRole = c.req.header("X-User-Role") || "user";
  if (userId) {
    return { id: userId, username: "", role: userRole };
  }
  return null;
}

// 获取当前用户的 API 令牌列表
router.get("/", (c) => {
  const user = getCurrentUser(c);
  if (!user) return c.json({ error: "未授权" }, 401);

  const isAdmin = user.role === "admin";
  const tokens = listApiTokens(user.id, isAdmin);
  return c.json(tokens);
});

// 创建新 API 令牌
router.post("/", async (c) => {
  const user = getCurrentUser(c);
  if (!user) return c.json({ error: "未授权" }, 401);

  const body = await c.req.json<{ name?: string; expiresDays?: number }>();
  const name = body.name?.trim() || "外部 MCP 客户端";
  const { token, record } = createApiToken(user.id, name, body.expiresDays);

  return c.json(
    {
      success: true,
      token, // 仅在创建时返回一次明文令牌
      record,
    },
    201
  );
});

// 吊销/删除 API 令牌
router.delete("/:id", (c) => {
  const user = getCurrentUser(c);
  if (!user) return c.json({ error: "未授权" }, 401);

  const id = c.req.param("id");
  const isAdmin = user.role === "admin";
  const success = revokeApiToken(id, user.id, isAdmin);
  if (!success) {
    return c.json({ error: "令牌不存在或无权删除" }, 404);
  }
  return c.json({ success: true });
});

function readMcpSettings(db: ReturnType<typeof getDb>) {
  const rows = db
    .prepare("SELECT key, value FROM system_settings WHERE key IN ('mcp_enable_npm_install', 'mcp_enable_dynamic_routes')")
    .all() as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    mcp_enable_npm_install: map.get("mcp_enable_npm_install") === "1",
    mcp_enable_dynamic_routes: map.get("mcp_enable_dynamic_routes") === "1",
  };
}

// 获取 MCP 全局系统配置 (如是否允许 npm 安装、是否允许动态路由管控)
router.get("/mcp-settings", (c) => {
  const db = getDb();
  return c.json(readMcpSettings(db));
});

// 更新 MCP 全局系统配置 (仅管理员)
router.put("/mcp-settings", async (c) => {
  const user = getCurrentUser(c);
  if (!user || user.role !== "admin") {
    return c.json({ error: "仅管理员可修改 MCP 全局配置" }, 403);
  }

  const body = await c.req.json<{
    mcp_enable_npm_install?: boolean;
    mcp_enable_dynamic_routes?: boolean;
  }>();
  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO system_settings (key, value, updatedAt)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt
  `);

  db.transaction(() => {
    if (body.mcp_enable_npm_install !== undefined) {
      upsert.run("mcp_enable_npm_install", body.mcp_enable_npm_install ? "1" : "0");
    }
    if (body.mcp_enable_dynamic_routes !== undefined) {
      upsert.run("mcp_enable_dynamic_routes", body.mcp_enable_dynamic_routes ? "1" : "0");
    }
  })();

  return c.json({
    success: true,
    ...readMcpSettings(db),
  });
});

export default router;

