import React, { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Key,
  Plus,
  Trash2,
  Copy,
  Check,
  Cpu,
  Terminal,
  ShieldAlert,
  Sparkles,
  ExternalLink,
  PackageCheck,
  Loader2,
  Info,
  Clock,
  Calendar,
} from "lucide-react";
import { api, ApiTokenItem } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn, copyToClipboard } from "@/lib/utils";
import { useApp } from "@/store/AppContext";

export default function McpSettingsPanel() {
  const { state } = useApp();
  const isAdmin = state.user?.role === "admin" || state.user?.username === "admin";

  const [tokens, setTokens] = useState<ApiTokenItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [enableNpm, setEnableNpm] = useState(false);
  const [updatingNpm, setUpdatingNpm] = useState(false);
  const [enableDynamicRoutes, setEnableDynamicRoutes] = useState(false);
  const [updatingDynamicRoutes, setUpdatingDynamicRoutes] = useState(false);

  // 创建 Token 弹窗
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [expiresDays, setExpiresDays] = useState<number>(0);
  const [creating, setCreating] = useState(false);

  // 展示新生成 Token 弹窗
  const [newlyCreatedToken, setNewlyCreatedToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);

  // 删除确认
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const serverUrl = window.location.origin;
  const sseEndpoint = `${serverUrl}/api/mcp/sse`;

  const fetchTokens = async () => {
    try {
      const data = await api.getApiTokens();
      setTokens(data);
    } catch (err) {
      console.error("加载 API Tokens 失败", err);
    } finally {
      setLoading(false);
    }
  };

  const fetchMcpSettings = async () => {
    try {
      const res = await api.getMcpSettings();
      setEnableNpm(res.mcp_enable_npm_install);
      setEnableDynamicRoutes(res.mcp_enable_dynamic_routes);
    } catch (err) {
      console.error("加载 MCP 设置失败", err);
    }
  };

  useEffect(() => {
    fetchTokens();
    fetchMcpSettings();
  }, []);

  const handleCopy = async (text: string, key: string) => {
    const success = await copyToClipboard(text);
    if (success) {
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } else {
      if (key === "new-token" && tokenInputRef.current) {
        tokenInputRef.current.focus();
        tokenInputRef.current.select();
      }
      alert("自动复制失败，请手动按 Ctrl+C / Cmd+C 复制");
    }
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenName.trim()) return;

    setCreating(true);
    try {
      const res = await api.createApiToken({
        name: tokenName.trim(),
        expiresDays: expiresDays > 0 ? expiresDays : undefined,
      });
      setNewlyCreatedToken(res.token);
      setShowCreateModal(false);
      setTokenName("");
      setExpiresDays(0);
      fetchTokens();
    } catch (err) {
      alert(err instanceof Error ? err.message : "创建令牌失败");
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteToken = async (id: string) => {
    if (!confirm("确定要吊销该 API 令牌吗？吊销后使用此令牌的 AI 客户端将立即失去访问权限。")) return;
    setDeletingId(id);
    try {
      await api.deleteApiToken(id);
      setTokens((prev) => prev.filter((t) => t.id !== id));
    } catch (err) {
      alert(err instanceof Error ? err.message : "删除令牌失败");
    } finally {
      setDeletingId(null);
    }
  };

  const handleToggleNpm = async () => {
    if (!isAdmin) return;
    const nextVal = !enableNpm;
    setUpdatingNpm(true);
    try {
      const res = await api.updateMcpSettings({ mcp_enable_npm_install: nextVal });
      setEnableNpm(res.mcp_enable_npm_install);
    } catch (err) {
      alert(err instanceof Error ? err.message : "更新设置失败");
    } finally {
      setUpdatingNpm(false);
    }
  };

  const handleToggleDynamicRoutes = async () => {
    if (!isAdmin) return;
    const nextVal = !enableDynamicRoutes;
    setUpdatingDynamicRoutes(true);
    try {
      const res = await api.updateMcpSettings({ mcp_enable_dynamic_routes: nextVal });
      setEnableDynamicRoutes(res.mcp_enable_dynamic_routes);
    } catch (err) {
      alert(err instanceof Error ? err.message : "更新设置失败");
    } finally {
      setUpdatingDynamicRoutes(false);
    }
  };

  // 生成客户端配置文件片段
  const claudeConfigJson = JSON.stringify(
    {
      mcpServers: {
        feedhub: {
          url: sseEndpoint,
          headers: {
            Authorization: `Bearer ${newlyCreatedToken || "YOUR_API_TOKEN"}`,
          },
        },
      },
    },
    null,
    2
  );

  const cursorConfigJson = JSON.stringify(
    {
      mcpServers: {
        feedhub: {
          url: sseEndpoint,
          headers: {
            Authorization: `Bearer ${newlyCreatedToken || "YOUR_API_TOKEN"}`,
          },
        },
      },
    },
    null,
    2
  );

  return (
    <div className="space-y-8 max-w-4xl pb-10">
      {/* 头部介绍 */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="p-2 rounded-xl bg-accent-primary/10 text-accent-primary">
            <Cpu className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-tx-primary flex items-center gap-2">
              API 密钥与 MCP (Model Context Protocol) 服务
              <span className="px-2 py-0.5 text-[11px] font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 rounded-full">
                HTTP SSE 已就绪
              </span>
            </h2>
            <p className="text-xs text-tx-secondary mt-0.5">
              连接 Cursor、Claude Desktop 或其他外部 AI 助手，让 AI 一句话自主分析网页、调试选择器或动态路由脚本并自动创建 FeedHub RSS 订阅。
            </p>
          </div>
        </div>
      </div>

      {/* 1. API 令牌管理 */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-tx-primary flex items-center gap-1.5">
              <Key className="w-4 h-4 text-accent-primary" />
              个人访问令牌 (Personal Access Tokens)
            </h3>
            <p className="text-xs text-tx-tertiary">
              令牌严格绑定当前用户账号，外部 AI 通过此令牌执行的操作将按当前用户权限进行数据隔离。
            </p>
          </div>
          <Button
            size="sm"
            onClick={() => setShowCreateModal(true)}
            className="flex items-center gap-1.5 bg-accent-primary text-white hover:bg-accent-primary/90"
          >
            <Plus className="w-4 h-4" />
            生成新密钥
          </Button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center p-8 bg-app-card border border-app-border rounded-xl">
            <Loader2 className="w-5 h-5 animate-spin text-tx-tertiary" />
          </div>
        ) : tokens.length === 0 ? (
          <div className="text-center p-8 bg-app-card border border-app-border border-dashed rounded-xl space-y-2">
            <Key className="w-8 h-8 text-tx-tertiary mx-auto opacity-50" />
            <p className="text-sm text-tx-secondary">暂未创建 API 令牌</p>
            <p className="text-xs text-tx-tertiary">
              点击上方“生成新密钥”按钮，即可创建用于连接 Claude Desktop 或 Cursor 的凭据。
            </p>
          </div>
        ) : (
          <div className="grid gap-3">
            {tokens.map((token) => (
              <div
                key={token.id}
                className="flex items-center justify-between p-3.5 bg-app-card border border-app-border rounded-xl hover:border-app-border/80 transition-all"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-tx-primary">{token.name}</span>
                    <span className="font-mono text-xs px-2 py-0.5 bg-app-bg text-tx-secondary rounded border border-app-border">
                      {token.tokenPrefix}
                    </span>
                  </div>
                  <div className="flex items-center gap-4 text-[11px] text-tx-tertiary">
                    <span className="flex items-center gap-1">
                      <Calendar className="w-3 h-3" />
                      创建于: {new Date(token.createdAt).toLocaleDateString()}
                    </span>
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      最近调用: {token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString() : "从未调用"}
                    </span>
                    {token.expiresAt && (
                      <span className="text-amber-500">
                        到期时间: {new Date(token.expiresAt).toLocaleDateString()}
                      </span>
                    )}
                  </div>
                </div>

                <Button
                  variant="ghost"
                  size="sm"
                  disabled={deletingId === token.id}
                  onClick={() => handleDeleteToken(token.id)}
                  className="text-red-500 hover:text-red-600 hover:bg-red-500/10"
                >
                  {deletingId === token.id ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Trash2 className="w-4 h-4" />
                  )}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. MCP 服务端配置与接入指南 */}
      <div className="space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-tx-primary flex items-center gap-1.5">
            <Terminal className="w-4 h-4 text-emerald-500" />
            快速配置外部 AI 客户端 (Cursor / Claude Desktop)
          </h3>
          <p className="text-xs text-tx-tertiary">
            FeedHub MCP 采用官方标准的 Streamable SSE HTTP 协议，将下方配置填入你的 AI 客户端配置文件即可完成接入。
          </p>
        </div>

        {/* SSE 端点展示 */}
        <div className="p-3.5 bg-app-card border border-app-border rounded-xl flex items-center justify-between gap-4">
          <div className="space-y-0.5 min-w-0">
            <span className="text-xs font-semibold text-tx-primary">MCP SSE 接入地址 (HTTP Endpoint)</span>
            <div className="font-mono text-xs text-tx-secondary truncate select-all">{sseEndpoint}</div>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => handleCopy(sseEndpoint, "sse-url")}
            className="shrink-0 flex items-center gap-1.5"
          >
            {copiedKey === "sse-url" ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedKey === "sse-url" ? "已复制" : "复制 URL"}
          </Button>
        </div>

        {/* 客户端配置 JSON 片段 */}
        <div className="p-4 bg-app-card border border-app-border rounded-xl space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-tx-primary flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-amber-500" />
              Claude Desktop / Cursor 配置文件内容
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => handleCopy(claudeConfigJson, "config-json")}
              className="flex items-center gap-1.5 text-xs h-7"
            >
              {copiedKey === "config-json" ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              {copiedKey === "config-json" ? "已复制配置" : "复制完整 JSON"}
            </Button>
          </div>
          <pre className="p-3 bg-app-bg border border-app-border rounded-lg font-mono text-xs text-tx-secondary overflow-x-auto">
            {claudeConfigJson}
          </pre>
          <div className="text-[11px] text-tx-tertiary space-y-1">
            <p>💡 配置文件路径说明：</p>
            <p className="font-mono text-[10px] text-tx-secondary">
              • Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json
            </p>
            <p className="font-mono text-[10px] text-tx-secondary">
              • Cursor: 项目根目录下 .cursor/mcp.json 或 Settings → Features → MCP
            </p>
          </div>
        </div>

        {/* AI 对话指令推荐 */}
        <div className="p-4 bg-app-card border border-app-border rounded-xl space-y-2.5">
          <span className="text-xs font-semibold text-tx-primary flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-accent-primary" />
            AI 对话实战体验示例
          </span>
          <p className="text-xs text-tx-secondary leading-relaxed">
            配置完成后，您可以直接在 Claude Desktop 或 Cursor 聊天框中对 AI 发送如下指令：
          </p>
          <div className="space-y-1.5 font-mono text-xs">
            <div className="p-2 bg-app-bg border border-app-border rounded text-tx-secondary">
              💬 "帮我把 https://news.ycombinator.com 做成 RSS 订阅源，名称叫 Hacker News"
            </div>
            <div className="p-2 bg-app-bg border border-app-border rounded text-tx-secondary">
              💬 "查询我现有的订阅源列表，并检查是否有抓取失败的"
            </div>
            <div className="p-2 bg-app-bg border border-app-border rounded text-tx-secondary">
              💬 "创建一个动态路由 /github/releases/:owner/:repo，编写抓取 Release 列表的脚本并调试运行"
            </div>
          </div>
        </div>
      </div>

      {/* 3. 系统权限与安全控制 (管理员可见) */}
      <div className="space-y-4 pt-4 border-t border-app-border">
        <div>
          <h3 className="text-sm font-semibold text-tx-primary flex items-center gap-1.5">
            <ShieldAlert className="w-4 h-4 text-amber-500" />
            安全与权限控制
          </h3>
          <p className="text-xs text-tx-tertiary">
            控制外部 AI 客户端通过 MCP 可以调用的高级敏感系统能力。
          </p>
        </div>

        <div className="p-4 bg-app-card border border-app-border rounded-xl flex items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-tx-primary">允许通过 MCP 安装 NPM 依赖包</span>
              <span
                className={cn(
                  "px-2 py-0.5 text-[10px] font-semibold rounded-full border",
                  enableNpm
                    ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
                    : "bg-tx-tertiary/10 text-tx-tertiary border-tx-tertiary/20"
                )}
              >
                {enableNpm ? "已开启" : "已拦截/关闭"}
              </span>
            </div>
            <p className="text-xs text-tx-secondary leading-relaxed">
              开启后，外部 AI 助手可在需要高级解析库（如特定语言分词或解密包）时自主触发 NPM 包的安装。默认保持关闭以确保宿主系统安全。
            </p>
            {!isAdmin && (
              <p className="text-[11px] text-amber-500">仅管理员有权切换此系统配置。</p>
            )}
          </div>

          <button
            disabled={!isAdmin || updatingNpm}
            onClick={handleToggleNpm}
            className={cn(
              "relative inline-flex h-6 w-11 items-center rounded-full transition-colors shrink-0",
              enableNpm ? "bg-accent-primary" : "bg-app-border",
              (!isAdmin || updatingNpm) && "opacity-50 cursor-not-allowed"
            )}
          >
            <span
              className={cn(
                "inline-block h-4 w-4 transform rounded-full bg-white transition-transform",
                enableNpm ? "translate-x-6" : "translate-x-1"
              )}
            />
          </button>
        </div>

        <div className="p-4 bg-app-card border border-app-border rounded-xl flex items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-tx-primary">允许通过 MCP 管控动态路由</span>
              <span
                className={cn(
                  "px-2 py-0.5 text-[10px] font-semibold rounded-full border",
                  enableDynamicRoutes
                    ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
                    : "bg-tx-tertiary/10 text-tx-tertiary border-tx-tertiary/20"
                )}
              >
                {enableDynamicRoutes ? "已开启" : "已拦截/关闭"}
              </span>
            </div>
            <p className="text-xs text-tx-secondary leading-relaxed">
              开启后，仅管理员账号可通过 MCP 查看、创建、更新动态路由、读写脚本文件并调试运行（不包含删除路由与局部安装依赖）。默认保持关闭以确保宿主系统安全。
            </p>
            {!isAdmin && (
              <p className="text-[11px] text-amber-500">仅管理员有权切换此系统配置。</p>
            )}
          </div>

          <button
            disabled={!isAdmin || updatingDynamicRoutes}
            onClick={handleToggleDynamicRoutes}
            className={cn(
              "relative inline-flex h-6 w-11 items-center rounded-full transition-colors shrink-0",
              enableDynamicRoutes ? "bg-accent-primary" : "bg-app-border",
              (!isAdmin || updatingDynamicRoutes) && "opacity-50 cursor-not-allowed"
            )}
          >
            <span
              className={cn(
                "inline-block h-4 w-4 transform rounded-full bg-white transition-transform",
                enableDynamicRoutes ? "translate-x-6" : "translate-x-1"
              )}
            />
          </button>
        </div>
      </div>

      {/* 创建 Token 模态框 */}
      {showCreateModal && (
        <Dialog
          isOpen={true}
          onClose={() => setShowCreateModal(false)}
          title="生成新的 API 密钥"
          size="md"
        >
          <form onSubmit={handleCreateToken} className="space-y-4 p-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-tx-secondary">令牌名称 / 用途备注</label>
              <input
                type="text"
                required
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                placeholder="例如：Cursor IDE / Claude Desktop"
                className="w-full px-3 py-2 text-sm bg-app-bg border border-app-border rounded-lg text-tx-primary focus:outline-none focus:border-accent-primary"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-tx-secondary">有效期设置</label>
              <select
                value={expiresDays}
                onChange={(e) => setExpiresDays(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm bg-app-bg border border-app-border rounded-lg text-tx-primary focus:outline-none focus:border-accent-primary"
              >
                <option value={0}>永久有效 (推荐给个人客户端)</option>
                <option value={30}>30 天</option>
                <option value={90}>90 天</option>
                <option value={365}>1 年</option>
              </select>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setShowCreateModal(false)}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={creating || !tokenName.trim()}
                className="bg-accent-primary text-white hover:bg-accent-primary/90"
              >
                {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : "立即生成"}
              </Button>
            </div>
          </form>
        </Dialog>
      )}

      {/* 展示新生成 Token 弹窗 (仅显示一次) */}
      {newlyCreatedToken && (
        <Dialog
          isOpen={true}
          onClose={() => setNewlyCreatedToken(null)}
          title="🎉 密钥生成成功"
          size="md"
        >
          <div className="p-4 space-y-4">
            <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
              <Info className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                请立即复制并妥善保管此密钥！出于安全考虑，该密钥<strong>仅在此处完整展示一次</strong>，关闭窗口后将无法再次查看。
              </span>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-tx-secondary">生成的完整令牌</label>
              <div className="flex items-center gap-2">
                <input
                  ref={tokenInputRef}
                  type="text"
                  readOnly
                  value={newlyCreatedToken}
                  onClick={(e) => e.currentTarget.select()}
                  className="w-full px-3 py-2 text-xs font-mono bg-app-bg border border-app-border rounded-lg text-tx-primary select-all"
                />
                <Button
                  type="button"
                  size="sm"
                  onClick={() => handleCopy(newlyCreatedToken, "new-token")}
                  className="shrink-0 flex items-center gap-1.5 bg-accent-primary text-white"
                >
                  {copiedKey === "new-token" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === "new-token" ? "已复制" : "复制"}
                </Button>
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <Button size="sm" onClick={() => setNewlyCreatedToken(null)}>
                我已妥善保存，关闭窗口
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}

