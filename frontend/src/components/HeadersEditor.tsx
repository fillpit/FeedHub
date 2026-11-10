import React, { useState, useEffect } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";

interface HeaderEntry {
  id: string;
  key: string;
  value: string;
}

interface HeadersEditorProps {
  headers?: Record<string, string>;
  onChange: (headers: Record<string, string>) => void;
  disabled?: boolean;
}

const COMMON_HEADER_SUGGESTIONS = [
  "User-Agent",
  "Referer",
  "Authorization",
  "Cookie",
  "Accept-Language",
  "X-Requested-With",
  "Cache-Control",
];

export default function HeadersEditor({ headers = {}, onChange, disabled = false }: HeadersEditorProps) {
  const [entries, setEntries] = useState<HeaderEntry[]>(() => {
    const list = Object.entries(headers).map(([key, value], idx) => ({
      id: `${Date.now()}-${idx}-${Math.random()}`,
      key,
      value: String(value ?? ""),
    }));
    return list;
  });

  // 同步外部变化
  useEffect(() => {
    const currentRecord: Record<string, string> = {};
    for (const item of entries) {
      if (item.key.trim()) {
        currentRecord[item.key.trim()] = item.value;
      }
    }

    // 比较当前与传入的 headers 是否一致，若不一致则更新内部 entries
    const externalKeys = Object.keys(headers);
    const internalKeys = Object.keys(currentRecord);
    const isDifferent =
      externalKeys.length !== internalKeys.length ||
      externalKeys.some((k) => headers[k] !== currentRecord[k]);

    if (isDifferent) {
      setEntries(
        Object.entries(headers).map(([key, value], idx) => ({
          id: `${Date.now()}-${idx}-${Math.random()}`,
          key,
          value: String(value ?? ""),
        }))
      );
    }
  }, [headers]);

  const emitChange = (newEntries: HeaderEntry[]) => {
    setEntries(newEntries);
    const result: Record<string, string> = {};
    for (const item of newEntries) {
      const trimmedKey = item.key.trim();
      if (trimmedKey) {
        result[trimmedKey] = item.value;
      }
    }
    onChange(result);
  };

  const handleAdd = () => {
    const newEntries = [
      ...entries,
      { id: `${Date.now()}-${Math.random()}`, key: "", value: "" },
    ];
    emitChange(newEntries);
  };

  const handleUpdate = (id: string, field: "key" | "value", val: string) => {
    const newEntries = entries.map((entry) =>
      entry.id === id ? { ...entry, [field]: val } : entry
    );
    emitChange(newEntries);
  };

  const handleRemove = (id: string) => {
    const newEntries = entries.filter((entry) => entry.id !== id);
    emitChange(newEntries);
  };

  return (
    <div className="space-y-2">
      {/* 建议快捷词列表 */}
      <datalist id="common-headers-datalist">
        {COMMON_HEADER_SUGGESTIONS.map((h) => (
          <option key={h} value={h} />
        ))}
      </datalist>

      {entries.length === 0 ? (
        <div className="py-2.5 px-3 text-xs text-tx-tertiary bg-app-bg/50 border border-dashed border-app-border rounded-lg text-center">
          暂未配置自定义请求头
        </div>
      ) : (
        <div className="space-y-2">
          {entries.map((item) => (
            <div key={item.id} className="flex items-center gap-2">
              <input
                list="common-headers-datalist"
                value={item.key}
                disabled={disabled}
                onChange={(e) => handleUpdate(item.id, "key", e.target.value)}
                placeholder="Header 名称 (例: Referer)"
                className="w-2/5 px-2.5 py-1.5 text-xs rounded-lg border border-app-border bg-app-surface text-tx-primary font-mono focus:outline-none focus:ring-1 focus:ring-accent-primary"
              />
              <span className="text-tx-tertiary text-xs">:</span>
              <input
                value={item.value}
                disabled={disabled}
                onChange={(e) => handleUpdate(item.id, "value", e.target.value)}
                placeholder="Header 值"
                className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-app-border bg-app-surface text-tx-primary font-mono focus:outline-none focus:ring-1 focus:ring-accent-primary"
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => handleRemove(item.id)}
                className="p-1.5 text-tx-tertiary hover:text-accent-danger rounded hover:bg-accent-danger/10 transition-colors"
                title="删除此 Header"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled}
        onClick={handleAdd}
        className="text-xs h-7 text-accent-primary hover:text-accent-primary hover:bg-accent-primary/10 gap-1 px-2"
      >
        <Plus size={12} />
        添加请求头
      </Button>
    </div>
  );
}

