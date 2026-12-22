import { useEffect, useRef } from 'react';
import { CandlestickChart } from 'lucide-react';
import { useTheme } from '@/lib/theme';

interface TradingViewWidgetProps {
  pair: string;
}

const SYMBOL_MAP: Record<string, string> = {
  EURUSD: 'FX:EURUSD',
  GBPUSD: 'FX:GBPUSD',
  USDJPY: 'FX:USDJPY',
  // Sesuai feed yang dipakai contoh chart TradingView (BTCUSD Bitstamp).
  BTCUSD: 'BITSTAMP:BTCUSD',
};

const STUDIES = [
  { id: 'MAExp@tv-basicstudies', inputs: { length: 50 } },
  { id: 'MAExp@tv-basicstudies', inputs: { length: 200 } },
  { id: 'RSI@tv-basicstudies', inputs: { length: 14 } },
];

export function TradingViewWidget({ pair }: TradingViewWidgetProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  const symbol = SYMBOL_MAP[pair] || 'FX:EURUSD';

  useEffect(() => {
    if (!containerRef.current) return;
    const container = containerRef.current;
    container.innerHTML = '';

    const dark = theme === 'dark';
    let cancelled = false;
    const script = document.createElement('script');
    script.src = 'https://s3.tradingview.com/tv.js';
    script.async = true;
    script.onload = () => {
      if (cancelled || !window.TradingView) return;
      new window.TradingView.widget({
        autosize: true,
        symbol,
        interval: '60',
        timezone: 'Asia/Jakarta',
        theme: dark ? 'dark' : 'light',
        style: '1',
        locale: 'id',
        toolbar_bg: dark ? '#0d1117' : '#f8fafc',
        enable_publishing: false,
        hide_side_toolbar: false,
        allow_symbol_change: true,
        withdateranges: true,
        hide_volume: true,
        container_id: container.id,
        backgroundColor: dark ? '#0d1117' : '#ffffff',
        gridColor: dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.06)',
        studies: STUDIES,
      });
    };
    document.body.appendChild(script);

    return () => {
      cancelled = true;
      if (document.body.contains(script)) document.body.removeChild(script);
      container.innerHTML = '';
    };
  }, [symbol, theme]);

  return (
    <section className="space-y-3 print:hidden" data-testid="section-chart" aria-label="Grafik harga">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <p className="eyebrow flex items-center gap-1.5">
            <CandlestickChart className="h-3.5 w-3.5" aria-hidden="true" />
            Grafik
          </p>
          <h2 className="mt-1 text-base font-semibold text-foreground">Harga {pair}</h2>
        </div>
      </div>

      <div className="panel overflow-hidden">
        <div
          id={`tradingview_${pair}_${theme}`}
          ref={containerRef}
          className="h-[420px] w-full sm:h-[520px] lg:h-[600px]"
        />
      </div>
    </section>
  );
}

declare global {
  interface Window {
    TradingView: {
      widget: new (options: Record<string, unknown>) => unknown;
    };
  }
}
