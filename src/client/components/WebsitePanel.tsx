import React, { useEffect, useState } from 'react';
import { Globe, Play, Layers } from 'lucide-react';
import type { CfnatServiceHook } from '../hooks/useCfnatService';

interface SiteTestResult {
  success: boolean;
  url: string;
  ip: string;
  port: number;
  statusCode: number | null;
  statusMessage: string | null;
  latencyMs: number | null;
  colo: string | null;
  server: string | null;
  contentType: string | null;
  headers: Record<string, string>;
  bodyPreview: string;
  error?: string;
}

const SITE_STORAGE_KEY = 'cfnat_site_test_v1';

function loadSavedSiteInputs(): { url: string; customIp: string } {
  try {
    const raw = window.localStorage.getItem(SITE_STORAGE_KEY);
    if (!raw) return { url: 'https://cp.cloudflare.com/cdn-cgi/trace', customIp: '' };
    const parsed = JSON.parse(raw) as { url?: string; customIp?: string };
    return {
      url:
        typeof parsed.url === 'string' && parsed.url.trim()
          ? parsed.url
          : 'https://cp.cloudflare.com/cdn-cgi/trace',
      customIp: typeof parsed.customIp === 'string' ? parsed.customIp : '',
    };
  } catch {
    return { url: 'https://cp.cloudflare.com/cdn-cgi/trace', customIp: '' };
  }
}

function getStatusColor(code: number | null, ok: boolean): string {
  if (!ok || code === null) return '#EF5350';
  if (code >= 200 && code < 300) return '#66BB6A';
  if (code >= 300 && code < 400) return '#42A5F5';
  if (code >= 400 && code < 500) return '#FFA726';
  return '#EF5350';
}

function getLatencyColor(ms: number | null): string {
  if (ms === null) return '#9E9E9E';
  if (ms < 150) return '#66BB6A';
  if (ms < 400) return '#FFA726';
  return '#EF5350';
}

