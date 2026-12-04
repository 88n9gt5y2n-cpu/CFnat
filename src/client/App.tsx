import React, { useEffect, useRef, useState } from 'react';
import { useCfnatService } from './hooks/useCfnatService';
import { ConfigPanel } from './components/ConfigPanel';
import { InfoPanel } from './components/InfoPanel';

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(min-width: 1024px)').matches
      : true,
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isDesktop;
}

export function App() {
  const service = useCfnatService();
  const isDesktop = useIsDesktop();
  const [activeTab, setActiveTab] = useState<'config' | 'list'>('config');
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showNotify = (message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 3200);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#0E1117] text-[#E0E0E0]">
      {/* Top AppBar */}
      <header className="flex h-13 shrink-0 items-center justify-center bg-[#121721]">
        <h1 className="text-[20px] font-medium tracking-wide text-[#E0E0E0]">
          CFnat
        </h1>
      </header>

      {isDesktop ? (
        <main className="flex flex-1 overflow-hidden">
          <aside className="h-full w-[340px] xl:w-[370px] shrink-0 overflow-hidden">
            <ConfigPanel service={service} onNotify={showNotify} />
          </aside>
          <div className="h-full w-px shrink-0 bg-[#2A2F3A]" />
          <section className="h-full flex-1 overflow-hidden">
            <InfoPanel service={service} />
          </section>
        </main>
      ) : (
        <>
          <div className="flex shrink-0 border-b border-[#2A2F3A] bg-[#121721]/50">
            <button
              type="button"
              onClick={() => setActiveTab('config')}
              className={`flex-1 py-2.5 text-[14px] font-medium transition-colors cursor-pointer ${
                activeTab === 'config'
                  ? 'border-b-2 border-[#2D7DFF] text-[#2D7DFF]'
                  : 'text-[#BDBDBD]'
              }`}
            >
              配置
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('list')}
              className={`flex-1 py-2.5 text-[14px] font-medium transition-colors cursor-pointer ${
                activeTab === 'list'
                  ? 'border-b-2 border-[#2D7DFF] text-[#2D7DFF]'
                  : 'text-[#BDBDBD]'
              }`}
            >
              列表
            </button>
          </div>
          <main className="flex-1 overflow-hidden">
            {activeTab === 'config' ? (
              <ConfigPanel service={service} compact onNotify={showNotify} />
            ) : (
              <InfoPanel service={service} forceVertical />
            )}
          </main>
        </>
      )}

      {/* Snackbar notification */}
      {toast && (
        <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-md bg-[#2A2F3A] px-4 py-2.5 text-[13px] text-[#E0E0E0] shadow-lg border border-[#3B4252]">
          {toast}
        </div>
      )}
    </div>
  );
}

export default App;
