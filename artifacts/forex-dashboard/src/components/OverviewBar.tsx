import { Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Newspaper } from 'lucide-react';
import type { MarketAnalysis } from '@workspace/api-client-react';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { scoreTone } from '@/components/ScoreRing';
import { useNow } from '@/hooks/use-now';
import { candleFreshness, formatPrice, formatWib, marketKind, priceDecimals } from '@/lib/format';

interface OverviewBarProps {
  analysis: MarketAnalysis;
  pair: string;
}

const VOLATILITY_COPY = {
  SEPI: { label: 'Sepi', className: 'text-muted-foreground', dot: 'bg-muted-foreground' },
  NORMAL: { label: 'Normal', className: 'text-primary', dot: 'bg-primary' },
  AKTIF: { label: 'Aktif', className: 'text-amber-500', dot: 'bg-amber-500' },
  EKSTREM: { label: 'Ekstrem', className: 'text-destructive', dot: 'bg-destructive' },
} as const;

const NEWS_COPY = {
  CLEAR: { label: 'Aman', className: 'text-primary', dot: 'bg-primary' },
  CAUTION: { label: 'Waspada', className: 'text-amber-500', dot: 'bg-amber-500' },
  HIGH_RISK: { label: 'Risiko tinggi', className: 'text-destructive', dot: 'bg-destructive' },
  UNAVAILABLE: { label: 'Tidak tersedia', className: 'text-amber-500', dot: 'bg-amber-500' },
} as const;

const FRESHNESS_COPY = {
  fresh: { dot: 'bg-primary', className: 'text-primary border-primary/25 bg-primary/10' },
  stale: { dot: 'bg-amber-500', className: 'text-amber-500 border-amber-500/25 bg-amber-500/10' },
  closed: { dot: 'bg-muted-foreground', className: 'text-muted-foreground border-border bg-muted/40' },
} as const;

function BiasChip({ direction }: { direction: 'BUY' | 'SELL' | 'NONE' }) {
  const isBuy = direction === 'BUY';
  const isSell = direction === 'SELL';
  const Icon = isBuy ? ArrowUpRight : isSell ? ArrowDownRight : ArrowRight;

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-sm font-bold ${
        isBuy
          ? 'border-primary/30 bg-primary/10 text-primary'
          : isSell
            ? 'border-destructive/30 bg-destructive/10 text-destructive'
            : 'border-border bg-muted/40 text-muted-foreground'
      }`}
    >
      <Icon className="h-3.5 w-3.5" />
      {direction}
    </span>
  );
}

function MiniScore({
  label,
  value,
  level,
  available = true,
}: {
  label: string;
  value: number;
  level: MarketAnalysis['trendLevel'];
  available?: boolean;
}) {
  const tone = scoreTone(level);

  return (
    <div>
      <div className="flex items-center justify-between text-[10px] text-muted-foreground">
        <span>{label}</span>
        <span className={`num font-semibold ${tone.text}`}>{available ? value : 'N/A'}</span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full rounded-full ${tone.bar}`}
          style={{ width: `${available ? Math.min(100, Math.max(0, value)) : 0}%` }}
        />
      </div>
    </div>
  );
}

