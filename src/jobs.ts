import { randomUUID } from 'node:crypto';
import { readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BhavStore, MissingBhavcopy, UnavailableHistory, screen, shortlist, shouldSuppressRepeat, type Candidate, type Equity } from './bhav.js';
import { dateValue, todayIST, addDays } from './dates.js';
import { atomicWrite, cleanupRun, initializeStorage, prune, readOptional } from './storage.js';
import { selectStocks, refreshClassification, rankStocks, type RankedStock, type Researcher, type ResearchWarning } from './research.js';
import type { Publisher } from './publish.js';
import { ACTIVE_GROUPS, loadProductionScreeningConfig, loadScreeningConfig, type ScreeningConfig } from './screening.js';
import { withResearchCache } from './research-cache.js';
import type { Reporter, ReportReference } from './reports.js';
import type { ResearchResult } from './research.js';
import { NseFundamentalsStore } from './nse-fundamentals.js';
import { researchQuality } from './research-quality.js';
import { loadSectorGuidance } from './sector-momentum.js';

export interface Job {
  id: string;
  date: string;
  createdAt: string;
  updatedAt: string;
  status: 'queued' | 'running' | 'publishing' | 'completed' | 'skipped' | 'failed';
  phase: string;
  error?: string;
  skippedReason?: string;
  baselineDate?: string;
  downloads?: number;
  nseDownloads?: { pe: number; pr: number };
  missingDates?: string[];
  settings: ScreeningConfig;
  candidates?: { gainers: number; losers: number };
  screened?: Candidate[];
  stockOutcomes?: {
    symbol: string; isin: string; price: number; priceAsOf: string;
    profitProbability: 'low' | 'medium' | 'high' | null;
    classificationReason: string; dataGapReason: string | null;
    warnings: ResearchWarning[]; failure?: { name: string; message: string };
    group: Candidate['group']; cache?: ResearchResult['cache']; report?: ReportReference;
    nse?: Candidate['nse']; rank?: number; totalPassing?: number;
    supplementalEvidence?: ResearchResult['reads'];
    evidenceQuality?: ReturnType<typeof researchQuality>;
  }[];
  results?: { gainers: RankedStock[]; losers: RankedStock[] };
  inserted?: { gainers: number; losers: number };
  allNullAlert?: boolean;
  retriedSymbols?: string[];
}
export class BusyError extends Error {}

export interface JobDependencies {
  root: string;
  researcher: (runId: string) => Researcher;
  publish: Publisher;
  report: Reporter;
  purgeReports?: () => Promise<void>;
  request?: typeof fetch;
  screeningConfig?: () => ScreeningConfig;
  resetFrameworkState: () => Promise<void>;
  enrich?: (stocks: RankedStock[], runId: string) => Promise<void>;
  evaluatePredictions?: (job: Job, currentEquities?: Equity[]) => Promise<void>;
  recentSymbols?: (asOfDate: string) => Promise<Map<string, number>>;
  researchRetryDelayMs?: number;
}

function hasUpcomingCorporateActionRisk(candidate: Candidate, asOfDate: string): boolean {
  const limitDate = addDays(asOfDate, 7);
  return (candidate.nse?.corporateActions ?? []).some(action => {
    if (action.exDate && action.exDate >= asOfDate && action.exDate <= limitDate) return true;
    return !action.exDate && action.recordDate !== null &&
      /dividend|split|bonus|right|buyback|demerger/i.test(action.purpose) &&
      action.recordDate >= asOfDate && action.recordDate <= limitDate;
  });
}

function applyPostNseSetupScore(candidate: Candidate): void {
  if (candidate.setupScore === undefined) return;
  let delta = 0;
  const pe = candidate.nse?.pe?.value ?? candidate.nse?.adjustedPe ??
    candidate.nse?.historical.pe?.value ?? candidate.nse?.historical.adjustedPe?.value ?? null;
  if (pe !== null) {
    if (pe >= 45) delta += 10;
    else if (pe >= 25) delta += 4;
    else if (pe > 0 && pe < 15) delta -= 25;
    else if (pe > 0) delta -= 15;
  }
  const mcap = candidate.nse?.marketCapCrore?.value ?? candidate.nse?.historical.marketCapCrore?.value ?? null;
  if (mcap !== null) {
    if (mcap >= 5000) delta += 8;
    else if (mcap >= 1500) delta += 4;
    else if (mcap > 0) delta -= 10;
  }
  const deliv = candidate.deliveryPercent;
  if (deliv !== undefined && pe !== null) {
    if (deliv >= 35 && pe >= 40) delta += 8;
    else if (deliv < 25 && pe > 0 && pe < 30) delta -= 12;
  }
  if (shouldSuppressRepeat(candidate, pe)) delta -= 25;
  else if ((candidate.recentRepeatCount ?? 0) > 0) delta -= 5;
  candidate.setupScore = Math.max(0, Math.min(100, Math.round(candidate.setupScore + delta)));
}

