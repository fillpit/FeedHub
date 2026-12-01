import React, { useState, useEffect } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";

interface FlareSolverrSwitchProps {
  readonly enabled: boolean;
  readonly isSaving: boolean;
  readonly onToggle: () => void;
}

interface FlareSolverrInputsProps {
  readonly url: string;
  readonly timeoutMs: string;
  readonly testLoading: boolean;
  readonly onUrlChange: (val: string) => void;
  readonly onTimeoutChange: (val: string) => void;
  readonly onTest: () => void;
}

interface TestResultData {
  readonly success: boolean;
  readonly message: string;
}

interface FlareSolverrTestResultProps {
  readonly result: TestResultData | null;
}

interface FlareSolverrSaveActionsProps {
  readonly isSaving: boolean;
  readonly saveSuccess: boolean;
  readonly saveError: string | null;
  readonly onSave: () => void;
}

interface FlareSolverrConfigProps {
  readonly onStateChange: () => void;
}

const DEFAULT_FLARESOLVERR_URL = "http://127.0.0.1:8191";
const DEFAULT_FLARESOLVERR_TIMEOUT_MS = "60000";

function normalizeTimeoutMs(raw: string): string {
  const parsed = parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? String(parsed) : DEFAULT_FLARESOLVERR_TIMEOUT_MS;
}

const FlareSolverrSwitch: React.FC<FlareSolverrSwitchProps> = ({ enabled, isSaving, onToggle }) => (
  <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-4 rounded-xl bg-app-bg border border-app-border gap-4 shadow-sm">
    <div className="space-y-0.5">
      <span className="text-xs font-bold text-tx-primary">激活 FlareSolverr 人机验证求解通道</span>
      <p className="text-[11px] text-tx-tertiary leading-relaxed">
        开启后仅对在网页监控中单独指定使用 FlareSolverr 的任务生效（不参与全局自动调度），通过真实浏览器绕过 Cloudflare 等人机验证。
      </p>
    </div>
    <button
      onClick={onToggle}
      disabled={isSaving}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-300 ease-in-out focus:outline-none shadow-inner",
        enabled ? "bg-orange-500" : "bg-app-hover"
      )}
    >
      <span
        className={cn(
          "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-lg ring-0 transition duration-300 ease-in-out",
          enabled ? "translate-x-5" : "translate-x-0"
        )}
      />
    </button>
  </div>
);

const FlareSolverrInputs: React.FC<FlareSolverrInputsProps> = ({
  url,
  timeoutMs,
  testLoading,
  onUrlChange,
  onTimeoutChange,
  onTest,
}) => (
  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
    <div className="space-y-2 md:col-span-2">
      <label className="text-xs font-bold text-tx-secondary uppercase tracking-wider ml-1">
        FlareSolverr 服务端点
      </label>
      <div className="flex gap-2">
        <input
          type="text"
          value={url}
          onChange={(e) => onUrlChange(e.target.value)}
          className="w-full px-4 py-3 bg-app-bg border border-app-border rounded-xl text-xs text-tx-primary outline-none focus:ring-2 focus:ring-orange-500/20 focus:border-orange-500 transition-all font-mono"
          placeholder={DEFAULT_FLARESOLVERR_URL}
        />
        <button
          onClick={onTest}
          disabled={testLoading}
          className="px-4 py-3 bg-app-surface hover:bg-app-hover border border-app-border rounded-xl text-xs font-bold text-tx-secondary hover:text-tx-primary transition-all disabled:opacity-50 shadow-sm shrink-0"
        >
          {testLoading ? "握手中..." : "物理连接测试"}
        </button>
      </div>
    </div>

    <div className="space-y-2">
      <label className="text-xs font-bold text-tx-secondary uppercase tracking-wider ml-1">
        求解最大超时（毫秒）
      </label>
      <input
        type="number"
        min={1000}
        step={1000}
        value={timeoutMs}
        onChange={(e) => onTimeoutChange(e.target.value)}
        className="w-full px-4 py-3 bg-app-bg border border-app-border rounded-xl text-xs text-tx-primary outline-none focus:ring-2 focus:ring-orange-500/20 focus:border-orange-500 transition-all font-mono"
        placeholder={DEFAULT_FLARESOLVERR_TIMEOUT_MS}
      />
    </div>
  </div>
);