export function OverviewBar({ analysis, pair }: OverviewBarProps) {
  const now = useNow();
  const tone = scoreTone(analysis.confluenceLevel);
  const news = NEWS_COPY[analysis.newsRisk.status] ?? NEWS_COPY.UNAVAILABLE;
  const volatility = VOLATILITY_COPY[analysis.volatility.m15.regime] ?? VOLATILITY_COPY.NORMAL;
  const price = analysis.trendM15?.currentPrice ?? analysis.tradeSetup.currentPrice;
  const freshness = candleFreshness(analysis.trendM15.candleTime, now, 15, marketKind(pair));
  const freshnessTone = FRESHNESS_COPY[freshness.state];
  const signal = analysis.entryReady
    ? {
        label: 'SIAP LIMIT',
        className: 'border-primary/30 bg-primary/10 text-primary',
        hint: 'Entry ≥ 60 · limit di level rencana, bukan market entry',
      }
    : analysis.green
      ? {
          label: 'HIJAU (BIAS)',
          className: 'border-amber-500/25 bg-amber-500/10 text-amber-500',
          hint: 'Entry < 60 · tunggu harga masuk zona entry',
        }
      : {
          label: 'BELUM HIJAU',
          className: 'border-border/60 bg-muted/30 text-muted-foreground',
          hint: 'Tren belum searah atau Gabungan ≤ 60',
        };

  return (
    <section
      className="panel overflow-hidden"
      aria-label="Ringkasan pasar"
      data-testid="section-overview"
    >
      <div className="grid grid-cols-2 gap-px bg-border/40 lg:grid-cols-5">
        <div className="bg-card/90 p-4">
          <p className="metric-label">Harga · {pair}</p>
          <p className="num mt-2 text-2xl font-bold leading-none text-foreground">
            <AnimatedNumber value={price} decimals={priceDecimals(pair)} />
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <span>
              Candle M15 · {formatWib(analysis.trendM15.candleTime)} WIB
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${freshnessTone.className}`}
              title={`Candle terakhir selesai sekitar ${formatWib(freshness.closedAt)} WIB`}
              data-testid="text-candle-freshness"
            >
              <span className={`h-1.5 w-1.5 rounded-full ${freshnessTone.dot}`} aria-hidden="true" />
              {freshness.label}
            </span>
          </div>
        </div>

        <div className="bg-card/90 p-4">
          <p className="metric-label">Bias</p>
          <div className="mt-2 flex items-center gap-2">
            <BiasChip direction={analysis.summary.lean} />
            <span className={`text-xs font-semibold ${tone.text}`}>
              {analysis.summary.tradableDirection === 'NONE' ? 'Belum konfirmasi' : 'Tren konfirmasi'}
            </span>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <MiniScore label="Tren" value={analysis.trendScore} level={analysis.trendLevel} available={analysis.scoreAvailable} />
            <MiniScore label="Entry" value={analysis.entryScore} level={analysis.entryLevel} available={analysis.scoreAvailable} />
          </div>
          <p className="mt-2 text-[10px] text-muted-foreground">
            Gabungan{' '}
            {analysis.scoreAvailable ? (
              <><span className="num font-medium text-foreground"><AnimatedNumber value={analysis.confluenceScore} /></span>/100</>
            ) : (
              <span className="font-medium text-foreground">tidak tersedia</span>
            )}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5" data-testid="signal-state">
            <span className={`pill border px-1.5 py-0 text-[10px] font-semibold ${signal.className}`}>
              {signal.label}
            </span>
            <span className="text-[10px] leading-snug text-muted-foreground">{signal.hint}</span>
          </div>
        </div>

        <div className="bg-card/90 p-4">
          <p className="metric-label">Tren H1 · M15</p>
          <div className="mt-2 flex items-center gap-1.5">
            <BiasChip direction={analysis.trendH1.lean ?? 'NONE'} />
            <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <BiasChip direction={analysis.trendM15.lean ?? 'NONE'} />
          </div>
          <p className={`mt-3 text-[11px] font-medium ${analysis.timeframeAligned ? 'text-primary' : 'text-amber-500'}`}>
            {analysis.timeframeAligned ? 'H1 & M15 tren searah' : 'H1 & M15 belum tren searah'}
          </p>
        </div>

        <div className="bg-card/90 p-4">
          <p className="metric-label flex items-center gap-1.5">
            <Newspaper className="h-3.5 w-3.5" aria-hidden="true" />
            Risiko berita
          </p>
          <div className="mt-2 flex items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 text-sm font-bold ${news.className}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${news.dot}`} aria-hidden="true" />
              {news.label}
            </span>
            <span className="num text-xs text-muted-foreground">{analysis.newsRisk.riskScore}/100</span>
          </div>
          <p className="mt-3 text-[11px] text-muted-foreground">
            Headline {analysis.newsRisk.windowMinutes} menit terakhir
          </p>
        </div>

        <div className="col-span-2 bg-card/90 p-4 lg:col-span-1" data-testid="text-volatility">
          <p className="metric-label flex items-center gap-1.5">
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            Volatilitas M15
          </p>
          <div className="mt-2 flex items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 text-sm font-bold ${volatility.className}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${volatility.dot}`} aria-hidden="true" />
              {volatility.label}
            </span>
            <span className="num text-xs text-muted-foreground">{analysis.volatility.m15.atrRatio.toFixed(2)}×</span>
          </div>
          <p className="mt-3 text-[11px] text-muted-foreground">
            ATR {analysis.volatility.m15.atrPct.toFixed(2)}% harga · H1 {VOLATILITY_COPY[analysis.volatility.h1.regime]?.label ?? 'Normal'}
          </p>
        </div>
      </div>
    </section>
  );
}
