import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { AlertTriangle, CheckCircle2, Clock3, WifiOff } from 'lucide-react';
import { Header } from '@/components/Header';
import { TrendCard } from '@/components/TrendCard';
import { ConfidenceCard } from '@/components/ConfidenceCard';
import { SummaryCard } from '@/components/SummaryCard';
import { PairsOverview } from '@/components/PairsOverview';
import { TradingViewWidget } from '@/components/TradingViewWidget';
import { TradeSetupCard } from '@/components/TradeSetupCard';
import { NewsRiskCard } from '@/components/NewsRiskCard';
import { OverviewBar } from '@/components/OverviewBar';
import { DashboardSkeleton } from '@/components/DashboardSkeleton';
import { Button } from '@/components/ui/button';
import { useNow } from '@/hooks/use-now';
import { useSessionAutoRefresh } from '@/hooks/use-session-auto-refresh';
import { candleFreshness, formatDuration, formatPrice, formatWib, marketKind } from '@/lib/format';
import {
  getAnalysis,
  getAllPairsSummary,
  useGetAnalysis,
  getGetAnalysisQueryKey,
  useGetAllPairsSummary,
  getGetAllPairsSummaryQueryKey,
} from '@workspace/api-client-react';

type Pair = 'EURUSD' | 'GBPUSD' | 'USDJPY' | 'BTCUSD';

type RefreshPart = 'ok' | 'failed';

interface ManualRefreshOutcome {
  pair: Pair;
  analysis: RefreshPart;
  summary: RefreshPart;
  at: number;
}