export class Jobs {
  private active?: string;
  private inFlight?: Promise<void>;
  constructor(private deps: JobDependencies) {}

  async initialize(): Promise<void> {
    await initializeStorage(this.deps.root);
    if (await readOptional(path.join(this.deps.root, '.run.lock'))) {
      console.warn('An existing disk run lock was found; leaving prior run records unchanged.');
      return;
    }
    // A prior crash may have left queued/running jobs, but must never trigger automatic publication.
    for (const file of await readdir(path.join(this.deps.root, 'runs'))) {
      if (!/^\d{4}-\d{2}-\d{2}\.[a-f0-9-]{36}\.json$/.test(file)) continue;
      const contents = await readOptional(path.join(this.deps.root, 'runs', file));
      if (!contents) continue;
      const job = JSON.parse(contents.toString()) as Job;
      if (['queued', 'running', 'publishing'].includes(job.status)) {
        job.status = 'failed';
        job.error = 'Process interrupted. If phase was publishing, inspect disk publication progress and reconcile Supabase rows before retrying; an insert may already have committed.';
        await this.save(job);
      }
    }
  }

  private file(job: Pick<Job, 'id' | 'createdAt'>, extension = 'json'): string {
    return path.join(this.deps.root, 'runs', `${todayIST(new Date(job.createdAt))}.${job.id}.${extension}`);
  }

  private async save(job: Job): Promise<void> {
    job.updatedAt = new Date().toISOString();
    await atomicWrite(this.file(job), JSON.stringify(job, null, 2));
  }