const FlareSolverrTestResult: React.FC<FlareSolverrTestResultProps> = ({ result }) => {
  if (!result) return null;
  return (
    <div
      className={cn(
        "p-4 rounded-xl text-xs leading-relaxed border transition-all duration-300 animate-in zoom-in-95",
        result.success
          ? "bg-emerald-500/5 text-emerald-500 border-emerald-500/10"
          : "bg-rose-500/5 text-rose-500 border-rose-500/10"
      )}
    >
      <div className="font-bold flex items-center gap-1.5 mb-1">
        <span
          className={cn(
            "w-1.5 h-1.5 rounded-full animate-pulse",
            result.success ? "bg-emerald-500" : "bg-rose-500"
          )}
        />
        {result.success ? "FlareSolverr 握手成功" : "FlareSolverr 握手失败"}
      </div>
      <span className="text-[11px] opacity-90">{result.message}</span>
    </div>
  );
};

const FlareSolverrSaveActions: React.FC<FlareSolverrSaveActionsProps> = ({
  isSaving,
  saveSuccess,
  saveError,
  onSave,
}) => (
  <div className="flex items-center gap-3 pt-1">
    <button
      onClick={onSave}
      disabled={isSaving}
      className="px-6 py-2.5 bg-orange-500 hover:bg-orange-600 text-white rounded-xl text-xs font-bold transition-all disabled:opacity-50 shadow-lg shadow-orange-500/10"
    >
      {isSaving ? "热更中..." : "保存 FlareSolverr 配置"}
    </button>
    {saveSuccess && (
      <span className="text-xs text-emerald-500 font-bold animate-pulse">
        FlareSolverr 配置已保存！
      </span>
    )}
    {saveError && (
      <span className="text-xs text-rose-500 font-bold">
        保存失败: {saveError}
      </span>
    )}
  </div>
);

export const FlareSolverrConfig: React.FC<FlareSolverrConfigProps> = ({ onStateChange }) => {
  const [enabled, setEnabled] = useState(false);
  const [flaresolverrUrl, setFlaresolverrUrl] = useState(DEFAULT_FLARESOLVERR_URL);
  const [timeoutMs, setTimeoutMs] = useState(DEFAULT_FLARESOLVERR_TIMEOUT_MS);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [testResult, setTestResult] = useState<TestResultData | null>(null);
  const [testLoading, setTestLoading] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setIsLoading(true);
    api.getSiteSettings()
      .then((data) => {
        setEnabled(data.flaresolverr_enabled === "1");
        setFlaresolverrUrl(data.flaresolverr_url || DEFAULT_FLARESOLVERR_URL);
        setTimeoutMs(data.flaresolverr_timeout_ms || DEFAULT_FLARESOLVERR_TIMEOUT_MS);
      })
      .catch((err) => {
        console.error("Failed to load FlareSolverr settings", err);
      })
      .finally(() => {
        setIsLoading(false);
      });
  }, []);

  const handleSave = async (nextEnabled: boolean) => {
    setIsSaving(true);
    setSaveSuccess(false);
    setSaveError(null);
    const normalizedTimeout = normalizeTimeoutMs(timeoutMs);
    setTimeoutMs(normalizedTimeout);
    try {
      await api.updateSiteSettings({
        flaresolverr_enabled: nextEnabled ? "1" : "0",
        flaresolverr_url: flaresolverrUrl.trim() || DEFAULT_FLARESOLVERR_URL,
        flaresolverr_timeout_ms: normalizedTimeout,
      });
      setEnabled(nextEnabled);
      setSaveSuccess(true);
      onStateChange();
      setTimeout(() => setSaveSuccess(false), 3000);
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    setTestLoading(true);
    setTestResult(null);
    try {
      const res = await api.testFlareSolverrConnection({
        flaresolverr_url: flaresolverrUrl,
      });
      setTestResult(res);
    } catch (err: unknown) {
      setTestResult({ success: false, message: err instanceof Error ? err.message : "测试失败" });
    } finally {
      setTestLoading(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 py-4">
        <Loader2 className="w-4 h-4 text-orange-500 animate-spin" />
        <span className="text-xs text-tx-tertiary">同步远程配置中...</span>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      <FlareSolverrSwitch enabled={enabled} isSaving={isSaving} onToggle={() => handleSave(!enabled)} />
      <FlareSolverrInputs
        url={flaresolverrUrl}
        timeoutMs={timeoutMs}
        testLoading={testLoading}
        onUrlChange={setFlaresolverrUrl}
        onTimeoutChange={setTimeoutMs}
        onTest={handleTest}
      />
      <FlareSolverrTestResult result={testResult} />
      <FlareSolverrSaveActions
        isSaving={isSaving}
        saveSuccess={saveSuccess}
        saveError={saveError}
        onSave={() => handleSave(enabled)}
      />
    </div>
  );
};