export const WebsitePanel: React.FC<{ service: CfnatServiceHook }> = ({
  service,
}) => {
  const initial = loadSavedSiteInputs();
  const [url, setUrl] = useState(initial.url);
  const [selectedIp, setSelectedIp] = useState(initial.customIp);
  const [testing, setTesting] = useState(false);
  const [batchTesting, setBatchTesting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [singleResult, setSingleResult] = useState<SiteTestResult | null>(null);
  const [batchResults, setBatchResults] = useState<SiteTestResult[] | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        SITE_STORAGE_KEY,
        JSON.stringify({ url, customIp: selectedIp }),
      );
    } catch {
      // ignore storage errors
    }
  }, [url, selectedIp]);

  const availableIps = [
    ...(service.status?.primary_ips ?? []).map((item) => ({
      ...item,
      group: '负载均衡',
    })),
    ...(service.status?.backup_ips ?? []).map((item) => ({
      ...item,
      group: '备选',
    })),
  ];

  const runSingleTest = async () => {
    if (testing || batchTesting) return;
    setTesting(true);
    setErrorMsg(null);
    setBatchResults(null);

    try {
      const res = await fetch('/api/site-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: url.trim(),
          ip: selectedIp.trim() || undefined,
        }),
      });
      const data = (await res.json()) as {
        success: boolean;
        result?: SiteTestResult;
        message?: string;
      };
      if (data.result) {
        setSingleResult(data.result);
        if (!data.result.success && data.result.error) {
          setErrorMsg(data.result.error);
        }
      } else {
        setSingleResult(null);
        setErrorMsg(data.message ?? '测试失败');
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  };

  const runBatchTest = async () => {
    if (testing || batchTesting) return;
    setBatchTesting(true);
    setErrorMsg(null);
    setSingleResult(null);

    try {
      const res = await fetch('/api/site-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim() }),
      });
      const data = (await res.json()) as {
        success: boolean;
        results?: SiteTestResult[];
        message?: string;
      };
      if (data.success && data.results) {
        setBatchResults(data.results);
      } else {
        setBatchResults(null);
        setErrorMsg(data.message ?? '批量测速失败');
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBatchTesting(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden">
      {/* 请求配置卡片 */}
      <div className="rounded-xl border border-[#2A2F3A] bg-[#161B22] p-3.5 space-y-3">
        <div className="flex items-center gap-2 text-[14px] font-bold text-[#E0E0E0]">
          <Globe className="h-4 w-4 text-[#42A5F5]" />
          <span>通过优选 IP 访问测试网站</span>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="relative pt-1.5 md:col-span-2">
            <label className="absolute left-2.5 -top-0.5 z-10 bg-[#161B22] px-1 text-[11px] leading-none text-[#BDBDBD]">
              目标网站 URL
            </label>
            <input
              type="text"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com"
              className="w-full rounded border border-[#49505C] bg-transparent px-3 py-2 text-[14px] text-[#E0E0E0] outline-none focus:border-[#2D7DFF]"
            />
          </div>

          <div className="relative pt-1.5">
            <label className="absolute left-2.5 -top-0.5 z-10 bg-[#161B22] px-1 text-[11px] leading-none text-[#BDBDBD]">
              指定 IP (留空自动优选)
            </label>
            <input
              type="text"
              list="cfnat-available-ips"
              value={selectedIp}
              onChange={(e) => setSelectedIp(e.target.value)}
              placeholder="自动选择主队列节点"
              className="w-full rounded border border-[#49505C] bg-transparent px-3 py-2 text-[14px] text-[#E0E0E0] outline-none focus:border-[#2D7DFF] tabular-nums"
            />
            <datalist id="cfnat-available-ips">
              {availableIps.map((item) => (
                <option key={item.ip} value={item.ip}>
                  {`${item.ip} (${item.group}${item.colo ? ` · ${item.colo}` : ''} · ${Math.round(item.delay)}ms)`}
                </option>
              ))}
            </datalist>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={testing || batchTesting}
            onClick={runSingleTest}
            className="flex items-center gap-1.5 rounded-full bg-[#388E3C] px-4 py-1.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer"
          >
            {testing ? (
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
            ) : (
              <Play className="h-3.5 w-3.5 fill-current" />
            )}
            <span>{testing ? '访问测试中...' : '单节点访问测试'}</span>
          </button>

          <button
            type="button"
            disabled={
              testing ||
              batchTesting ||
              (service.status?.primary_ips.length ?? 0) === 0
            }
            onClick={runBatchTest}
            className="flex items-center gap-1.5 rounded-full bg-[#1976D2] px-4 py-1.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer"
          >
            {batchTesting ? (
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
            ) : (
              <Layers className="h-3.5 w-3.5" />
            )}
            <span>{batchTesting ? '批量测速中...' : '主队列批量测速'}</span>
          </button>

          {errorMsg && (
            <span className="text-[12px] text-[#EF5350]">{errorMsg}</span>
          )}
        </div>
      </div>

      {/* 结果展示区域 */}
      <div className="flex-1 overflow-hidden rounded-xl border border-[#2A2F3A] bg-[#161B22] flex flex-col">
        {batchResults ? (
          <>
            <div className="border-b border-[#2A2F3A] bg-[#42A5F5]/15 px-3 py-2 text-center text-[13px] font-bold text-[#42A5F5]">
              主队列节点网站测速对比 ({batchResults.length})
            </div>
            <div className="flex items-center border-b border-[#2A2F3A] bg-[#212121] px-3 py-1.5 text-[11px] text-[#BDBDBD]">
              <div className="flex-[2]">IP</div>
              <div className="flex-1 text-center">数据中心</div>
              <div className="flex-1 text-center">状态码</div>
              <div className="flex-1 text-right">延迟</div>
              <div className="flex-[2] text-right">结果</div>
            </div>
            <div className="flex-1 overflow-y-auto">
              {batchResults.map((row) => (
                <div
                  key={row.ip}
                  onClick={() => {
                    setSelectedIp(row.ip);
                    setBatchResults(null);
                    setSingleResult(row);
                  }}
                  className="flex items-center border-b border-[#2A2F3A] px-3 py-2 text-[12px] hover:bg-[#212121]/70 cursor-pointer"
                >
                  <div className="flex-[2] font-medium text-[#E0E0E0] tabular-nums">
                    {row.ip}:{row.port}
                  </div>
                  <div className="flex-1 text-center text-[#BDBDBD]">
                    {row.colo ?? '-'}
                  </div>
                  <div
                    className="flex-1 text-center font-medium tabular-nums"
                    style={{
                      color: getStatusColor(row.statusCode, row.success),
                    }}
                  >
                    {row.statusCode ?? 'ERR'}
                  </div>
                  <div
                    className="flex-1 text-right font-medium tabular-nums"
                    style={{ color: getLatencyColor(row.latencyMs) }}
                  >
                    {row.latencyMs !== null ? `${row.latencyMs}ms` : '-'}
                  </div>
                  <div className="flex-[2] truncate pl-3 text-right text-[#9E9E9E]">
                    {row.error ?? row.server ?? 'OK'}
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : singleResult ? (
          <div className="flex h-full flex-col overflow-hidden">
            <div className="flex flex-wrap items-center gap-3 border-b border-[#2A2F3A] bg-[#212121] px-3.5 py-2 text-[12px]">
              <span
                className="rounded px-2 py-0.5 font-semibold tabular-nums"
                style={{
                  color: getStatusColor(
                    singleResult.statusCode,
                    singleResult.success,
                  ),
                  backgroundColor: 'rgba(255,255,255,0.06)',
                }}
              >
                {singleResult.statusCode !== null
                  ? `${singleResult.statusCode} ${singleResult.statusMessage ?? ''}`
                  : 'ERROR'}
              </span>
              <span className="text-[#E0E0E0] tabular-nums">
                节点: {singleResult.ip}:{singleResult.port}
              </span>
              <span
                className="font-medium tabular-nums"
                style={{ color: getLatencyColor(singleResult.latencyMs) }}
              >
                耗时:{' '}
                {singleResult.latencyMs !== null
                  ? `${singleResult.latencyMs}ms`
                  : '-'}
              </span>
              {singleResult.colo && (
                <span className="text-[#42A5F5]">
                  节点位置: {singleResult.colo}
                </span>
              )}
              {singleResult.server && (
                <span className="text-[#BDBDBD]">
                  Server: {singleResult.server}
                </span>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
              {Object.keys(singleResult.headers).length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-[#BDBDBD]">
                    响应头
                  </div>
                  <pre className="max-h-36 overflow-auto rounded-lg border border-[#2A2F3A] bg-[#0E1117] p-2.5 text-[11px] text-[#BDBDBD] tabular-nums">
                    {Object.entries(singleResult.headers)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join('\n')}
                  </pre>
                </div>
              )}

              <div>
                <div className="mb-1.5 text-[11px] font-medium text-[#BDBDBD]">
                  响应内容预览
                </div>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[#2A2F3A] bg-[#0E1117] p-2.5 text-[12px] text-[#E0E0E0]">
                  {singleResult.bodyPreview ||
                    singleResult.error ||
                    '(无响应正文)'}
                </pre>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center p-6 text-[#9E9E9E]">
            <Globe className="h-12 w-12 stroke-[1.5]" />
            <div className="mt-3 text-[14px]">输入网站 URL 即可通过优选 IP 进行访问测试</div>
            <div className="mt-1.5 text-[12px]">
              支持单节点测试或对主队列全部优选 IP 并发对比延迟与状态码
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