export default function Dashboard() {
  const [selectedPair, setSelectedPair] = useState<Pair>('EURUSD');
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [manualOutcome, setManualOutcome] = useState<ManualRefreshOutcome | null>(null);
  const queryClient = useQueryClient();
  const now = useNow();

  const autoRefresh = useCallback(() => {
    setManualOutcome(null);
    queryClient.invalidateQueries({ queryKey: getGetAnalysisQueryKey(selectedPair) });
    queryClient.invalidateQueries({ queryKey: getGetAllPairsSummaryQueryKey() });
  }, [queryClient, selectedPair]);

  const { cooldownUntil, beginManualRefresh, completeManualRefresh } = useSessionAutoRefresh(autoRefresh);

  const {
    data: analysis,
    isLoading: isLoadingAnalysis,
    isFetching: isFetchingAnalysis,
    error: analysisError,
  } = useGetAnalysis(selectedPair, undefined, {
    query: {
      queryKey: getGetAnalysisQueryKey(selectedPair),
      enabled: !!selectedPair,
      // Refreshes are driven by useSessionAutoRefresh so they land on candle
      // closes inside the 17:00–00:00 WIB window and stop outside it.
      staleTime: 15 * 60 * 1000,
      refetchOnWindowFocus: false,
    },
  });

  const { data: allPairs } = useGetAllPairsSummary(undefined, {
    query: {
      queryKey: getGetAllPairsSummaryQueryKey(),
      // The overview shares the same candle cache and is refreshed by the
      // scheduled auto-refresh together with the selected pair.
      enabled: !!analysis,
      staleTime: 15 * 60 * 1000,
      refetchOnWindowFocus: false,
    },
  });

  const handleManualRefresh = useCallback(async () => {
    if (!beginManualRefresh()) return;
    setManualOutcome(null);
    setIsManualRefreshing(true);
    const pairAtStart = selectedPair;
    try {
      // `refresh: true` bypasses server-side caches for the active pair and
      // every pair in the overview. One failing must not block the other; the
      // outcome is reported so the user knows whether all, some, or none of
      // the data actually refreshed.
      const [analysisResult, summaryResult] = await Promise.allSettled([
        queryClient.fetchQuery({
          queryKey: getGetAnalysisQueryKey(pairAtStart),
          queryFn: ({ signal }) => getAnalysis(pairAtStart, { refresh: true }, { signal }),
          staleTime: 0,
        }),
        queryClient.fetchQuery({
          queryKey: getGetAllPairsSummaryQueryKey(),
          queryFn: ({ signal }) => getAllPairsSummary({ refresh: true }, { signal }),
          staleTime: 0,
        }),
      ]);
      setManualOutcome({
        pair: pairAtStart,
        analysis: analysisResult.status === 'fulfilled' ? 'ok' : 'failed',
        summary: summaryResult.status === 'fulfilled' ? 'ok' : 'failed',
        at: Date.now(),
      });
    } catch {
      setManualOutcome({
        pair: pairAtStart,
        analysis: 'failed',
        summary: 'failed',
        at: Date.now(),
      });
    } finally {
      setIsManualRefreshing(false);
      completeManualRefresh();
    }
  }, [beginManualRefresh, completeManualRefresh, queryClient, selectedPair]);

  const handlePairChange = (pair: string) => {
    setManualOutcome(null);
    setSelectedPair(pair as Pair);
  };

  const manualStatus = manualOutcome
    ? manualOutcome.analysis === 'ok' && manualOutcome.summary === 'ok'
      ? 'full'
      : manualOutcome.analysis === 'failed' && manualOutcome.summary === 'failed'
        ? 'none'
        : 'partial'
    : null;
  const manualFailed = manualStatus === 'none' || manualStatus === 'partial';

  if (isLoadingAnalysis && !analysis) {
    return <DashboardSkeleton />;
  }

  if (!analysis && (analysisError || manualFailed)) {
    return (
      <div className="flex min-h-screen w-full items-center justify-center bg-background px-4">
        <div className="panel w-full max-w-md p-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-destructive/25 bg-destructive/10">
            <WifiOff className="h-6 w-6 text-destructive" aria-hidden="true" />
          </div>
          <h2 className="mt-4 text-lg font-semibold text-foreground">Gagal memuat analisa</h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Data pasar tidak bisa diambil saat ini. Periksa koneksi atau kunci API, lalu coba lagi.
          </p>
          <Button onClick={handleManualRefresh} className="mt-5">
            Coba lagi
          </Button>
        </div>
      </div>
    );
  }

  if (!analysis) {
    return <DashboardSkeleton />;
  }

  const market = marketKind(selectedPair);
  const freshness = candleFreshness(analysis.trendM15.candleTime, now, 15, market);
  const cryptoFeedLag = market === 'crypto' && freshness.state === 'stale' && freshness.ageMinutes > 120;
  const bannerSevere = freshness.state === 'closed' || freshness.ageMinutes > 120;
  const bannerTitle =
    freshness.state === 'closed'
      ? 'Pasar kemungkinan sedang tutup.'
      : cryptoFeedLag
        ? 'Feed data kripto tertinggal.'
        : 'Candle terakhir sudah agak lama.';
  const bannerBody =
    freshness.state === 'closed'
      ? 'Bias, skor, dan level di bawah berasal dari kondisi sebelum pasar tutup — jangan dipakai sebagai kondisi terkini.'
      : cryptoFeedLag
        ? `${selectedPair} diperdagangkan 24/7, jadi ini keterlambatan data dari feed — bukan pasar tutup. Jangan pakai bias, skor, dan level di bawah sebagai kondisi terkini.`
        : 'Feed data mungkin terlambat; periksa ulang sebelum memakai level di bawah.';

  const refreshSuccess = manualStatus === 'full' && manualOutcome !== null;
  const showRefreshWarning = !refreshSuccess && (manualOutcome !== null || !!analysisError);
  const refreshParts = manualOutcome
    ? {
        ok: [
          manualOutcome.analysis === 'ok' ? `analisa ${manualOutcome.pair}` : null,
          manualOutcome.summary === 'ok' ? 'ringkasan 4 pair' : null,
        ].filter((part): part is string => part !== null),
        failed: [
          manualOutcome.analysis === 'failed' ? `analisa ${manualOutcome.pair}` : null,
          manualOutcome.summary === 'failed' ? 'ringkasan 4 pair' : null,
        ].filter((part): part is string => part !== null),
      }
    : null;

  return (
    <div className="min-h-screen bg-background" data-testid="page-dashboard">
      <Header
        selectedPair={selectedPair}
        onPairChange={handlePairChange}
        onRefresh={handleManualRefresh}
        isRefreshing={isFetchingAnalysis || isManualRefreshing}
        lastUpdate={analysis.timestamp}
        cooldownUntil={cooldownUntil}
        pairSummaries={allPairs}
      />

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {refreshSuccess && manualOutcome && (
          <div
            role="status"
            data-testid="refresh-outcome"
            data-status="full"
            className="flex items-start gap-2.5 rounded-xl border border-primary/30 bg-primary/10 px-4 py-3 text-sm"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="text-foreground">
              <strong className="font-semibold">Semua data berhasil diperbarui</strong> — analisa{' '}
              {manualOutcome.pair} + ringkasan 4 pair · {formatWib(new Date(manualOutcome.at).toISOString())} WIB ·
              candle M15 terakhir {formatWib(analysis.trendM15.candleTime)} WIB.
            </span>
          </div>
        )}

        {showRefreshWarning && (
          <div
            role="alert"
            data-testid="refresh-outcome"
            data-status={manualStatus ?? 'error'}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm"
          >
            <span className="flex items-start gap-2 text-foreground">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
              <span>
                {manualOutcome && refreshParts && manualStatus === 'none' && (
                  <>
                    <strong className="font-semibold">Refresh gagal — belum ada data yang diperbarui.</strong> Yang tampil
                    masih data terakhir yang berhasil; periksa kesegaran data sebelum dipakai.
                  </>
                )}
                {manualOutcome && refreshParts && manualStatus === 'partial' && (
                  <>
                    <strong className="font-semibold">Hanya sebagian data diperbarui</strong> —{' '}
                    {refreshParts.ok.join(' + ')} berhasil; {refreshParts.failed.join(' + ')} gagal dan masih memakai
                    data sebelumnya.
                  </>
                )}
                {!manualOutcome && (
                  <>
                    Refresh gagal atau hanya sebagian data diperbarui. Yang tampil adalah analisa/data terakhir yang
                    berhasil — periksa kesegaran data sebelum dipakai.
                  </>
                )}
              </span>
            </span>
            <button
              onClick={handleManualRefresh}
              className="font-semibold text-primary underline-offset-4 hover:underline"
            >
              Coba lagi
            </button>
          </div>
        )}

        <div className="hidden print:block">
          <h1 className="text-xl font-bold text-foreground">Analisa {selectedPair} — Forex Market Structure</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Analisa dibuat {formatWib(analysis.timestamp, true)} WIB · Candle M15 terakhir{' '}
            {formatWib(analysis.trendM15.candleTime)} WIB
          </p>
          <p className="mt-1 text-xs text-foreground">
            Harga {formatPrice(analysis.trendM15.currentPrice, selectedPair)} · Bias {analysis.summary.lean} · Tren{' '}
            {analysis.scoreAvailable ? `${analysis.trendScore}/100` : 'tidak tersedia'} · Entry{' '}
            {analysis.scoreAvailable ? `${analysis.entryScore}/100` : 'tidak tersedia'} · Gabungan{' '}
            {analysis.scoreAvailable ? `${analysis.confluenceScore}/100 (${analysis.confluenceLevel})` : 'tidak tersedia'} · Status{' '}
            {analysis.tradeSetup.entryZoneLabel}
          </p>
        </div>

        {freshness.state !== 'fresh' && (
          <div
            role="status"
            className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm print:hidden ${
              bannerSevere ? 'border-amber-500/30 bg-amber-500/10' : 'border-border bg-muted/40'
            }`}
            data-testid="banner-candle-freshness"
          >
            <Clock3 className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
            <span className="text-foreground">
              <strong className="font-semibold">{bannerTitle}</strong>{' '}
              Candle M15 terakhir {formatWib(analysis.trendM15.candleTime)} WIB, sekitar{' '}
              {formatDuration(freshness.ageMinutes)} lalu. {bannerBody}
            </span>
          </div>
        )}

        <OverviewBar analysis={analysis} pair={selectedPair} />

        <div className="grid gap-6 xl:grid-cols-3 xl:items-start">
          <div className="space-y-6 xl:col-span-2">
            <TradeSetupCard setup={analysis.tradeSetup} pair={selectedPair} index={1} />

            <div className="grid gap-6 md:grid-cols-2">
              <TrendCard timeframe="H1" trend={analysis.trendH1} index={2} />
              <TrendCard timeframe="M15" trend={analysis.trendM15} index={3} />
            </div>
          </div>

          <div className="space-y-6">
            <ConfidenceCard
              confidence={analysis.confluenceScore}
              confidenceLevel={analysis.confluenceLevel}
              scoreAvailable={analysis.scoreAvailable}
              trendScore={analysis.trendScore}
              trendLevel={analysis.trendLevel}
              entryScore={analysis.entryScore}
              entryLevel={analysis.entryLevel}
              checklist={analysis.checklist}
              index={4}
            />
            <SummaryCard summary={analysis.summary} note={analysis.note} index={5} />
          </div>
        </div>

        {allPairs && allPairs.length > 0 && (
          <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }}>
            <PairsOverview pairs={allPairs} selectedPair={selectedPair} onPairSelect={handlePairChange} />
          </motion.div>
        )}

        <NewsRiskCard risk={analysis.newsRisk} index={6} />

        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }}>
          <TradingViewWidget pair={selectedPair} />
        </motion.div>

        <footer className="border-t border-border/60 pt-4 pb-2 text-center text-[11px] leading-relaxed text-muted-foreground">
          Analisa ini bersifat edukasi dan konteks, bukan rekomendasi investasi. Selalu verifikasi level dan risiko
          sebelum eksekusi. Chart memakai feed TradingView; engine memakai Twelve Data, sehingga harga bisa berbeda
          tipis.
        </footer>
      </main>
    </div>
  );
}