  async start(date = todayIST()): Promise<Job> {
    dateValue(date);
    if (date > todayIST()) throw new Error('Analysis date cannot be in the future');
    if (this.active) throw new BusyError(`Run ${this.active} is already active`);
    const settings = (this.deps.screeningConfig ?? loadProductionScreeningConfig)();
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const job: Job = { id, date, createdAt, updatedAt: createdAt, settings, status: 'queued', phase: 'queued' };
    this.active = id;
    try {
      await writeFile(path.join(this.deps.root, '.run.lock'), JSON.stringify({ id, pid: process.pid, createdAt }), {
        flag: 'wx', mode: 0o600,
      });
    } catch (error) {
      this.active = undefined;
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new BusyError('Disk run lock exists. Another process may be running; inspect data/.run.lock before removing a stale lock.');
      }
      throw error;
    }
    try {
      await this.save(job);
    } catch (error) {
      this.active = undefined;
      await unlink(path.join(this.deps.root, '.run.lock'));
      throw error;
    }
    const response = { ...job };
    this.inFlight = this.execute(job).finally(async () => {
      await unlink(path.join(this.deps.root, '.run.lock'));
      this.active = undefined;
    }).catch(error => {
      console.error(JSON.stringify({ event: 'job_persistence_error', runId: id, error: String(error) }));
    });
    return response;
  }

  async wait(): Promise<void> {
    await this.inFlight;
  }

  async get(id: string): Promise<Job | undefined> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return undefined;
    const files = await readdir(path.join(this.deps.root, 'runs'));
    const file = files.find(name => name.endsWith(`.${id}.json`));
    if (!file) return undefined;
    const contents = await readOptional(path.join(this.deps.root, 'runs', file));
    return contents ? JSON.parse(contents.toString()) as Job : undefined;
  }

  /** Run screening, concurrent research/enrichment, reporting and publication in order. */
  private async execute(job: Job): Promise<void> {
    const store = new BhavStore(this.deps.root, this.deps.request);
    const fundamentals = new NseFundamentalsStore(this.deps.root, this.deps.request);
    try {
      job.status = 'running';
      job.phase = 'resetting_framework';
      await this.save(job);
      await this.deps.resetFrameworkState();
      console.info(JSON.stringify({ event: 'framework_state_cleared', runId: job.id }));
      job.phase = 'downloading';
      await this.save(job);
      await prune(this.deps.root, todayIST());
      const history = await store.history(job.date, job.settings);
      job.baselineDate = history.baseline;
      if (store.missingDates.length) {
        console.warn(JSON.stringify({
          event: 'missing_archive_dates', runId: job.id, dates: store.missingDates,
          explanation: 'NSE returned 404; these dates are omitted, not assumed to be confirmed holidays.',
        }));
      }
      // Enrich signal-day equities with NSE delivery % (`DELIV_PER`) from sec_bhavdata_full (non-fatal single cached file).
      const deliveryMap = await store.loadDeliveryMap(job.date);
      if (deliveryMap.size > 0) {
        for (const eq of history.current) {
          const deliv = deliveryMap.get(eq.symbol.trim().toUpperCase());
          if (deliv !== undefined && eq.deliveryPercent === undefined) {
            eq.deliveryPercent = deliv;
          }
        }
      }
      const candidates = screen(history, job.settings);
      // Load high-level NSE sectoral momentum banner (2 tiny cached CSVs, zero per-stock calls, non-fatal).
      const sectorBaselineDate = history.contextDates && history.contextDates.length >= 2
        ? history.contextDates[Math.max(0, history.contextDates.length - 21)]
        : history.baseline < job.date ? history.baseline : undefined;
      const sectorGuidance = await loadSectorGuidance(this.deps.root, job.date, sectorBaselineDate, this.deps.request);
      if (sectorGuidance) {
        for (const candidate of candidates) {
          candidate.sectorGuidance = sectorGuidance.summaryLine;
        }
        console.info(JSON.stringify({
          event: 'sector_guidance_loaded',
          runId: job.id,
          asOfDate: sectorGuidance.asOfDate,
          baselineDate: sectorGuidance.baselineDate,
          niftyPct: sectorGuidance.niftyLookbackPct,
          hot: sectorGuidance.hotSectors.map(s => `${s.label}:${s.changeLookbackPct}%`),
          weak: sectorGuidance.weakSectors.map(s => `${s.label}:${s.changeLookbackPct}%`),
        }));
      }
      job.screened = candidates;
      job.stockOutcomes = [];
      job.downloads = store.downloads;
      job.missingDates = store.missingDates;
      job.candidates = {
        gainers: candidates.filter(c => c.group === 'gainers').length,
        losers: candidates.filter(c => c.group === 'losers').length,
      };
      job.phase = 'loading_nse_fundamentals';
      await this.save(job);
      const isCleanClose = job.settings.gainers.screenMode === 'clean_close';
      let pool = candidates;
      if (this.deps.recentSymbols) {
        const recentCounts = await this.deps.recentSymbols(job.date);
        for (const candidate of candidates) {
          const count = recentCounts.get(candidate.symbol.toUpperCase()) ?? 0;
          if (count > 0) candidate.recentRepeatCount = count;
        }
      }
      const candidatesToLoad = isCleanClose
        ? pool.slice().sort((a, b) => (b.setupScore ?? b.changePercent) - (a.setupScore ?? a.changePercent) ||
          a.symbol.localeCompare(b.symbol) || a.isin.localeCompare(b.isin)).slice(0, 60)
        : (() => {
          const selected = shortlist(pool);
          return [...selected.gainers, ...selected.losers];
        })();
      const contexts = await fundamentals.contexts(history, candidatesToLoad);
      for (const candidate of candidatesToLoad) {
        candidate.nse = contexts.get(candidate.isin);
        applyPostNseSetupScore(candidate);
      }
      let activeCandidates = pool;
      if (isCleanClose) {
        const eligible = pool.filter(c => !shouldSuppressRepeat(c) && !hasUpcomingCorporateActionRisk(c, job.date));
        if (eligible.length >= Math.min(5, pool.length)) {
          activeCandidates = eligible;
        } else {
          const withoutExDate = pool.filter(c => !hasUpcomingCorporateActionRisk(c, job.date));
          if (withoutExDate.length >= Math.min(5, pool.length)) activeCandidates = withoutExDate;
        }
      }
      job.nseDownloads = fundamentals.downloads;
      job.phase = 'researching';
      await this.save(job);
      const researcher = withResearchCache(
        this.deps.root, job.settings.lookbackDays, job.id, this.deps.researcher(job.id),
      );
      const results = await selectStocks(activeCandidates, researcher, async (candidate, research, stock) => {
        console.log(JSON.stringify({
          event: 'stock_assessment', runId: job.id, symbol: candidate.symbol,
          group: candidate.group, profitProbability: research.assessment.profitProbability,
          reasons: research.assessment.reasons, risks: research.assessment.risks,
          classificationReason: research.assessment.classificationReason, dataGapReason: research.assessment.dataGapReason,
          warnings: research.assessment.warnings ?? [], failure: research.failure,
          cache: research.cache, rank: stock.rank, totalPassing: stock.totalPassing,
        }));
        job.stockOutcomes!.push({
          symbol: candidate.symbol, isin: candidate.isin, price: candidate.price, priceAsOf: candidate.asOfDate,
          profitProbability: research.assessment.profitProbability,
          classificationReason: research.assessment.classificationReason, dataGapReason: research.assessment.dataGapReason,
          warnings: research.assessment.warnings ?? [], failure: research.failure,
          group: candidate.group, cache: research.cache, nse: candidate.nse,
          rank: stock.rank, totalPassing: stock.totalPassing,
        });
        await this.save(job);
      }, job.id);

      const isTimeoutFailure = (s: RankedStock) =>
        s.research.failure?.name === 'ResearchLimitError' ||
        /deadline exceeded|timeout|timed out/i.test(s.research.failure?.message ?? '');

      // Outage recovery: only retry fast transient failures (never 360s timeouts),
      // and probe 1 stock first so a persistent outage aborts immediately instead of stalling for hours.
      const failedGainers = results.gainers.filter(s => Boolean(s.research.failure));
      const retryableFailures = failedGainers.filter(s => !isTimeoutFailure(s));
      const timeoutCount = failedGainers.length - retryableFailures.length;
      if (results.gainers.length >= 2 && timeoutCount > 0 && retryableFailures.length === 0) {
        console.warn(JSON.stringify({
          event: 'research_outage_retry_skipped_timeout', runId: job.id, date: job.date,
          timeoutCount, total: results.gainers.length,
        }));
      } else if (results.gainers.length >= 2 && retryableFailures.length >= Math.ceil(results.gainers.length * 0.5)) {
        const delayMs = this.deps.researchRetryDelayMs ?? 15_000;
        console.warn(JSON.stringify({
          event: 'research_outage_retry_started', runId: job.id, date: job.date,
          failedCount: retryableFailures.length, skippedTimeouts: timeoutCount, total: results.gainers.length, delayMs,
        }));
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        const probeCandidate = retryableFailures[0]!.candidate;
        const probeResults = await selectStocks([probeCandidate], researcher, async () => {}, job.id, 1);
        const probeStock = probeResults.gainers[0];
        const probeRecovered = Boolean(probeStock && (!probeStock.research.failure || probeStock.research.assessment.profitProbability !== null));
        if (!probeRecovered) {
          job.retriedSymbols = [probeCandidate.symbol];
          console.warn(JSON.stringify({
            event: 'research_outage_retry_aborted', runId: job.id, date: job.date,
            probeSymbol: probeCandidate.symbol,
            probeFailure: probeStock?.research.failure ?? null,
          }));
        } else {
          const restCandidates = retryableFailures.slice(1).map(s => s.candidate);
          const restResults = restCandidates.length
            ? await selectStocks(restCandidates, researcher, async () => {}, job.id, 1)
            : { gainers: [], losers: [] };
          const allRetried = [probeStock!, ...restResults.gainers];
          job.retriedSymbols = allRetried.map(s => s.candidate.symbol);
          const retryMap = new Map(allRetried.map(s => [s.candidate.isin, s]));
          let recovered = 0;
          for (let i = 0; i < results.gainers.length; i++) {
            const orig = results.gainers[i]!;
            const retried = retryMap.get(orig.candidate.isin);
            if (retried && (!retried.research.failure || retried.research.assessment.profitProbability !== null)) {
              results.gainers[i] = { ...retried, rank: orig.rank, totalPassing: orig.totalPassing };
              recovered++;
            }
          }
          console.info(JSON.stringify({
            event: 'research_outage_retry_finished', runId: job.id, date: job.date,
            attempted: allRetried.length, recovered,
          }));
        }
      }

      if (results.gainers.length >= 2 && results.gainers.every(s => s.research.assessment.profitProbability === null)) {
        job.allNullAlert = true;
        const failureCount = results.gainers.filter(s => Boolean(s.research.failure)).length;
        console.error(JSON.stringify({
          event: 'research_all_null_alert', runId: job.id, date: job.date,
          count: results.gainers.length, failureCount,
          failureSample: results.gainers.find(s => s.research.failure)?.research.failure ?? null,
        }));
      }

      job.phase = 'enriching';
      await this.save(job);
      if (this.deps.enrich) await this.deps.enrich([...results.gainers, ...results.losers], job.id);
      for (const stock of [...results.gainers, ...results.losers]) {
        refreshClassification(stock, Date.now(), job.id);
      }
      results.gainers = rankStocks(results.gainers);
      if (ACTIVE_GROUPS.includes('losers')) {
        results.losers = rankStocks(results.losers);
      }
      for (const outcome of job.stockOutcomes) {
        const stock = [...results.gainers, ...results.losers].find(stock =>
          stock.candidate.isin === outcome.isin && stock.candidate.group === outcome.group);
        if (stock) {
          outcome.rank = stock.rank;
          outcome.profitProbability = stock.research.assessment.profitProbability;
          outcome.classificationReason = stock.research.assessment.classificationReason;
          outcome.dataGapReason = stock.research.assessment.dataGapReason;
          outcome.warnings = stock.research.assessment.warnings ?? [];
          outcome.failure = stock.research.failure;
          outcome.supplementalEvidence = stock.research.reads.filter(read => read.kind === 'exa' || read.kind === 'scrape');
          outcome.evidenceQuality = researchQuality(stock);
        }
      }
      job.results = results;
      job.phase = 'reporting';
      await this.save(job);
      if (this.deps.purgeReports) {
        try {
          await this.deps.purgeReports();
        } catch (error) {
          console.warn('Report purge warning, proceeding with reporting:', error);
        }
      }
      const stocks = [...results.gainers, ...results.losers];
      const requestedPoints = 22;
      const prices = await store.chartPrices(history, stocks.map(stock => stock.candidate), requestedPoints);
      job.downloads = store.downloads;
      job.missingDates = store.missingDates;
      for (const stock of stocks) {
        const points = prices.get(stock.candidate.isin) ?? [];
        if (points.length < requestedPoints) console.warn(JSON.stringify({
          event: 'report_history_incomplete', runId: job.id, symbol: stock.candidate.symbol,
          requested: requestedPoints, available: points.length,
        }));
        stock.report = await this.deps.report(stock, job.id, points, requestedPoints);
        const outcome = job.stockOutcomes.find(outcome =>
          outcome.isin === stock.candidate.isin && outcome.group === stock.candidate.group);
        if (outcome) outcome.report = stock.report;
        await this.save(job);
      }
      if (this.deps.evaluatePredictions) {
        job.phase = 'evaluating_predictions';
        await this.save(job);
        try {
          await this.deps.evaluatePredictions(job, history.current);
        } catch (error) {
          console.warn('[Jobs] Error during evaluatePredictions:', error);
        }
      }
      job.status = 'publishing';
      job.phase = 'publishing';
      await this.save(job);
      await this.deps.publish(results, job.id);
      job.status = 'completed';
      job.phase = 'cleaning';
      job.inserted = { gainers: results.gainers.length, losers: results.losers.length };
      delete job.results;
      await this.save(job);
      await cleanupRun(this.deps.root, job.date, job.id);
      job.phase = 'completed';
      await this.save(job);
      console.log(JSON.stringify({
        event: 'run_completed', runId: job.id, gainers: results.gainers.length, losers: results.losers.length,
        unsure: job.stockOutcomes.filter(outcome => outcome.profitProbability === null).length,
        researchFailures: job.stockOutcomes.filter(outcome => outcome.failure).length,
      }));
    } catch (error) {
      job.nseDownloads = fundamentals.downloads;
      job.downloads = store.downloads;
      job.missingDates = store.missingDates;
      if (error instanceof MissingBhavcopy || error instanceof UnavailableHistory) {
        job.status = 'skipped';
        job.phase = 'skipped';
        job.skippedReason = error.message;
        await this.save(job);
        console.info(JSON.stringify({ event: 'run_skipped', runId: job.id, date: job.date, reason: job.skippedReason }));
      } else {
        job.status = 'failed';
        job.error = error instanceof Error ? error.message : String(error);
        await this.save(job);
        console.error(JSON.stringify({ event: 'run_failed', runId: job.id, phase: job.phase, error: job.error }));
      }
    } finally {
      await prune(this.deps.root, todayIST());
    }
  }
}
