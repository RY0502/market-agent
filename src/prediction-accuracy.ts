import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { callTextLlm } from 'freetier-deepagent-framework';
import { CloudflareEmbeddings } from './embeddings.js';
import { addDays } from './dates.js';
import { BhavStore, MissingBhavcopy, detectSplitFactor, parseBhav, type Equity } from './bhav.js';
import { MilvusService, type MarketInsight } from './milvus.js';
import { queryExaNews } from './exa.js';

export function loadEvaluationRegistry(dataDir?: string): Record<string, string> {
  if (!dataDir) return {};
  try {
    const file = path.join(dataDir, 'milvus-evaluations.json');
    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, 'utf8'));
    }
  } catch {
    // Ignore and return empty
  }
  return {};
}

export function saveEvaluationRegistry(registry: Record<string, string>, dataDir?: string): void {
  if (!dataDir) return;
  try {
    const file = path.join(dataDir, 'milvus-evaluations.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(registry, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Prediction Accuracy] Failed to save milvus evaluation registry:', err);
  }
}

export function extractSymbolFromReportUrl(reportUrl?: string | null): string | null {
  if (!reportUrl) return null;
  try {
    const url = new URL(reportUrl);
    const filename = url.pathname.split('/').filter(Boolean).pop();
    if (!filename) return null;
    const nameWithoutExt = filename.replace(/\.html$/i, '');
    const decoded = decodeURIComponent(nameWithoutExt).trim().toUpperCase();
    return decoded || null;
  } catch {
    const match = reportUrl.match(/\/([^\/?#]+)\.html(?:[?#]|$)/i);
    if (!match || !match[1]) return null;
    return decodeURIComponent(match[1]).trim().toUpperCase() || null;
  }
}

export async function getLatestTradingBhav(
  bhavStore: BhavStore,
  targetDate: string,
  maxLookback = 5,
): Promise<{ date: string; equities: Equity[] }> {
  let date = targetDate;
  for (let i = 0; i < maxLookback; i++) {
    try {
      const equities = await bhavStore.load(date);
      if (equities && equities.length > 0) {
        return { date, equities };
      }
    } catch (err) {
      if (err instanceof MissingBhavcopy) {
        date = addDays(date, -1);
        continue;
      }
      throw err;
    }
    date = addDays(date, -1);
  }
  throw new Error(`Unable to load trading bhavcopy within ${maxLookback} days of ${targetDate}`);
}

export interface PastPredictionRow {
  name: string;
  price: number;
  change?: number;
  change_percent?: number;
  profit_probability: string | null;
  report_url: string | null;
  updated_at: string;
}

export interface PredictionEvaluationResult {
  symbol: string;
  name: string;
  predictedProbability: string;
  prevClose: number;
  currentHigh: number;
  gainPct: number;
  isCorrect: boolean;
  horizon?: 'short_term' | 'positional_30d';
  absoluteGain?: number;
  observation?: string;
  category?: string;
  fortified?: boolean;
  inserted?: boolean;
}

export interface EvaluationSummary {
  evaluatedCount: number;
  correctCount: number;
  fortifiedCount: number;
  insertedCount: number;
  results: PredictionEvaluationResult[];
  positionalSummary?: {
    evaluatedCount: number;
    correctCount: number;
    fortifiedCount: number;
    insertedCount: number;
    results: PredictionEvaluationResult[];
  };
}

export interface EvaluatePreviousRunOptions {
  supabaseUrl: string;
  supabaseKey: string;
  bhavStore: BhavStore;
  currentDate: string;
  currentEquities?: Equity[];
  currentRunStartedAt?: string;
  thresholdPct?: number; // default 2.0%
  similarityThreshold?: number; // default 0.82
  milvusService?: MilvusService | null;
  embeddings?: { embedQuery(text: string): Promise<number[]> };
  exaSearch?: (query: string) => Promise<{ title?: string; url: string; text: string }[]>;
  textLlm?: (input: { prompt: string; system?: string }) => Promise<{ text?: string } | string>;
  request?: typeof fetch;
  positionalLookbackDays?: number; // default 30 days
  positionalThresholdPct?: number; // default 5.0%
  positionalMinRupeesGain?: number; // default 100 (e.g. +Rs 100 move)
  enablePositionalEvaluation?: boolean; // default true
  dataDir?: string;
}

export interface ForwardPathMetrics {
  endClose: number;
  endCloseGainPct: number;
  endCloseRsGain: number;
  maxHigh: number;
  maxHighGainPct: number;
  maxClose: number;
  maxCloseGainPct: number;
  maxCloseRsGain: number;
  minLow: number;
  maePct: number;
  daysObserved: number;
  hadSplit: boolean;
}

/**
 * Evaluate a stock's forward price path from `entryPrice` (at `t0`) across all observed trading
 * bars after `t0`, scaling post-split/bonus bars back onto `t0`'s share basis so corporate actions
 * do not manufacture fake crashes.
 */
export function evaluateForwardPath(entryPrice: number, pathBars: Equity[]): ForwardPathMetrics {
  if (!pathBars.length || !(entryPrice > 0)) {
    throw new Error('Forward path evaluation requires positive entry price and at least one bar');
  }
  const sorted = [...pathBars].sort((a, b) => a.date.localeCompare(b.date));
  let cumMult = 1;
  let hadSplit = false;
  let prevRef: Pick<Equity, 'close'> = { close: entryPrice };

  let maxHigh = -Infinity;
  let maxClose = -Infinity;
  let minLow = Infinity;
  let endClose = entryPrice;

  for (const bar of sorted) {
    const splitFactor = detectSplitFactor(prevRef, bar);
    if (splitFactor !== null) {
      cumMult = cumMult / splitFactor;
      hadSplit = true;
    }
    const adjHigh = bar.high * cumMult;
    const adjLow = bar.low * cumMult;
    const adjClose = bar.close * cumMult;
    if (adjHigh > maxHigh) maxHigh = adjHigh;
    if (adjClose > maxClose) maxClose = adjClose;
    if (adjLow < minLow) minLow = adjLow;
    endClose = adjClose;
    prevRef = { close: bar.close };
  }

  return {
    endClose,
    endCloseGainPct: ((endClose - entryPrice) / entryPrice) * 100,
    endCloseRsGain: endClose - entryPrice,
    maxHigh,
    maxHighGainPct: ((maxHigh - entryPrice) / entryPrice) * 100,
    maxClose,
    maxCloseGainPct: ((maxClose - entryPrice) / entryPrice) * 100,
    maxCloseRsGain: maxClose - entryPrice,
    minLow,
    maePct: ((minLow - entryPrice) / entryPrice) * 100,
    daysObserved: sorted.length,
    hadSplit,
  };
}

/**
 * Load locally cached bhavcopies strictly between `afterDate` (exclusive) and `endDate` (exclusive)
 * without making network calls, then append `endEquities` at `endDate`.
 */
export function loadCachedPathBySymbol(
  dataDir: string | undefined,
  afterDate: string,
  endDate: string,
  endEquities: Equity[],
): Map<string, Equity[]> {
  const bySymbol = new Map<string, Equity[]>();
  const appendDay = (rows: Equity[]) => {
    for (const eq of rows) {
      const key = eq.symbol.trim().toUpperCase();
      let list = bySymbol.get(key);
      if (!list) { list = []; bySymbol.set(key, list); }
      list.push(eq);
    }
  };
  if (dataDir && afterDate < endDate) {
    const isinMap = new Map<string, string>();
    const bhavDir = path.join(dataDir, 'bhav');
    let d = addDays(afterDate, 1);
    let guard = 0;
    while (d < endDate && guard < 60) {
      guard++;
      const file = path.join(bhavDir, `${d}.csv`);
      if (existsSync(file)) {
        try {
          appendDay(parseBhav(readFileSync(file, 'utf8'), d, isinMap));
        } catch {
          // Skip malformed cached day rather than aborting evaluation
        }
      }
      d = addDays(d, 1);
    }
  }
  appendDay(endEquities);
  return bySymbol;
}

interface CandidateToProcess {
  row: PastPredictionRow;
  symbol: string;
  equity: Equity;
  gainPct: number;
  isCorrect: boolean;
  horizon: 'short_term' | 'positional_30d';
  daysElapsed?: number;
  path?: ForwardPathMetrics;
}

async function processEvaluationCandidates(
  candidates: CandidateToProcess[],
  options: {
    embeddings: { embedQuery(text: string): Promise<number[]> };
    searchExa: (query: string) => Promise<{ title?: string; url: string; text: string }[]>;
    runLlm: (input: { prompt: string; system?: string }) => Promise<{ text?: string } | string>;
    milvusService?: MilvusService | null;
    currentDate: string;
    similarityThreshold: number;
    evaluationRegistry: Record<string, string>;
  },
): Promise<{
  correctCount: number;
  fortifiedCount: number;
  insertedCount: number;
  results: PredictionEvaluationResult[];
}> {
  const results: PredictionEvaluationResult[] = [];
  let correctCount = 0;
  let fortifiedCount = 0;
  let insertedCount = 0;

  const batchSize = 3;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
  await Promise.all(batch.map(async ({ row, symbol, equity: eq, gainPct, isCorrect, horizon, daysElapsed, path: fwdPath }) => {
      try {
        if (isCorrect) correctCount++;

        const endClose = fwdPath?.endClose ?? eq.close;
        const maxHigh = fwdPath?.maxHigh ?? eq.high;
        const itemResult: PredictionEvaluationResult = {
          symbol,
          name: row.name,
          predictedProbability: row.profit_probability!,
          prevClose: row.price,
          currentHigh: Math.round(maxHigh * 100) / 100,
          gainPct: Math.round(gainPct * 100) / 100,
          isCorrect,
          horizon,
          absoluteGain: Math.round(((horizon === 'positional_30d' ? (fwdPath?.maxClose ?? eq.close) : maxHigh) - row.price) * 100) / 100,
        };

        // Exa analysis & Milvus learning only for stocks predicted >= 1 month earlier (>= 28 days)
        const isEligibleForExa = (daysElapsed ?? 0) >= 28 || horizon === 'positional_30d';

        if (isEligibleForExa) {
          const symKey = symbol.toUpperCase();
          const lastEvalDate = options.evaluationRegistry[symKey];
          let recentlyEvaluated = false;
          let daysSince: number | undefined;

          if (lastEvalDate) {
            const diffMs = new Date(options.currentDate).getTime() - new Date(lastEvalDate).getTime();
            daysSince = Math.floor(diffMs / (1000 * 60 * 60 * 24));
            if (daysSince < 30) {
              recentlyEvaluated = true;
            }
          }

          if (recentlyEvaluated) {
            console.log(`[Prediction Accuracy] Skipping Exa & Milvus re-evaluation for ${symbol}; evaluated ${daysSince} days ago (< 30 days).`);
          } else {
            try {
              const exaQuery = horizon === 'positional_30d'
                ? `"${row.name}" (${symbol}) NSE India performance contract earnings brand news`
                : `"${row.name}" (${symbol}) NSE India business news contract acquisition earnings results`;
              const news = await options.searchExa(exaQuery).catch(() => []);
              const newsSnippets = news
                .map(n => n.title ? `${n.title}: ${n.text}` : n.text)
                .join('\n---\n')
                .slice(0, 3000);

              const prompt = horizon === 'positional_30d'
                ? `You are a financial market analyst evaluating 30-day positional momentum performance.
Stock: ${row.name} (${symbol})
Initial Recommendation Price: INR ${row.price}
Current High/Price after ~${daysElapsed ?? 30} days: INR ${maxHigh.toFixed(2)} (30-day move: ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(2)}%, Absolute Delta: INR ${Math.round((fwdPath?.maxClose ?? eq.close) - row.price)}${fwdPath?.hadSplit ? ', split-adjusted' : ''})
Predicted Outlook was: ${row.profit_probability} (30-day Outcome: ${isCorrect ? 'Profitable / Correct' : 'Unprofitable / Incorrect'})

Recent news / context:
${newsSnippets || 'No direct headline news detected. Technical / volume / institutional movement.'}

Task:
Extract a generic, reusable observation on why this type of stock ${isCorrect ? 'sustained a 30-day multi-week uptrend (e.g. brand equity, institutional sponsorship, structural secular tailwinds, IP moats, high traded liquidity)' : 'reversed or decayed over 30 days (e.g. low liquidity, lack of institutional ownership, operator distribution, cyclical/commodity headwinds)'}.
Do NOT mention the specific stock symbol or current date in the generic observation text.

Return ONLY a JSON object:
{
  "observation": "Clear, concise generic rule of thumb on 30-day positional momentum or risk (1-2 sentences)",
  "category": "Brand & Institutional Liquidity | Sector Thematic Supercycle | Moat & Quality Compounder | Operator Distribution | Earnings Surprise | Technical Momentum"
}`
                : `You are a financial market analyst extracting generalizable trading patterns.
Stock: ${row.name} (${symbol})
Previous Close: INR ${row.price}
Current High: INR ${eq.high} (Intraday move: ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(2)}%)
Prediction was: ${row.profit_probability} (Outcome: ${isCorrect ? 'Correct' : 'Incorrect'})

Recent news / context:
${newsSnippets || 'No direct headline news detected. Technical / volume surge.'}

Task:
Extract a generic, reusable, sector- or market-level observation, catalyst or rule of thumb that explains or correlates with this price movement (e.g. "Winning large defense or engineering contracts creates sustained positive momentum in capital goods stocks", "Acquisition of a smaller competitor in the IT services sector provides short-term positive price momentum", "Weak volume growth leads to persistent selling pressure in consumer staples").
Do NOT mention the specific stock symbol or current date in the generic observation text.

Return ONLY a JSON object:
{
  "observation": "Clear, concise generic market rule or catalyst observation (1-2 sentences)",
  "category": "M&A | Order Win | Earnings Surprise | Geopolitical | Regulatory | Macroeconomic | Technical Momentum"
}`;

              const llmResponse = await options.runLlm({ prompt });
              const textOutput = typeof llmResponse === 'string' ? llmResponse : llmResponse.text ?? '';
              const cleaned = textOutput.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
              const parsed = JSON.parse(cleaned);

              if (parsed.observation && typeof parsed.observation === 'string' && parsed.observation.length >= 20) {
                const observation = parsed.observation.trim();
                const category = String(parsed.category || (horizon === 'positional_30d' ? 'Brand & Institutional Liquidity' : 'General')).trim();
                itemResult.observation = observation;
                itemResult.category = category;

                if (options.milvusService) {
                  const vector = await options.embeddings.embedQuery(observation);
                  const matchedInsight = await options.milvusService.searchInsight(vector, 1, options.similarityThreshold, 'monthly');
                  const outcome: 'positive' | 'negative' = isCorrect ? 'positive' : 'negative';

                  if (matchedInsight) {
                    await options.milvusService.fortifyInsight(matchedInsight, symbol, options.currentDate, observation, vector, 'monthly', outcome);
                    itemResult.fortified = true;
                    fortifiedCount++;
                  } else {
                    await options.milvusService.insertInsight(vector, observation, category, options.currentDate, symbol, 'monthly', outcome);
                    itemResult.inserted = true;
                    insertedCount++;
                  }
                  options.evaluationRegistry[symKey] = options.currentDate;
                }
              }
            } catch (err) {
              console.warn(`[Prediction Accuracy] Failed to extract/vectorize insight for ${symbol}, skipping stock:`, err);
            }
          }
        } else {
          // SHORT-TERM FACT GUIDANCE:
          // Based mainly on price movements seen from our data files rather than any research.
          // The profit accuracy threshold serves as the empirical ground truth.
          const symKey = symbol.toUpperCase();
          const lastEvalDate = options.evaluationRegistry[symKey];
          let recentlyEvaluated = false;
          let daysSince: number | undefined;

          if (lastEvalDate) {
            const diffMs = new Date(options.currentDate).getTime() - new Date(lastEvalDate).getTime();
            daysSince = Math.floor(diffMs / (1000 * 60 * 60 * 24));
            if (daysSince < 7) {
              recentlyEvaluated = true;
            }
          }

          if (recentlyEvaluated) {
            console.log(`[Prediction Accuracy] Skipping short-term fact re-evaluation for ${symbol}; evaluated ${daysSince} days ago (< 7 days).`);
          } else {
            try {
              const outcome: 'positive' | 'negative' = isCorrect ? 'positive' : 'negative';
              const closeGainPct = fwdPath?.endCloseGainPct ?? (row.price > 0 ? ((endClose - row.price) / row.price) * 100 : gainPct);
              const maxCloseGainPct = fwdPath?.maxCloseGainPct ?? closeGainPct;
              const maxClose = fwdPath?.maxClose ?? endClose;
              const splitNote = fwdPath?.hadSplit ? ' [split-adjusted]' : '';
              const windowNote = fwdPath && fwdPath.daysObserved > 1 ? ` over ${fwdPath.daysObserved} trading days` : '';
              const outcomeDesc = isCorrect
                ? `Achieved short-term profit accuracy (${closeGainPct >= 0 ? '+' : ''}${closeGainPct.toFixed(2)}% end close, best close ${maxCloseGainPct >= 0 ? '+' : ''}${maxCloseGainPct.toFixed(2)}%, peak ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(2)}% from base INR ${row.price} to high INR ${maxHigh.toFixed(2)}, best close INR ${maxClose.toFixed(2)}, end close INR ${endClose.toFixed(2)}${splitNote}${windowNote}), satisfying the profit threshold.`
                : `Missed short-term profit target (${closeGainPct >= 0 ? '+' : ''}${closeGainPct.toFixed(2)}% end close, best close ${maxCloseGainPct >= 0 ? '+' : ''}${maxCloseGainPct.toFixed(2)}%, peak ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(2)}% from base INR ${row.price} to high INR ${maxHigh.toFixed(2)}, best close INR ${maxClose.toFixed(2)}, end close INR ${endClose.toFixed(2)}${splitNote}${windowNote}), failing the profit threshold.`;

              const shortTermFact = `${row.name} (${symbol}): Short-term price movement from bhavcopy data showed ${closeGainPct >= 0 ? '+' : ''}${closeGainPct.toFixed(2)}% close / ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(2)}% peak return (${outcomeDesc}) following previous ${row.profit_probability} outlook. Traded turnover: INR ${(eq.turnover / 10_000_000).toFixed(2)} Cr.`;
              const category = 'Short-Term Price Movement Fact';
              itemResult.observation = shortTermFact;
              itemResult.category = category;

              if (options.milvusService) {
                // Keep short-term empirical facts strictly isolated per (symbol, date);
                // never vector-merge unrelated stocks into one record or overwrite another stock's outcome.
                const existing = typeof options.milvusService.searchBySymbol === 'function'
                  ? await options.milvusService.searchBySymbol(symbol, 'short_term', 25)
                  : [];
                const alreadyStoredForDate = existing.some(entry => entry.last_observed_date === options.currentDate);
                if (!alreadyStoredForDate) {
                  const vector = await options.embeddings.embedQuery(shortTermFact);
                  await options.milvusService.insertInsight(vector, shortTermFact, category, options.currentDate, symbol, 'short_term', outcome);
                  itemResult.inserted = true;
                  insertedCount++;
                }
                options.evaluationRegistry[symKey] = options.currentDate;
              }
            } catch (err) {
              console.warn(`[Prediction Accuracy] Failed to record short-term price movement fact for ${symbol}:`, err);
            }
          }
        }

        results.push(itemResult);
      } catch (stockErr) {
        console.warn(`[Prediction Accuracy] Error evaluating stock ${symbol}, skipping:`, stockErr);
      }
    }));
  }

  return { correctCount, fortifiedCount, insertedCount, results };
}

export async function evaluatePreviousRun(
  options: EvaluatePreviousRunOptions,
): Promise<EvaluationSummary> {
  const thresholdPct = options.thresholdPct ?? 5.0;
  const similarityThreshold = options.similarityThreshold ?? 0.68;
  const request = options.request ?? fetch;

  const supabase = createClient(options.supabaseUrl, options.supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: request },
  });

  // Fetch recent run timestamps (avoid range filters here so short-term evaluation targets ~7 days / 5 trading days)
  let query = supabase.from('top_gainers').select('updated_at').order('updated_at', { ascending: false });
  if (options.currentRunStartedAt) {
    query = query.lt('updated_at', options.currentRunStartedAt);
  }
  const { data: latestDateRows, error: dateError } = await query.limit(250);

  if (dateError) {
    console.warn('[Prediction Accuracy] Failed to query previous runs from Supabase:', dateError.message);
    return { evaluatedCount: 0, correctCount: 0, fortifiedCount: 0, insertedCount: 0, results: [] };
  }

  if (!latestDateRows || latestDateRows.length === 0) {
    console.log('[Prediction Accuracy] No previous run found in Supabase to evaluate.');
    return { evaluatedCount: 0, correctCount: 0, fortifiedCount: 0, insertedCount: 0, results: [] };
  }

  const distinctTimestamps = [...new Set(latestDateRows.map(r => r.updated_at).filter(Boolean))];
  const currentTimeMs = new Date(options.currentDate).getTime();
  const daysFromCurrent = (ts: string) => Math.max(0, Math.round((currentTimeMs - new Date(ts).getTime()) / (1000 * 60 * 60 * 24)));
  const weekCandidates = distinctTimestamps
    .map(ts => ({ ts, days: daysFromCurrent(ts) }))
    .filter(item => item.days >= 5 && item.days <= 12)
    .sort((a, b) => Math.abs(a.days - 7) - Math.abs(b.days - 7) || b.days - a.days);
  const olderFallback = weekCandidates.length
    ? weekCandidates
    : distinctTimestamps
      .map(ts => ({ ts, days: daysFromCurrent(ts) }))
      .filter(item => item.days >= 5)
      .sort((a, b) => a.days - b.days);
  const previousRunUpdatedAt = (olderFallback[0]?.ts ?? distinctTimestamps[0])!;
  const previousRunDaysElapsed = daysFromCurrent(previousRunUpdatedAt);

  // Fetch all rows for the previous run from top_gainers (and top_losers)
  const [gainersRes, losersRes] = await Promise.all([
    supabase.from('top_gainers').select('*').eq('updated_at', previousRunUpdatedAt),
    supabase.from('top_losers').select('*').eq('updated_at', previousRunUpdatedAt),
  ]);

  const pastRows: PastPredictionRow[] = [
    ...(gainersRes.data || []),
    ...(losersRes.data || []),
  ];

  if (pastRows.length === 0) {
    console.log('[Prediction Accuracy] No stocks found for previous run timestamp:', previousRunUpdatedAt);
    return { evaluatedCount: 0, correctCount: 0, fortifiedCount: 0, insertedCount: 0, results: [] };
  }

  // Load current trading day bhavcopy (with holiday lookback if needed)
  let equities = options.currentEquities;
  if (!equities || equities.length === 0) {
    const loaded = await getLatestTradingBhav(options.bhavStore, options.currentDate);
    equities = loaded.equities;
  }

  const equityMap = new Map<string, Equity>(
    equities.map(e => [e.symbol.trim().toUpperCase(), e]),
  );

  const dataDir = options.dataDir ?? options.bhavStore?.root;
  const previousRunDate = previousRunUpdatedAt.slice(0, 10);
  const shortTermPaths = loadCachedPathBySymbol(dataDir, previousRunDate, options.currentDate, equities);

  const candidatesToEvaluate: CandidateToProcess[] = [];

  for (const row of pastRows) {
    const symbol = extractSymbolFromReportUrl(row.report_url);
    if (!symbol) continue;

    const prob = row.profit_probability?.toLowerCase();
    if (!prob || prob === 'unsure') {
      continue; // Skip null / unsure predictions
    }

    const eq = equityMap.get(symbol);
    if (!eq) continue;

    const prevClose = row.price;
    if (!prevClose || prevClose <= 0) continue;

    const pathBars = shortTermPaths.get(symbol) ?? [eq];
    const fwd = evaluateForwardPath(prevClose, pathBars);
    const gainPct = fwd.maxHighGainPct;
    const closeGainPct = fwd.endCloseGainPct;

    let isCorrect = false;
    if (prob === 'high' || prob === 'medium') {
      isCorrect = fwd.maxCloseGainPct >= thresholdPct || (fwd.maxHighGainPct >= thresholdPct && closeGainPct > 0);
    } else if (prob === 'low') {
      isCorrect = fwd.endClose <= prevClose && fwd.maxHigh <= prevClose;
    }

    candidatesToEvaluate.push({
      row,
      symbol,
      equity: eq,
      gainPct,
      isCorrect,
      horizon: 'short_term',
      daysElapsed: previousRunDaysElapsed,
      path: fwd,
    });
  }

  console.log(`[Prediction Accuracy] Evaluating ${candidatesToEvaluate.length} past predicted stocks (short-term)...`);

  const embeddings = options.embeddings ?? new CloudflareEmbeddings();
  const searchExa = options.exaSearch ?? (q => queryExaNews(q, undefined, request));
  const runLlm = options.textLlm ?? (input => callTextLlm(input));

  const evaluationRegistry = loadEvaluationRegistry(dataDir);

  const evaluationContext = {
    embeddings,
    searchExa,
    runLlm,
    milvusService: options.milvusService,
    currentDate: options.currentDate,
    similarityThreshold,
    evaluationRegistry,
  };

  const shortTermOutcome = await processEvaluationCandidates(candidatesToEvaluate, evaluationContext);

  console.log(
    `[Prediction Accuracy] Short-term Summary: ${candidatesToEvaluate.length} evaluated, ${shortTermOutcome.correctCount} correct (${candidatesToEvaluate.length ? Math.round((shortTermOutcome.correctCount / candidatesToEvaluate.length) * 100) : 0}%), ${shortTermOutcome.fortifiedCount} fortified, ${shortTermOutcome.insertedCount} inserted.`,
  );

  // Check for a historical run ~20-40 days ago to evaluate 30-day positional accuracy
  const enablePositional = options.enablePositionalEvaluation ?? true;
  let positionalSummary: EvaluationSummary['positionalSummary'];

  if (enablePositional) {
    try {
      const positionalDays = options.positionalLookbackDays ?? 30;
      const minDate = addDays(options.currentDate, -(positionalDays + 10));
      const maxDate = addDays(options.currentDate, -(positionalDays - 10));

      const { data: posDateRows } = await supabase
        .from('top_gainers')
        .select('updated_at')
        .gte('updated_at', `${minDate}T00:00:00.000Z`)
        .lte('updated_at', `${maxDate}T23:59:59.999Z`)
        .order('updated_at', { ascending: false })
        .limit(1);

      if (posDateRows && posDateRows.length > 0) {
        const posUpdatedAt = posDateRows[0]!.updated_at;
        const daysElapsed = Math.round((new Date(options.currentDate).getTime() - new Date(posUpdatedAt).getTime()) / (1000 * 60 * 60 * 24));

        if (daysElapsed >= 15 && posUpdatedAt !== previousRunUpdatedAt) {
          const [posGainersRes, posLosersRes] = await Promise.all([
            supabase.from('top_gainers').select('*').eq('updated_at', posUpdatedAt),
            supabase.from('top_losers').select('*').eq('updated_at', posUpdatedAt),
          ]);
          const posPastRows: PastPredictionRow[] = [
            ...(posGainersRes.data || []),
            ...(posLosersRes.data || []),
          ];

          const posCandidatesToEvaluate: CandidateToProcess[] = [];
          const posThresholdPct = options.positionalThresholdPct ?? 10.0;
          const posMinRupeesGain = options.positionalMinRupeesGain ?? 100;
          const posPaths = loadCachedPathBySymbol(dataDir, posUpdatedAt.slice(0, 10), options.currentDate, equities);

          for (const row of posPastRows) {
            const symbol = extractSymbolFromReportUrl(row.report_url);
            if (!symbol) continue;

            const prob = row.profit_probability?.toLowerCase();
            if (!prob || prob === 'unsure') continue;

            const eq = equityMap.get(symbol);
            if (!eq) continue;

            const prevClose = row.price;
            if (!prevClose || prevClose <= 0) continue;

            const fwd = evaluateForwardPath(prevClose, posPaths.get(symbol) ?? [eq]);
            const gainPct = fwd.maxCloseGainPct;
            const rsGain = fwd.maxCloseRsGain;

            let isCorrect = false;
            if (prob === 'high' || prob === 'medium') {
              isCorrect = gainPct >= posThresholdPct || rsGain >= posMinRupeesGain;
            } else if (prob === 'low') {
              isCorrect = fwd.endClose <= prevClose;
            }

            posCandidatesToEvaluate.push({
              row,
              symbol,
              equity: eq,
              gainPct,
              isCorrect,
              horizon: 'positional_30d',
              daysElapsed,
              path: fwd,
            });
          }

          if (posCandidatesToEvaluate.length > 0) {
            console.log(`[Prediction Accuracy] Evaluating ${posCandidatesToEvaluate.length} stocks for ~${daysElapsed}-day positional trend...`);
            const posOutcome = await processEvaluationCandidates(posCandidatesToEvaluate, evaluationContext);
            positionalSummary = {
              evaluatedCount: posCandidatesToEvaluate.length,
              correctCount: posOutcome.correctCount,
              fortifiedCount: posOutcome.fortifiedCount,
              insertedCount: posOutcome.insertedCount,
              results: posOutcome.results,
            };
            console.log(
              `[Prediction Accuracy] Positional (~30d) Summary: ${posCandidatesToEvaluate.length} evaluated, ${posOutcome.correctCount} correct (${posCandidatesToEvaluate.length ? Math.round((posOutcome.correctCount / posCandidatesToEvaluate.length) * 100) : 0}%), ${posOutcome.fortifiedCount} fortified, ${posOutcome.insertedCount} inserted.`,
            );
          }
        }
      }
    } catch (posErr) {
      console.warn('[Prediction Accuracy] Failed to evaluate 30-day positional accuracy, continuing:', posErr);
    }
  }

  saveEvaluationRegistry(evaluationRegistry, dataDir);

  return {
    evaluatedCount: candidatesToEvaluate.length,
    correctCount: shortTermOutcome.correctCount,
    fortifiedCount: shortTermOutcome.fortifiedCount,
    insertedCount: shortTermOutcome.insertedCount,
    results: shortTermOutcome.results,
    ...(positionalSummary ? { positionalSummary } : {}),
  };
}
