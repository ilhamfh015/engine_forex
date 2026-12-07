import { motion } from 'framer-motion';
import { CheckCircle2, XCircle } from 'lucide-react';
import type { ChecklistItem, MarketAnalysisConfidenceLevel } from '@workspace/api-client-react';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { ScoreRing, scoreTone } from '@/components/ScoreRing';

interface ConfidenceCardProps {
  confidence: number;
  confidenceLevel: MarketAnalysisConfidenceLevel;
  trendScore: number;
  trendLevel: MarketAnalysisConfidenceLevel;
  entryScore: number;
  entryLevel: MarketAnalysisConfidenceLevel;
  checklist: ChecklistItem[];
  index: number;
}

const LEVEL_LABEL: Record<MarketAnalysisConfidenceLevel, string> = {
  High: 'Kuat',
  Medium: 'Cukup',
  Low: 'Lemah',
};

function scoreInsight(trendScore: number, entryScore: number): string {
  if (trendScore >= 60 && entryScore < 41) {
    return 'Tren kuat, tapi entry belum pas — tunggu harga masuk zona.';
  }
  if (trendScore < 41 && entryScore >= 60) {
    return 'Timing entry bagus, tapi tren belum terkonfirmasi.';
  }
  if (trendScore >= 60 && entryScore >= 60) {
    return 'Tren dan entry sama-sama mendukung.';
  }
  if (trendScore < 41 && entryScore < 41) {
    return 'Tren dan entry belum mendukung; sebaiknya tunggu.';
  }
  return 'Tren dan entry cukup seimbang; cek rincian kondisi di bawah.';
}

interface SplitScoreProps {
  label: string;
  hint: string;
  value: number;
  level: MarketAnalysisConfidenceLevel;
  testId: string;
}

function SplitScore({ label, hint, value, level, testId }: SplitScoreProps) {
  const tone = scoreTone(level);

  return (
    <div className="flex flex-col items-center text-center" data-testid={testId}>
      <ScoreRing value={value} level={level} size={108} strokeWidth={8}>
        <span className={`num text-2xl font-bold leading-none ${tone.text}`}>
          <AnimatedNumber value={value} />
        </span>
        <span className="mt-1 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
          / 100
        </span>
      </ScoreRing>
      <p className="mt-2 text-xs font-semibold text-foreground">{label}</p>
      <span className={`mt-1 pill border-border/60 px-1.5 py-0 text-[10px] ${tone.text}`}>
        {LEVEL_LABEL[level]}
      </span>
      <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">{hint}</p>
    </div>
  );
}

export function ConfidenceCard({
  confidence,
  confidenceLevel,
  trendScore,
  trendLevel,
  entryScore,
  entryLevel,
  checklist,
  index,
}: ConfidenceCardProps) {
  const tone = scoreTone(confidenceLevel);
  const passed = checklist.filter((item) => item.passed).length;

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: index * 0.05 }}
      className="panel panel-pad"
      aria-label="Skor tren dan kualitas entry"
      data-testid="card-confidence"
    >
      <div className="panel-header">
        <div>
          <p className="eyebrow">Skor terpisah</p>
          <h2 className="mt-1 text-base font-semibold text-foreground">Tren vs kualitas entry</h2>
        </div>
        <span className={`pill ${tone.soft} ${tone.border} ${tone.text}`} data-testid="text-confidence-level">
          Gabungan {confidenceLevel}
        </span>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <SplitScore
          label="Kekuatan tren"
          hint="H1/M15, struktur, DMI"
          value={trendScore}
          level={trendLevel}
          testId="score-trend"
        />
        <SplitScore
          label="Kualitas entry"
          hint="Zona harga, candle, RR"
          value={entryScore}
          level={entryLevel}
          testId="score-entry"
        />
      </div>

      <p className="mt-4 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-center text-[11px] font-medium leading-relaxed text-foreground">
        {scoreInsight(trendScore, entryScore)}
      </p>

      <div className="mt-3 flex items-center justify-between rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
        <span className="text-[11px] text-muted-foreground">Skor gabungan</span>
        <span className="num text-sm font-semibold text-foreground" data-testid="text-confidence-percent">
          <AnimatedNumber value={confidence} />/100
        </span>
      </div>

      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
        Skor heuristik dari {checklist.length} kondisi, bukan probabilitas menang.
      </p>

      <p className="mt-2 text-xs text-foreground">
        <span className="font-semibold">{passed}</span>
        <span className="text-muted-foreground"> dari {checklist.length} kondisi terpenuhi</span>
      </p>

      <div className="mt-4 space-y-2 border-t border-border/60 pt-4">
        {checklist.map((item, idx) => (
          <motion.div
            key={item.label}
            initial={{ opacity: 0, x: -8 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.25, delay: 0.15 + idx * 0.04 }}
            className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 ${
              item.passed ? 'border-border/60 bg-background/40' : 'border-border/40 bg-background/20'
            }`}
            data-testid={`checklist-item-${idx}`}
          >
            {item.passed ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-primary" data-testid={`icon-check-${idx}`} />
            ) : (
              <XCircle className="h-4 w-4 shrink-0 text-destructive" data-testid={`icon-x-${idx}`} />
            )}

            <div className="min-w-0 flex-1">
              <p className={`truncate text-[13px] ${item.passed ? 'font-medium text-foreground' : 'text-muted-foreground'}`}>
                {item.label}
              </p>
              <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full ${item.passed ? 'bg-primary/70' : 'bg-muted-foreground/30'}`}
                  style={{ width: `${Math.round(item.weight * 100)}%` }}
                />
              </div>
            </div>

            <span className="num shrink-0 text-[11px] text-muted-foreground">{Math.round(item.weight * 100)}%</span>
          </motion.div>
        ))}
      </div>
    </motion.section>
  );
}
