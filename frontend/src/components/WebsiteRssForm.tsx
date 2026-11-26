import React, { useState, useEffect } from "react";
import { Save, RefreshCw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { WebsiteRssConfig, WebsiteRssCreate, WebsiteRssSelector, SelectorField, AuthCredential, FetchEngine, FetchEngineInfo } from "@/types/feed";
import { websiteRssApi, authCredentialApi } from "@/lib/feed-api";
import SelectorDebugger from "./SelectorDebugger";
import HeadersEditor from "./HeadersEditor";

interface Props {
  config: WebsiteRssConfig | null;
  onClose: () => void;
  onSave: () => void;
}

const defaultSelector = (): WebsiteRssSelector => ({
  selectorType: "css",
  container: "",
  title: { selector: "", extractType: "text" },
  content: { selector: "", extractType: "html" },
  link: { selector: "a", extractType: "attr", attrName: "href" },
});

export default function WebsiteRssForm({ config, onClose, onSave }: Props) {
  const isNew = !config;
  const [isSaving, setIsSaving] = useState(false);
  const [title, setTitle] = useState(config?.title ?? "");
  const [url, setUrl] = useState(config?.url ?? "");
  const [key, setKey] = useState(config?.key ?? "");
  const [rssDescription, setRssDescription] = useState(config?.rssDescription ?? "");
  const [fetchInterval, setFetchInterval] = useState(config?.fetchInterval ?? 60);
  const [fetchEngine, setFetchEngine] = useState<FetchEngine>(
    config?.fetchEngine ?? (config ? "auto" : "impit")
  );
  const [fallbackToDirect, setFallbackToDirect] = useState<boolean>(
    config?.fallbackToDirect ?? true
  );
  const [fetchEngines, setFetchEngines] = useState<FetchEngineInfo[]>([]);
  const [authCredentialId, setAuthCredentialId] = useState<number | undefined>(config?.authCredentialId);
  const [headers, setHeaders] = useState<Record<string, string>>(config?.headers ?? {});
  const [showHeaders, setShowHeaders] = useState<boolean>(() => !!(config?.headers && Object.keys(config.headers).length > 0));
  const [selector, setSelector] = useState<WebsiteRssSelector>(config?.selector ?? defaultSelector());
  const [credentials, setCredentials] = useState<AuthCredential[]>([]);
  const [debuggerOpen, setDebuggerOpen] = useState(false);
  const [favicon, setFavicon] = useState(config?.favicon ?? "");
  const [isFetchingMeta, setIsFetchingMeta] = useState(false);

  useEffect(() => {
    authCredentialApi.list()
      .then(setCredentials)
      .catch((err) => console.error("加载授权凭证失败", err));
    websiteRssApi.listFetchEngines()
      .then(setFetchEngines)
      .catch(() => {
        setFetchEngines([
          { id: "impit", name: "内置直连 (impit)", description: "默认直连", enabled: true, builtin: true },
          { id: "auto", name: "自动调度 (按集成服务优先级)", description: "按全局集成优先级依次尝试", enabled: true, builtin: true },
        ]);
      });
  }, []);

  useEffect(() => {
    if (config) {
      setTitle(config.title); setUrl(config.url); setKey(config.key);
      setRssDescription(config.rssDescription ?? ""); setFetchInterval(config.fetchInterval);
      setFetchEngine(config.fetchEngine ?? "auto");
      setFallbackToDirect(config.fallbackToDirect ?? true);
      setSelector(config.selector); setAuthCredentialId(config.authCredentialId);
      setHeaders(config.headers ?? {});
      setShowHeaders(!!(config.headers && Object.keys(config.headers).length > 0));
      setFavicon(config.favicon ?? "");
    }
  }, [config]);

  const handleFetchMeta = async () => {
    if (!url.trim()) return;
    setIsFetchingMeta(true);
    try {
      const res = await websiteRssApi.fetchMeta(url, fetchEngine);
      if (res.success && res.data) {
        if (res.data.title) setTitle(res.data.title);
        if (res.data.description) setRssDescription(res.data.description);
        if (res.data.favicon) setFavicon(res.data.favicon);
      }
    } catch (e) {
      alert(e instanceof Error ? e.message : "获取网站信息失败");
    } finally {
      setIsFetchingMeta(false);
    }
  };

  const updateSelector = (updates: Partial<WebsiteRssSelector>) => {
    setSelector((prev) => ({ ...prev, ...updates }));
  };

  const updateSelectorField = (field: keyof WebsiteRssSelector, updates: Partial<SelectorField>) => {
    setSelector((prev) => ({
      ...prev,
      [field]: { ...(prev[field] as SelectorField), ...updates },
    }));
  };

  const handleSave = async () => {
    if (!title.trim() || !url.trim()) return;
    setIsSaving(true);
    try {
      const data: WebsiteRssCreate = {
        key,
        title,
        url,
        selector,
        renderMode: fetchEngine === "impit" ? "static" : "rendered",
        fetchEngine,
        fallbackToDirect,
        fetchInterval,
        rssDescription,
        authCredentialId,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        favicon,
      };
      if (isNew) {
        await websiteRssApi.create(data);
      } else if (config) {
        await websiteRssApi.update(config.id, data);
      }
      onSave();
    } catch (e) {
      alert(e instanceof Error ? e.message : "保存失败");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={true}
      onClose={onClose}
      position="right"
      size="xl"
      title={isNew ? "新建网页监控" : `编辑 · ${config?.title}`}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" onClick={handleSave} disabled={isSaving} className="gap-1.5 min-w-16">
            {isSaving ? <RefreshCw size={13} className="animate-spin" /> : <Save size={13} />}
            保存
          </Button>
        </>
      }
      bodyClassName="p-6 space-y-5"
    >
      {/* 网站 URL */}
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <InputField label="网站 URL *" value={url} onChange={setUrl} placeholder="https://news.ycombinator.com" />
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleFetchMeta}
          disabled={isFetchingMeta || !url.trim()}
          className="h-9 mb-[1px] text-xs border-app-border bg-app-bg hover:bg-app-surface"
        >
          {isFetchingMeta ? (
            <RefreshCw size={13} className="animate-spin mr-1.5" />
          ) : (
            <Sparkles size={13} className="mr-1.5 text-accent-primary" />
          )}
          智能获取
        </Button>
      </div>

      {/* 网站名称 */}
      <InputField label="网站名称 *" value={title} onChange={setTitle} placeholder="例：Hacker News" />

      {/* 网站图标 URL */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-tx-secondary">网站图标 URL</label>
          {favicon && (
            <div className="flex items-center gap-1.5">
              <img
                src={favicon}
                className="w-4 h-4 rounded object-contain border border-app-border"
                alt="Favicon"
                onError={(e) => { e.currentTarget.style.display = "none"; }}
              />
              <button
                type="button"
                onClick={() => setFavicon("")}
                className="text-[10px] text-accent-danger hover:underline"
              >
                清除
              </button>
            </div>
          )}
        </div>
        <input
          value={favicon}
          onChange={(e) => setFavicon(e.target.value)}
          placeholder="https://example.com/favicon.ico"
          className="w-full px-3 py-2 text-sm rounded-lg border border-app-border bg-app-bg text-tx-primary placeholder:text-tx-tertiary focus:outline-none focus:ring-1 focus:ring-accent-primary"
        />
      </div>

      {/* Feed 描述 */}
      <InputField label="Feed 描述" value={rssDescription} onChange={setRssDescription} placeholder="该 Feed 的描述..." />
      <div className="grid grid-cols-2 gap-4">
        <NumberField label="刷新间隔（分钟）" value={fetchInterval} onChange={setFetchInterval} min={1} />
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-tx-secondary">授权凭证（可选）</label>
          <select
            value={authCredentialId ?? ""}
            onChange={(e) => setAuthCredentialId(e.target.value ? Number(e.target.value) : undefined)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-app-border bg-app-bg text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
          >
            <option value="">无</option>
            {credentials.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
      </div>

      {/* 抓取工具配置 */}
      <div className="space-y-2 p-3 rounded-lg border border-app-border bg-app-bg/50">
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-tx-secondary">抓取工具</label>
          <select
            value={fetchEngine}
            onChange={(e) => setFetchEngine(e.target.value as FetchEngine)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-app-border bg-app-bg text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
          >
            {(fetchEngines.length > 0
              ? fetchEngines
              : [
                  { id: "impit" as FetchEngine, name: "内置直连 (impit)", description: "", enabled: true, builtin: true },
                  { id: "auto" as FetchEngine, name: "自动调度 (按集成服务优先级)", description: "", enabled: true, builtin: true },
                ]
            )
              .filter((engine) => engine.enabled || engine.id === fetchEngine)
              .map((engine) => (
                <option key={engine.id} value={engine.id}>
                  {engine.name}{!engine.enabled ? "（未启用）" : ""}
                </option>
              ))}
          </select>
          {(() => {
            const currentEngineInfo = fetchEngines.find((e) => e.id === fetchEngine);
            if (currentEngineInfo && !currentEngineInfo.enabled) {
              return (
                <p className="text-[11px] text-amber-500">
                  当前绑定的抓取工具「{currentEngineInfo.name}」在集成服务中未启用，请重新启用或切换为其他工具。
                </p>
              );
            }
            if (currentEngineInfo?.description) {
              return <p className="text-[11px] text-tx-tertiary">{currentEngineInfo.description}</p>;
            }
            return null;
          })()}
        </div>

        {fetchEngine !== "impit" && fetchEngine !== "auto" && (
          <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={fallbackToDirect}
              onChange={(e) => setFallbackToDirect(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-app-border text-accent-primary focus:ring-accent-primary"
            />
            <span className="text-xs text-tx-secondary">
              指定工具不可用时尝试内置直连 (impit) 兜底（仅兜底解析出有效条目时生效）
            </span>
          </label>
        )}
      </div>

      {/* 自定义请求头（任务专属覆盖） */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-tx-secondary">
            自定义请求头（任务专属覆盖）
          </label>
          <button
            type="button"
            onClick={() => setShowHeaders(!showHeaders)}
            className="text-xs text-accent-primary hover:underline"
          >
            {showHeaders ? "收起" : (Object.keys(headers).length > 0 ? `已配置 (${Object.keys(headers).length})` : "展开配置")}
          </button>
        </div>
        {showHeaders && (
          <div className="p-3 rounded-lg border border-app-border bg-app-bg/50 space-y-2">
            <p className="text-[11px] text-tx-tertiary">
              为当前任务单独配置请求头（例如 Referer, User-Agent, X-Requested-With 等）。若与授权凭证冲突，以此处为准。
            </p>
            <HeadersEditor headers={headers} onChange={setHeaders} />
          </div>
        )}
      </div>

      <div className="border-t border-app-border pt-4">
        <div className="flex items-center justify-between mb-3">
          <h4 className="text-xs font-semibold text-tx-primary">解析规则配置</h4>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setDebuggerOpen(true)}
            className="text-[11px] text-accent-primary border-accent-primary/20 hover:bg-accent-primary/10"
          >
            在线调试选择器
          </Button>
        </div>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-tx-secondary">解析方式</label>
            <select
              value={selector.selectorType || "css"}
              onChange={(e) => updateSelector({ selectorType: e.target.value as "css" | "xpath" })}
              className="w-full px-3 py-2 text-sm rounded-lg border border-app-border bg-app-bg text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
            >
              <option value="css">CSS 选择器</option>
              <option value="xpath">XPath 表达式</option>
            </select>
          </div>

          <InputField
            label={selector.selectorType === "xpath" ? "列表容器（XPath）" : "列表容器（container）"}
            value={selector.container}
            onChange={(v) => updateSelector({ container: v })}
            placeholder={selector.selectorType === "xpath" ? "例: //ul/li" : ".article-list li"}
          />

          <SelectorFieldEditor
            label="标题" field={selector.title}
            selectorType={selector.selectorType || "css"}
            onChange={(updates) => updateSelectorField("title", updates)}
          />
          <SelectorFieldEditor
            label="链接（可选）" field={selector.link ?? { selector: "a", extractType: "attr", attrName: "href" }}
            selectorType={selector.selectorType || "css"}
            onChange={(updates) => updateSelectorField("link", updates)}
          />
          <SelectorFieldEditor
            label="发布时间（可选）" field={selector.date ?? { selector: "", extractType: "text" }}
            selectorType={selector.selectorType || "css"}
            onChange={(updates) => updateSelectorField("date", updates)}
          />
          <SelectorFieldEditor
            label="内容" field={selector.content}
            selectorType={selector.selectorType || "css"}
            onChange={(updates) => updateSelectorField("content", updates)}
          />
        </div>
      </div>

      {/* Selector Debugger Overlay */}
      {debuggerOpen && (
        <Dialog
          isOpen={true}
          onClose={() => setDebuggerOpen(false)}
          size="full"
          className="z-[80]"
          bodyClassName="flex flex-col bg-app-bg"
        >
          <SelectorDebugger
            initialUrl={url}
            initialSelector={selector}
            initialAuthId={authCredentialId}
            initialHeaders={headers}
            initialFetchEngine={fetchEngine}
            initialFallbackToDirect={fallbackToDirect}
            onApply={(newSelector, newAuthId, newHeaders, newFetchEngine, newFallbackToDirect) => {
              setSelector(newSelector);
              setAuthCredentialId(newAuthId);
              if (newHeaders !== undefined) {
                setHeaders(newHeaders);
                if (Object.keys(newHeaders).length > 0) {
                  setShowHeaders(true);
                }
              }
              if (newFetchEngine !== undefined) {
                setFetchEngine(newFetchEngine);
              }
              if (newFallbackToDirect !== undefined) {
                setFallbackToDirect(newFallbackToDirect);
              }
            }}
            onClose={() => setDebuggerOpen(false)}
          />
        </Dialog>
      )}
    </Dialog>
  );
}

function InputField({ label, value, onChange, placeholder }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string;
}) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium text-tx-secondary">{label}</label>
      <input
        value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        className="w-full px-3 py-2 text-sm rounded-lg border border-app-border bg-app-bg text-tx-primary placeholder:text-tx-tertiary focus:outline-none focus:ring-1 focus:ring-accent-primary"
      />
    </div>
  );
}

function NumberField({ label, value, onChange, min }: {
  label: string; value: number; onChange: (v: number) => void; min?: number;
}) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium text-tx-secondary">{label}</label>
      <input
        type="number" value={value} onChange={(e) => onChange(Number(e.target.value))} min={min}
        className="w-full px-3 py-2 text-sm rounded-lg border border-app-border bg-app-bg text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
      />
    </div>
  );
}

function SelectorFieldEditor({ label, field, selectorType, onChange }: {
  label: string; field: SelectorField; selectorType: "css" | "xpath"; onChange: (updates: Partial<SelectorField>) => void;
}) {
  const [showRegex, setShowRegex] = useState(!!field.regexPattern);

  return (
    <div className="space-y-2 p-3 rounded-lg border border-app-border bg-app-bg/50">
      <div className="flex items-center justify-between">
        <p className="text-[11px] font-medium text-tx-tertiary uppercase tracking-wider">{label}</p>
        <button
          type="button"
          onClick={() => setShowRegex(!showRegex)}
          className={`text-[10px] px-1.5 py-0.5 rounded border transition-colors ${
            showRegex
              ? "bg-accent-primary/10 text-accent-primary border-accent-primary/20"
              : "text-tx-tertiary border-app-border hover:bg-app-hover"
          }`}
        >
          {showRegex ? "收起正则" : "正则过滤"}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="text-[10px] text-tx-tertiary">
            {selectorType === "xpath" ? "XPath 表达式" : "CSS 选择器"}
          </label>
          <input
            value={field.selector} onChange={(e) => onChange({ selector: e.target.value })}
            placeholder={selectorType === "xpath" ? "./h2/a" : ".item-title"}
            className="w-full px-2 py-1 text-xs font-mono rounded border border-app-border bg-app-surface text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
          />
        </div>
        <div>
          <label className="text-[10px] text-tx-tertiary">提取类型</label>
          <select
            value={field.extractType} onChange={(e) => onChange({ extractType: e.target.value as SelectorField["extractType"] })}
            className="w-full px-2 py-1 text-xs rounded border border-app-border bg-app-surface text-tx-primary focus:outline-none"
          >
            <option value="text">文本</option>
            <option value="attr">属性</option>
            <option value="html">HTML</option>
          </select>
        </div>
      </div>
      {field.extractType === "attr" && (
        <div>
          <label className="text-[10px] text-tx-tertiary">属性名</label>
          <input
            value={field.attrName ?? ""} onChange={(e) => onChange({ attrName: e.target.value })}
            placeholder="href"
            className="w-full px-2 py-1 text-xs rounded border border-app-border bg-app-surface text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
          />
        </div>
      )}

      {showRegex && (
        <div className="space-y-2 border-t border-app-border/40 pt-2 mt-1">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] text-tx-tertiary">正则匹配模式 (Pattern)</label>
              <input
                value={field.regexPattern ?? ""}
                onChange={(e) => onChange({ regexPattern: e.target.value || undefined })}
                placeholder="例: (\\d+)分钟前"
                className="w-full px-2 py-1 text-xs font-mono rounded border border-app-border bg-app-surface text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
              />
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="text-[10px] text-tx-tertiary">修饰符</label>
                <input
                  value={field.regexFlags ?? ""}
                  onChange={(e) => onChange({ regexFlags: e.target.value || undefined })}
                  placeholder="g, i"
                  className="w-full px-1.5 py-1 text-xs font-mono rounded border border-app-border bg-app-surface text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
                />
              </div>
              <div>
                <label className="text-[10px] text-tx-tertiary">捕获组</label>
                <input
                  type="number"
                  value={field.regexGroup ?? ""}
                  onChange={(e) => onChange({ regexGroup: e.target.value ? Number(e.target.value) : undefined })}
                  placeholder="1"
                  min={0}
                  className="w-full px-1.5 py-1 text-xs rounded border border-app-border bg-app-surface text-tx-primary focus:outline-none focus:ring-1 focus:ring-accent-primary"
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
