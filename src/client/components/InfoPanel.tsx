import React, { useState } from 'react';
import { CloudOff, Globe, List, PlayCircle, Zap } from 'lucide-react';
import type { CfnatServiceHook } from '../hooks/useCfnatService';
import type { IpInfo } from '../types';
import { WebsitePanel } from './WebsitePanel';

interface InfoPanelProps {
  service: CfnatServiceHook;
  forceVertical?: boolean;
}

function getDelayColor(delay: number): string {
  if (delay <= 0) return '#9E9E9E';
  if (delay < 100) return '#66BB6A';
  if (delay < 300) return '#FFA726';
  return '#EF5350';
}

function getLossColor(loss: number): string {
  if (loss < 0.01) return '#66BB6A';
  if (loss < 0.05) return '#FFA726';
  return '#EF5350';
}

interface IpListCardProps {
  title: string;
  ips: IpInfo[];
  color: 'ok' | 'info';
  stickySet: Set<string>;
}

const IpListCard: React.FC<IpListCardProps> = ({ title, ips, color, stickySet }) => {
  const headerBg = color === 'ok' ? 'bg-[#66BB6A]/15 text-[#66BB6A]' : 'bg-[#42A5F5]/15 text-[#42A5F5]';

  return (
    <div className="flex h-full min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-[#2A2F3A] bg-[#161B22]">
      <div className={`border-b border-[#2A2F3A] px-3 py-2 text-center text-[14px] font-bold ${headerBg}`}>
        {title}
      </div>

      <div className="flex items-center border-b border-[#2A2F3A] bg-[#212121] px-3 py-1.5 text-[11px] text-[#BDBDBD]">
        <div className="flex-[3]">IP</div>
        <div className="flex-1 text-right">延迟</div>
        <div className="flex-1 text-right">丢包</div>
        <div className="flex-1 text-right">采样</div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {ips.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-[13px] text-[#9E9E9E]">
            暂无数据
          </div>
        ) : (
          ips.map((item) => {
            const isSticky = stickySet.has(item.ip);
            const delayColor = getDelayColor(item.delay);
            const lossColor = getLossColor(item.loss);

            return (
              <div
                key={item.ip}
                className={`flex items-center border-b border-[#2A2F3A] px-3 py-2 ${
                  isSticky
                    ? 'border-l-[3px] border-l-[#AB47BC] bg-[#AB47BC]/15'
                    : ''
                }`}
              >
                <div className="flex-[3] min-w-0">
                  <div className="flex items-center">
                    {isSticky && (
                      <Zap className="mr-1 h-[13px] w-[13px] shrink-0 text-[#BA68C8]" />
                    )}
                    <span
                      className={`truncate text-[13px] tabular-nums ${
                        isSticky
                          ? 'font-semibold text-[#BA68C8]'
                          : 'font-medium text-[#E0E0E0]'
                      }`}
                    >
                      {item.ip}
                    </span>
                  </div>
                  {item.colo && (
                    <div
                      className={`text-[11px] text-[#BDBDBD] ${
                        isSticky ? 'pl-[17px]' : ''
                      }`}
                    >
                      {item.colo}
                    </div>
                  )}
                </div>

                <div
                  className="flex-1 text-right text-[12px] font-medium tabular-nums"
                  style={{ color: delayColor }}
                >
                  {item.delay > 0 ? `${Math.round(item.delay)}ms` : '-'}
                </div>

                <div
                  className="flex-1 text-right text-[12px] font-medium tabular-nums"
                  style={{ color: lossColor }}
                >
                  {(item.loss * 100).toFixed(1)}%
                </div>

                <div className="flex-1 text-right text-[12px] text-[#E0E0E0] tabular-nums">
                  {item.samples}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export const InfoPanel: React.FC<InfoPanelProps> = ({ service, forceVertical = false }) => {
  const { status, connected } = service;
  const [viewMode, setViewMode] = useState<'lists' | 'website'>('lists');

  if (!connected) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-[#9E9E9E]">
        <CloudOff className="h-16 w-16 stroke-[1.5]" />
        <div className="mt-4 text-[16px]">后端已断开</div>
        <div className="mt-2 text-[12px]">正在自动重连...</div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#2D7DFF] border-t-transparent" />
      </div>
    );
  }

  const stickySet = new Set(status.sticky_ips);

  return (
    <div className="flex h-full flex-col overflow-hidden p-3">
      {/* 视图切换栏 */}
      <div className="mb-2.5 flex shrink-0 items-center gap-2 border-b border-[#2A2F3A] pb-2">
        <button
          type="button"
          onClick={() => setViewMode('lists')}
          className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
            viewMode === 'lists'
              ? 'bg-[#161B22] text-[#E0E0E0] border border-[#2A2F3A]'
              : 'text-[#9E9E9E] hover:text-[#E0E0E0]'
          }`}
        >
          <List className="h-4 w-4" />
          <span>节点列表</span>
        </button>
        <button
          type="button"
          onClick={() => setViewMode('website')}
          className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
            viewMode === 'website'
              ? 'bg-[#161B22] text-[#42A5F5] border border-[#2A2F3A]'
              : 'text-[#9E9E9E] hover:text-[#E0E0E0]'
          }`}
        >
          <Globe className="h-4 w-4" />
          <span>网站测试</span>
        </button>
      </div>

      <div className="flex-1 overflow-hidden">
        {viewMode === 'website' ? (
          <WebsitePanel service={service} />
        ) : !status.running ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-[#9E9E9E]">
            <PlayCircle className="h-16 w-16 stroke-[1.5]" />
            <div className="mt-4 text-[16px]">等待启动</div>
            <div className="mt-2 text-[12px]">点击"启动"来运行</div>
          </div>
        ) : (
          <div
            className={`flex h-full gap-2.5 ${
              forceVertical ? 'flex-col' : 'flex-col xl:flex-row'
            }`}
          >
            <IpListCard
              title="负载均衡"
              ips={status.primary_ips}
              color="ok"
              stickySet={stickySet}
            />
            <IpListCard
              title="备选列表"
              ips={status.backup_ips}
              color="info"
              stickySet={stickySet}
            />
          </div>
        )}
      </div>
    </div>
  );
};
