import { CONFIG, DatabaseClient, validateConfig } from 'freetier-deepagent-framework';
import { loadConfig } from './config.js';
import { Jobs, type Job } from './jobs.js';
import { createResearcher } from './research.js';
import { createPublisher } from './publish.js';
import { resetFrameworkState } from './neon.js';
import { createReporter, purgeReportStorage, verifyReportHosting } from './report-storage.js';
import { todayIST, addDays } from './dates.js';
import { enrichStocks } from './tradingview.js';
import { evaluatePreviousRun, extractSymbolFromReportUrl } from './prediction-accuracy.js';
import { createMilvusService } from './milvus.js';
import { BhavStore } from './bhav.js';

const IST_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });

export async function fetchRecentTopGainers(
  supabaseUrl: string,
  supabaseKey: string,
  asOfDate: string,
  maxTradingRuns = 7,
  request: typeof fetch = fetch,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!supabaseUrl || !supabaseKey) return counts;
  try {
    const endpoint = `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/top_gainers?select=report_url,updated_at&order=updated_at.desc&limit=350`;
    const res = await request(endpoint, {
      headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` },
    });
    if (!res.ok) {
      console.warn(`[Agent] Failed to query recent top_gainers (HTTP ${res.status})`);
      return counts;
    }
    const rows = await res.json() as { report_url?: string | null; updated_at?: string }[];
    const minCalendarDate = addDays(asOfDate, -14);
    const seenDates = new Set<string>();
    for (const row of rows) {
      const sym = extractSymbolFromReportUrl(row.report_url);
      if (!sym || !row.updated_at) continue;
      const runDate = IST_DATE.format(new Date(row.updated_at));
      if (runDate >= asOfDate || runDate < minCalendarDate) continue;
      if (!seenDates.has(runDate) && seenDates.size >= maxTradingRuns) break;
      seenDates.add(runDate);
      counts.set(sym, (counts.get(sym) ?? 0) + 1);
    }
  } catch (err) {
    console.warn('[Agent] Failed to query recent top_gainers for repeat suppression:', err);
  }
  return counts;
}

export interface RunAgentOptions {
  date?: string;
  config?: ReturnType<typeof loadConfig>;
}

export async function runAgent(options: RunAgentOptions = {}): Promise<Job> {
  const config = options.config ?? loadConfig();
  validateConfig();
  await verifyReportHosting(config);
  const db = new DatabaseClient(CONFIG.NEON_DATABASE_URL);
  const jobs = new Jobs({
    root: config.DATA_DIR,
    researcher: id => createResearcher(config.DATA_DIR, id),
    enrich: (stocks, id) => enrichStocks(stocks, config.DATA_DIR, id),
    resetFrameworkState: () => resetFrameworkState(db),
    publish: createPublisher(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, config.DATA_DIR),
    report: createReporter(config),
    purgeReports: () => purgeReportStorage(config).then(() => {}),
    recentSymbols: asOfDate => fetchRecentTopGainers(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, asOfDate),
    evaluatePredictions: async (job, currentEquities) => {
      try {
        const milvus = createMilvusService();
        await evaluatePreviousRun({
          supabaseUrl: config.SUPABASE_URL,
          supabaseKey: config.SUPABASE_SERVICE_ROLE_KEY,
          bhavStore: new BhavStore(config.DATA_DIR),
          currentDate: job.date,
          currentEquities,
          currentRunStartedAt: job.createdAt,
          thresholdPct: Math.max(config.PROFIT_ACCURACY_THRESHOLD_PCT, 5.0),
          similarityThreshold: config.MILVUS_SIMILARITY_THRESHOLD,
          milvusService: milvus,
        });
      } catch (err) {
        console.warn('[Agent] Prediction evaluation encountered an error, continuing without failing:', err);
      }
    },
  });
  await jobs.initialize();
  const date = options.date ?? process.argv[2] ?? todayIST();
  console.log(`Starting market research agent for date: ${date}`);
  const startedJob = await jobs.start(date);
  await jobs.wait();
  const finishedJob = (await jobs.get(startedJob.id)) ?? startedJob;
  if (finishedJob.status === 'failed') {
    throw new Error(finishedJob.error || 'Job failed');
  }
  return finishedJob;
}
