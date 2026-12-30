import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { unzipSync, strFromU8 } from 'fflate';
import { addDays, dateValue } from './dates.js';
import { defaultNseFetch } from './proxy.js';
import { atomicWrite, readOptional } from './storage.js';
import { ACTIVE_GROUPS, loadScreeningConfig, SHORTLIST_SIZE, withinPrice, withinTurnover, type ScreeningConfig } from './screening.js';
import type { NseFundamentals } from './nse-fundamentals.js';
import { calculatePriceSignals, type PriceSignals } from './price-signals.js';

export interface Equity {
  symbol: string;
  isin: string;
  name: string;
  date: string;
  open?: number;
  prevClose?: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  turnover: number;
  deliveryPercent?: number;
}

export interface Candidate {
  nse?: NseFundamentals;
  priceSignals?: PriceSignals;
  symbol: string;
  isin: string;
  name: string;
  group: 'gainers' | 'losers';
  threshold: number;
  minPrice: number;
  maxPrice: number;
  price: number;
  change: number;
  changePercent: number;
  baselineDate: string;
  asOfDate: string;
  averageVolume: number;
  volumeRatio: number;
  averageTurnover: number;
  averageTurnoverCr?: number;
  volatility: number;
  observations: number;
  closeChange1dPercent?: number;
  closeLocInRange?: number;
  tightRange10dPercent?: number;
  prior5dReturnPercent?: number;
  prior20dReturnPercent?: number;
  volumeRatio20d?: number;
  turnover20dCr?: number;
  gapTodayPercent?: number;
  upperWickPercent?: number;
  deliveryPercent?: number;
  signalLow?: number;
  sectorGuidance?: string;
  marketBreadthPercent?: number;
  setupScore?: number;
  recentRepeatCount?: number;
  insightFortified?: number;
  negativeInsightFortified?: number;
  insightText?: string;
  shortTermGuidance?: string;
  monthlyGuidance?: string;
}

export interface PricePoint {
  date: string;
  open?: number;
  close: number;
  high?: number;
}

export interface BhavHistory {
  dates?: string[];
  missingDates?: string[];
  current: Equity[];
  days: Equity[][];
  baseline: string;
  contextDays?: Equity[][];
  contextDates?: string[];
  marketBreadth?: { positive10dPercent: number; totalEligible: number };
}

export class MissingBhavcopy extends Error {}
export class UnavailableHistory extends Error {}

export function archiveUrl(date: string): string {
  dateValue(date);
  if (date >= '2024-07-08') {
    return `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${date.replaceAll('-', '')}_F_0000.csv.zip`;
  }
  const d = dateValue(date);
  const month = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase();
  return `https://nsearchives.nseindia.com/content/historical/EQUITIES/${date.slice(0, 4)}/${month}/cm${date.slice(8)}${month}${date.slice(0, 4)}bhav.csv.zip`;
}

export function fallbackArchiveUrl(date: string): string {
  dateValue(date);
  const stamp = date.slice(8, 10) + date.slice(5, 7) + date.slice(0, 4);
  return `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${stamp}.csv`;
}

export function parseBhavDate(text: string): string {
  const trimmed = text.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    dateValue(trimmed);
    return trimmed;
  }
  const match = /^(\d{2})[ -]([A-Za-z]{3})[ -](\d{4})$/.exec(trimmed);
  if (match) {
    const monthIndex = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
      .indexOf(match[2]!.toUpperCase()) + 1;
    if (monthIndex) {
      const parsed = `${match[3]}-${String(monthIndex).padStart(2, '0')}-${match[1]}`;
      dateValue(parsed);
      return parsed;
    }
  }
  const utcDate = new Date(`${trimmed} UTC`);
  if (!Number.isNaN(utcDate.getTime())) {
    const iso = utcDate.toISOString().slice(0, 10);
    dateValue(iso);
    return iso;
  }
  throw new Error(`Invalid bhavcopy date: ${text}`);
}

export function parseBhav(csv: string, date: string, isinMap?: Map<string, string>): Equity[] {
  const rows: Record<string, string>[] = parse(csv, {
    columns: (headers: string[]) => headers.map(h => h.trim()),
    bom: true, skip_empty_lines: true, trim: true,
  });
  if (!rows.length) throw new Error(`Empty bhavcopy for ${date}`);
  const modern = 'TckrSymb' in rows[0]!;
  const secFull = 'DATE1' in rows[0]! && 'TURNOVER_LACS' in rows[0]!;
  const required = modern
    ? ['TckrSymb', 'ISIN', 'SctySrs', 'TradDt', 'ClsPric', 'HghPric', 'LwPric', 'TtlTradgVol', 'TtlTrfVal']
    : secFull
      ? ['SYMBOL', 'SERIES', 'DATE1', 'CLOSE_PRICE', 'HIGH_PRICE', 'LOW_PRICE', 'TTL_TRD_QNTY', 'TURNOVER_LACS']
      : ['SYMBOL', 'ISIN', 'SERIES', 'TIMESTAMP', 'CLOSE', 'HIGH', 'LOW', 'TOTTRDQTY', 'TOTTRDVAL'];
  for (const header of required) {
    if (!(header in rows[0]!)) throw new Error(`Missing bhavcopy column ${header}`);
  }
  const number = (row: Record<string, string>, key: string): number => {
    const raw = row[key];
    if (!raw?.trim()) throw new Error(`Empty ${key} for ${row.TckrSymb ?? row.SYMBOL}`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${key}: ${raw}`);
    return value;
  };
  const seen = new Set<string>();
  const result: Equity[] = [];
  for (const row of rows) {
    if (row[modern ? 'SctySrs' : 'SERIES'] !== 'EQ') continue;
    if (modern && row.FinInstrmTp && row.FinInstrmTp !== 'STK') continue;
    const rowDate = modern
      ? row.TradDt?.slice(0, 10)
      : parseBhavDate(row[secFull ? 'DATE1' : 'TIMESTAMP']!);
    if (rowDate !== date) throw new Error(`Bhavcopy date mismatch: expected ${date}, got ${rowDate}`);
    const symbol = row[modern ? 'TckrSymb' : 'SYMBOL']!;
    let isin = row.ISIN?.trim();
    if (!isin && isinMap?.has(symbol)) {
      isin = isinMap.get(symbol)!;
    }
    if (!isin) {
      isin = `IN${createHash('sha256').update(symbol).digest('hex').slice(0, 10).toUpperCase()}`;
    }
    if (isinMap && row.ISIN?.trim() && !isinMap.has(symbol)) {
      isinMap.set(symbol, row.ISIN.trim());
    }
    if (!symbol || !/^IN[A-Z0-9]{10}$/.test(isin) || seen.has(isin)) {
      throw new Error(`Invalid or duplicate equity identity: ${symbol}/${isin}`);
    }
    seen.add(isin);
    const openKey = modern ? 'OpnPric' : secFull ? 'OPEN_PRICE' : 'OPEN';
    const rawOpen = row[openKey]?.trim();
    const parsedOpen = rawOpen ? Number(rawOpen) : NaN;
    const prevCloseKey = modern ? 'PrvsClsgPric' : secFull ? 'PREV_CLOSE' : 'PREVCLOSE';
    const rawPrevClose = row[prevCloseKey]?.trim();
    const parsedPrevClose = rawPrevClose ? Number(rawPrevClose) : NaN;
    const rawDeliv = secFull ? row.DELIV_PER?.trim() : undefined;
    const parsedDeliv = rawDeliv && !/^(?:|-|--|NA|N\/A)$/i.test(rawDeliv) ? Number(rawDeliv) : NaN;
    const equity: Equity = {
      symbol, isin, name: row.FinInstrmNm || symbol, date,
      ...(Number.isFinite(parsedOpen) && parsedOpen > 0 ? { open: parsedOpen } : {}),
      ...(Number.isFinite(parsedPrevClose) && parsedPrevClose > 0 ? { prevClose: parsedPrevClose } : {}),
      ...(Number.isFinite(parsedDeliv) && parsedDeliv >= 0 && parsedDeliv <= 100 ? { deliveryPercent: parsedDeliv } : {}),
      close: number(row, modern ? 'ClsPric' : secFull ? 'CLOSE_PRICE' : 'CLOSE'),
      high: number(row, modern ? 'HghPric' : secFull ? 'HIGH_PRICE' : 'HIGH'),
      low: number(row, modern ? 'LwPric' : secFull ? 'LOW_PRICE' : 'LOW'),
      volume: number(row, modern ? 'TtlTradgVol' : secFull ? 'TTL_TRD_QNTY' : 'TOTTRDQTY'),
      turnover: secFull ? number(row, 'TURNOVER_LACS') * 100_000 : number(row, modern ? 'TtlTrfVal' : 'TOTTRDVAL'),
    };
    if (equity.volume === 0) continue;
    if (equity.low > equity.high || equity.close < equity.low || equity.close > equity.high) {
      throw new Error(`Inconsistent OHLC for ${symbol}`);
    }
    result.push(equity);
  }
  if (!result.length) throw new Error(`No EQ equities in bhavcopy ${date}`);
  return result;
}

/**
 * Parse NSE `sec_bhavdata_full` CSV for per-symbol delivery percentage (`DELIV_PER`).
 * Returns an empty map if the file is not a `sec_bhavdata_full` CSV or has no usable `DELIV_PER` column.
 */
export function parseDeliveryPercents(csv: string, expectedDate?: string): Map<string, number> {
  const result = new Map<string, number>();
  const trimmed = csv.trim();
  if (!trimmed || trimmed.startsWith('<')) return result;
  const rows: Record<string, string>[] = parse(csv, {
    columns: (headers: string[]) => headers.map(h => h.trim()),
    bom: true, skip_empty_lines: true, trim: true,
  });
  if (!rows.length || !('SYMBOL' in rows[0]!) || !('DELIV_PER' in rows[0]!)) return result;
  for (const row of rows) {
    if (row.SERIES && row.SERIES !== 'EQ') continue;
    if (expectedDate && row.DATE1) {
      try {
        if (parseBhavDate(row.DATE1) !== expectedDate) return new Map();
      } catch {
        return new Map();
      }
    }
    const symbol = row.SYMBOL?.trim().toUpperCase();
    const raw = row.DELIV_PER?.trim();
    if (!symbol || !raw || /^(?:|-|--|NA|N\/A)$/i.test(raw)) continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0 && value <= 100) {
      result.set(symbol, value);
    }
  }
  return result;
}

const NSE_BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nseindia.com/',
};

function isRetryableNseStatus(status: number): boolean {
  return status === 403 || status === 429 || status >= 500;
}

export class BhavStore {
  downloads = 0;
  missingDates: string[] = [];
  isinMap = new Map<string, string>();

  constructor(
    public readonly root: string,
    private request: typeof fetch = defaultNseFetch,
    private retryDelayMs = 1_500,
  ) {}

  private async sleepRetry(): Promise<void> {
    if (this.retryDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.retryDelayMs));
    }
  }

  async load(date: string): Promise<Equity[]> {
    const file = path.join(this.root, 'bhav', `${date}.csv`);
    const cached = await readOptional(file);
    if (cached) return parseBhav(cached.toString('utf8'), date, this.isinMap);
    const stamp = date.slice(8, 10) + date.slice(5, 7) + date.slice(0, 4);
    const fallbackCached = await readOptional(path.join(this.root, 'bhav', `sec_bhavdata_full_${stamp}.csv`));
    if (fallbackCached) return parseBhav(fallbackCached.toString('utf8'), date, this.isinMap);
    if (this.downloads >= 31) throw new Error('31 bhavcopy download limit reached');
    let response = await this.request(archiveUrl(date), {
      headers: { ...NSE_BROWSER_HEADERS, Accept: 'application/zip,*/*' },
      signal: AbortSignal.timeout(45_000),
    });
    if (isRetryableNseStatus(response.status)) {
      await this.sleepRetry();
      response = await this.request(archiveUrl(date), {
        headers: { ...NSE_BROWSER_HEADERS, Accept: 'application/zip,*/*' },
        signal: AbortSignal.timeout(45_000),
      });
    }
    if (response.status === 404 || isRetryableNseStatus(response.status)) {
      const primaryStatus = response.status;
      const fallbackResponse = await this.request(fallbackArchiveUrl(date), {
        headers: { ...NSE_BROWSER_HEADERS, Accept: 'text/csv,application/zip,*/*' },
        signal: AbortSignal.timeout(45_000),
      });
      if (fallbackResponse.status === 404) {
        if (primaryStatus === 404) {
          if (!this.missingDates.includes(date)) this.missingDates.push(date);
          throw new MissingBhavcopy(`No NSE bhavcopy for ${date}`);
        }
        throw new Error(`NSE download failed for ${date}: HTTP ${primaryStatus}`);
      }
      if (!fallbackResponse.ok) throw new Error(`NSE download failed for ${date}: HTTP ${fallbackResponse.status}`);
      this.downloads++;
      const buffer = new Uint8Array(await fallbackResponse.arrayBuffer());
      if (buffer.byteLength > 20_000_000) throw new Error('NSE archive exceeds size limit');
      let csv: string;
      if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4B && buffer[2] === 0x03 && buffer[3] === 0x04) {
        const entries = unzipSync(buffer, { filter: entry => entry.name.endsWith('.csv') && entry.originalSize <= 60_000_000 });
        const csvFiles = Object.entries(entries).filter(([name]) => name.endsWith('.csv'));
        if (csvFiles.length !== 1) throw new Error(`Expected one CSV in NSE archive for ${date}`);
        csv = strFromU8(csvFiles[0]![1]);
      } else {
        csv = Buffer.from(buffer).toString('utf8');
      }
      if (csv.trim().startsWith('<') || csv.trim().startsWith('<!DOCTYPE')) {
        this.downloads--;
        if (primaryStatus === 404) {
          if (!this.missingDates.includes(date)) this.missingDates.push(date);
          throw new MissingBhavcopy(`No NSE bhavcopy for ${date}`);
        }
        throw new Error(`NSE download failed for ${date}: HTTP ${primaryStatus}`);
      }
      try {
        const rows = parseBhav(csv, date, this.isinMap);
        await atomicWrite(file, csv);
        return rows;
      } catch (err) {
        if (err instanceof Error && (err.message.includes('Bhavcopy date mismatch') || err.message.includes('No EQ equities'))) {
          this.downloads--;
          if (primaryStatus === 404) {
            if (!this.missingDates.includes(date)) this.missingDates.push(date);
            throw new MissingBhavcopy(`No NSE bhavcopy for ${date}`);
          }
          throw new Error(`NSE download failed for ${date}: HTTP ${primaryStatus}`);
        }
        throw err;
      }
    }
    if (!response.ok) throw new Error(`NSE download failed for ${date}: HTTP ${response.status}`);
    this.downloads++;
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > 20_000_000) throw new Error('NSE archive exceeds size limit');
    const entries = unzipSync(buffer, { filter: entry => entry.name.endsWith('.csv') && entry.originalSize <= 60_000_000 });
    const csvFiles = Object.entries(entries).filter(([name]) => name.endsWith('.csv'));
    if (csvFiles.length !== 1) throw new Error(`Expected one CSV in NSE archive for ${date}`);
    const csv = strFromU8(csvFiles[0]![1]);
    const rows = parseBhav(csv, date, this.isinMap);
    await atomicWrite(file, csv);
    return rows;
  }

  async loadDeliveryMap(date: string): Promise<Map<string, number>> {
    dateValue(date);
    const stamp = date.slice(8, 10) + date.slice(5, 7) + date.slice(0, 4);
    const cacheFile = path.join(this.root, 'bhav', `sec_bhavdata_full_${stamp}.csv`);
    const cached = await readOptional(cacheFile);
    if (cached) {
      try {
        return parseDeliveryPercents(cached.toString('utf8'), date);
      } catch {
        return new Map();
      }
    }
    try {
      const response = await this.request(fallbackArchiveUrl(date), {
        headers: { ...NSE_BROWSER_HEADERS, Accept: 'text/csv,application/zip,*/*' },
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) {
        console.warn(JSON.stringify({ event: 'delivery_map_unavailable', date, status: response.status }));
        return new Map();
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength > 20_000_000) return new Map();
      const csv = (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4B && buffer[2] === 0x03 && buffer[3] === 0x04)
        ? strFromU8(Object.values(unzipSync(buffer, { filter: entry => entry.name.endsWith('.csv') && entry.originalSize <= 60_000_000 }))[0]!)
        : Buffer.from(buffer).toString('utf8');
      const map = parseDeliveryPercents(csv, date);
      if (map.size > 0) {
        await atomicWrite(cacheFile, csv);
      }
      return map;
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'delivery_map_error', date,
        error: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
      }));
      return new Map();
    }
  }

  async history(date: string, settings = loadScreeningConfig()): Promise<BhavHistory> {
    const current = (await this.load(date)).filter(row =>
      ACTIVE_GROUPS.some(group => withinPrice(row.close, settings[group])));
    const ids = new Set(current.map(row => row.isin));
    // Always download 30 days back regardless of screening lookbackDays.
    const downloadDays = 30;
    const downloadTarget = addDays(date, -downloadDays);
    const screenTarget = addDays(date, -settings.lookbackDays);
    const target = downloadTarget < screenTarget ? downloadTarget : screenTarget;
    const loadedDays = new Map<string, Equity[]>();
    for (let day = target; day < date; day = addDays(day, 1)) {
      try {
        const rows = await this.load(day);
        loadedDays.set(day, rows);
      } catch (error) {
        if (!(error instanceof MissingBhavcopy)) throw error;
      }
    }
    // Find the screening baseline: first trading day on or after screenTarget
    let baseline: string | undefined;
    for (const [day] of loadedDays) {
      if (day >= screenTarget) {
        baseline = day;
        break;
      }
    }
    if (!baseline && loadedDays.size > 0) {
      baseline = [...loadedDays.keys()].at(-1);
    }
    if (!baseline) throw new UnavailableHistory(`No historical bhavcopy available on or after ${target} and before ${date}; ${settings.lookbackDays}-day comparison skipped`);
    const days: Equity[][] = [];
    const dates: string[] = [];
    const contextDays: Equity[][] = [];
    const contextDates: string[] = [];
    const loadedArray = [...loadedDays.entries()];
    for (const [day, rows] of loadedArray) {
      const filtered = rows.filter(row => ids.has(row.isin));
      contextDays.push(filtered);
      contextDates.push(day);
      if (day >= baseline) {
        days.push(filtered);
        dates.push(day);
      }
    }
    days.push(current);
    dates.push(date);
    contextDays.push(current);
    contextDates.push(date);

    // Compute 10-trading-day market breadth across price-eligible liquid equities
    let marketBreadth: BhavHistory['marketBreadth'];
    if (loadedArray.length >= 2) {
      const refIdx = Math.max(0, loadedArray.length - 10);
      const refMap = new Map(loadedArray[refIdx]![1].map(r => [r.isin, r]));
      let pos = 0, eligible = 0;
      for (const curRow of current) {
        if (curRow.turnover < 50_000_000) continue;
        const prevRow = refMap.get(curRow.isin);
        if (prevRow && prevRow.close > 0) {
          eligible++;
          if (curRow.close > prevRow.close) pos++;
        }
      }
      if (eligible > 0) {
        marketBreadth = { positive10dPercent: Math.round((pos / eligible) * 1000) / 10, totalEligible: eligible };
      }
    }

    await atomicWrite(path.join(this.root, 'reduced', `${date}.json`), JSON.stringify({ settings, baseline, current, days }));
    return { current, days, baseline, dates, contextDays, contextDates, marketBreadth, missingDates: [...this.missingDates] };
  }

  async chartPrices(history: BhavHistory, candidates: Candidate[], count: number): Promise<Map<string, PricePoint[]>> {
    if (!Number.isInteger(count) || count < 1 || count > 31) throw new Error('Chart requires between one and thirty-one trading observations');
    const series = new Map(candidates.map(candidate => [candidate.isin, new Map<string, { close: number; high: number }>()]));
    const collect = (rows: Equity[]) => {
      for (const row of rows) series.get(row.isin)?.set(row.date, { close: row.close, high: row.high });
    };
    for (const rows of history.contextDays ?? history.days) collect(rows);
    const date = history.current[0]?.date;
    if (date && series.size) {
      const cutoff = addDays(date, -55);
      for (let day = addDays(history.baseline, -1);
        day >= cutoff && [...series.values()].some(points => points.size < count);
        day = addDays(day, -1)) {
        const stamp = day.slice(8, 10) + day.slice(5, 7) + day.slice(0, 4);
        if (this.downloads >= 31 && !await readOptional(path.join(this.root, 'bhav', `${day}.csv`)) && !await readOptional(path.join(this.root, 'bhav', `sec_bhavdata_full_${stamp}.csv`))) continue;
        try {
          collect(await this.load(day));
        } catch (error) {
          if (!(error instanceof MissingBhavcopy)) throw error;
        }
      }
    }
    return new Map([...series].map(([isin, points]) => [isin,
      [...points].sort(([a], [b]) => a.localeCompare(b)).slice(-count).map(([date, val]) => ({ date, close: val.close, high: val.high })),
    ]));
  }
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Detect corporate-action split/bonus ratio `r` such that post-event price ≈ prev.close * r.
 * Uses NSE-adjusted prevClose when available, or simultaneous open+close overnight gaps
 * (<= 0.62 open and <= 0.68 close) so single-day -20% crashes are never misclassified as splits.
 */
export function detectSplitFactor(
  prev: Pick<Equity, 'close'>,
  cur: Pick<Equity, 'open' | 'close' | 'prevClose'>,
): number | null {
  if (!(prev.close > 0)) return null;
  if (cur.prevClose !== undefined && Number.isFinite(cur.prevClose) && cur.prevClose > 0) {
    const r = cur.prevClose / prev.close;
    if (r <= 0.72 || r >= 1.38) return r;
  }
  const refOpen = cur.open !== undefined && cur.open > 0 ? cur.open : cur.close;
  const rOpen = refOpen / prev.close;
  const rClose = cur.close / prev.close;
  if (rOpen <= 0.62 && rClose <= 0.68) return rOpen;
  return null;
}

/**
 * Scale historical observations onto the latest bar's share basis so splits/bonuses do not
 * distort volatility, 5d/10d/20d returns, volume ratios, or tight-base ranges.
 * The latest bar itself remains unadjusted at today's actual traded price.
 */
export function adjustSeriesToLatest(rows: Equity[]): Equity[] {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length < 2) return sorted;
  const factors = new Array<number>(sorted.length).fill(1);
  // Walk backwards: multiply older bars by the split ratio `r` observed when crossing into newer bars.
  for (let i = sorted.length - 1; i >= 1; i--) {
    const r = detectSplitFactor(sorted[i - 1]!, sorted[i]!);
    factors[i - 1] = r !== null ? factors[i]! * r : factors[i]!;
  }
  return sorted.map((row, idx) => {
    const f = factors[idx]!;
    if (f === 1) return row;
    return {
      ...row,
      ...(row.open !== undefined ? { open: row.open * f } : {}),
      ...(row.prevClose !== undefined ? { prevClose: row.prevClose * f } : {}),
      close: row.close * f,
      high: row.high * f,
      low: row.low * f,
      volume: row.volume / f,
    };
  });
}

export function computeInitialSetupScore(metrics: {
  closeChange1dPercent: number;
  closeLocInRange: number;
  tightRange10dPercent: number;
  prior5dReturnPercent: number;
  volumeRatio20d: number;
  turnover20dCr: number;
  gapTodayPercent?: number;
  upperWickPercent?: number;
  deliveryPercent?: number;
  marketBreadthPercent?: number;
}): number {
  let score = 30;
  if (metrics.closeLocInRange >= 0.8) score += 15;
  else if (metrics.closeLocInRange >= 0.65) score += 8;
  else if (metrics.closeLocInRange < 0.55) score -= 10;

  if (metrics.closeChange1dPercent >= 4 && metrics.closeChange1dPercent <= 8.5) score += 12;
  else if (metrics.closeChange1dPercent >= 2.8 && metrics.closeChange1dPercent <= 10.5) score += 6;
  else if (metrics.closeChange1dPercent > 11) score -= 15;

  if (metrics.prior5dReturnPercent <= 2) score += 15;
  else if (metrics.prior5dReturnPercent <= 4) score += 8;
  else if (metrics.prior5dReturnPercent >= 6) score -= 20;

  if (metrics.tightRange10dPercent > 0 && metrics.tightRange10dPercent <= 11) score += 12;
  else if (metrics.tightRange10dPercent > 0 && metrics.tightRange10dPercent <= 15) score += 6;
  else if (metrics.tightRange10dPercent > 22) score -= 10;

  if (metrics.volumeRatio20d >= 2 && metrics.volumeRatio20d <= 6) score += 12;
  else if (metrics.volumeRatio20d > 6 && metrics.volumeRatio20d <= 10) score += 6;
  else if (metrics.volumeRatio20d >= 1.5 && metrics.volumeRatio20d < 2) score += 4;
  else if (metrics.volumeRatio20d > 0 && metrics.volumeRatio20d < 1.5) score -= 12;
  else if (metrics.volumeRatio20d > 10) score -= 18;

  if (metrics.gapTodayPercent !== undefined) {
    if (metrics.gapTodayPercent >= 1.5) score += 12;
    else if (metrics.gapTodayPercent >= 0.5) score += 6;
  }

  if (metrics.upperWickPercent !== undefined) {
    if (metrics.upperWickPercent < 0.5) score += 8;
    else if (metrics.upperWickPercent >= 1.5) score -= 8;
  }

  // Delivery % (NSE sec_bhavdata_full): strongest out-of-sample separator of sure-shot winners vs intraday churn
  if (metrics.deliveryPercent !== undefined) {
    if (metrics.deliveryPercent >= 45) score += 14;
    else if (metrics.deliveryPercent >= 35) score += 6;
    else if (metrics.deliveryPercent < 25) score -= 18;
    else if (metrics.deliveryPercent < 30) score -= 6;
  }

  if (metrics.turnover20dCr >= 50) score += 12;
  else if (metrics.turnover20dCr >= 20) score += 8;
  else if (metrics.turnover20dCr >= 10) score += 4;
  else if (metrics.turnover20dCr < 5) score -= 12;

  if (metrics.marketBreadthPercent !== undefined) {
    if (metrics.marketBreadthPercent >= 45) score += 4;
    else if (metrics.marketBreadthPercent < 30) score -= 6;
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function screen(
  history: {
    current: Equity[];
    days: Equity[][];
    baseline: string;
    missingDates?: string[];
    contextDays?: Equity[][];
    contextDates?: string[];
    marketBreadth?: { positive10dPercent: number; totalEligible: number };
  },
  settings: ScreeningConfig = loadScreeningConfig(),
): Candidate[] {
  const first = new Map(history.days[0]!.map(row => [row.isin, row]));
  const contextDays = history.contextDays && history.contextDays.length >= history.days.length
    ? history.contextDays
    : history.days;
  const series = new Map<string, Equity[]>();
  for (const day of history.days) {
    for (const row of day) {
      const values = series.get(row.isin) ?? [];
      values.push(row);
      series.set(row.isin, values);
    }
  }
  const contextSeries = new Map<string, Equity[]>();
  for (const day of contextDays) {
    for (const row of day) {
      const values = contextSeries.get(row.isin) ?? [];
      values.push(row);
      contextSeries.set(row.isin, values);
    }
  }
  const candidates: Candidate[] = [];
  for (const current of history.current) {
    const base = first.get(current.isin);
    if (!base || base.high <= 0 || base.low <= 0) continue;
    const samples = series.get(current.isin)!.sort((a, b) => a.date.localeCompare(b.date));
    const rawContextSamples = (contextSeries.get(current.isin) ?? samples).slice().sort((a, b) => a.date.localeCompare(b.date));
    const contextSamples = adjustSeriesToLatest(rawContextSamples);
    const contextPrior = contextSamples.slice(0, -1);
    if (contextPrior.length === 0) continue;
    const averageVolume = contextPrior.reduce((sum, row) => sum + row.volume, 0) / contextPrior.length;
    const averageTurnover = contextPrior.reduce((sum, row) => sum + row.turnover, 0) / contextPrior.length;
    const returns = contextSamples.slice(1).map((row, i) => Math.log(row.close / contextSamples[i]!.close));
    if (returns.some(value => !Number.isFinite(value))) continue;
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const volatility = Math.sqrt(returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length) * Math.sqrt(252);

    const lastIdx = contextSamples.length - 1;
    const prev = lastIdx >= 1 ? contextSamples[lastIdx - 1]! : base;
    const closeChange1dPercent = prev.close > 0 ? ((current.close - prev.close) / prev.close) * 100 : 0;
    const dayRange = current.high - current.low;
    const closeLocInRange = dayRange > 0 ? Math.max(0, Math.min(1, (current.close - current.low) / dayRange)) : 1;

    const prior10 = contextSamples.slice(Math.max(0, lastIdx - 10), lastIdx);
    let tightRange10dPercent = 0;
    if (prior10.length >= 2) {
      const maxHigh = Math.max(...prior10.map(r => r.high));
      const minLow = Math.min(...prior10.map(r => r.low));
      if (minLow > 0) tightRange10dPercent = roundTwo(((maxHigh - minLow) / minLow) * 100);
    }

    const prior5dReturnPercent = lastIdx >= 2 && contextSamples[Math.max(0, lastIdx - 6)]!.close > 0
      ? roundTwo(((prev.close - contextSamples[Math.max(0, lastIdx - 6)]!.close) / contextSamples[Math.max(0, lastIdx - 6)]!.close) * 100)
      : 0;
    const prior20dReturnPercent = lastIdx >= 2 && contextSamples[Math.max(0, lastIdx - 21)]!.close > 0
      ? roundTwo(((prev.close - contextSamples[Math.max(0, lastIdx - 21)]!.close) / contextSamples[Math.max(0, lastIdx - 21)]!.close) * 100)
      : 0;

    const prior20 = contextPrior.slice(-20);
    const avgVol20 = prior20.reduce((sum, row) => sum + row.volume, 0) / prior20.length;
    const avgTurn20 = prior20.reduce((sum, row) => sum + row.turnover, 0) / prior20.length;
    const volumeRatio20d = avgVol20 > 0 ? roundTwo(current.volume / avgVol20) : roundTwo(current.volume / averageVolume);
    const turnover20dCr = roundTwo((avgTurn20 > 0 ? avgTurn20 : averageTurnover) / 10_000_000);
    const upperWickPercent = current.close > 0 ? roundTwo(Math.max(0, (current.high - current.close) / current.close) * 100) : undefined;
    const gapTodayPercent = current.open !== undefined && current.open > 0 && prev.close > 0
      ? roundTwo(((current.open - prev.close) / prev.close) * 100)
      : undefined;
    const marketBreadthPercent = history.marketBreadth?.positive10dPercent;

    for (const group of ACTIVE_GROUPS) {
      const rule = settings[group];
      if (!withinPrice(current.close, rule)) continue;
      if (!withinTurnover(averageTurnover, rule)) continue;
      const isCleanClose = rule.screenMode === 'clean_close' && group === 'gainers';
      const change = isCleanClose
        ? (Math.round(current.close * 100) - Math.round(prev.close * 100)) / 100
        : group === 'gainers'
          ? (Math.round(current.high * 100) - Math.round(base.high * 100)) / 100
          : (Math.round(current.low * 100) - Math.round(base.low * 100)) / 100;
      const denom = isCleanClose ? prev.close : (group === 'gainers' ? base.high : base.low);
      if (denom <= 0) continue;
      const changePercent = (change / denom) * 100;
      const magnitudePercent = group === 'gainers' ? changePercent : -changePercent;
      if (magnitudePercent < rule.threshold || averageVolume <= 0) continue;
      // Quiet 2.8%-3.5% moves require tight pre-breakout consolidation and strong closing control
      if (isCleanClose && magnitudePercent < 3.5 && (closeLocInRange < 0.70 || tightRange10dPercent > 13)) continue;
      if (rule.maxGainPercent !== undefined && magnitudePercent > rule.maxGainPercent) continue;
      if (rule.minCloseLocInRange !== undefined && closeLocInRange < rule.minCloseLocInRange) continue;

      const setupScore = isCleanClose
        ? computeInitialSetupScore({
          closeChange1dPercent,
          closeLocInRange,
          tightRange10dPercent,
          prior5dReturnPercent,
          volumeRatio20d,
          turnover20dCr,
          gapTodayPercent,
          upperWickPercent,
          deliveryPercent: current.deliveryPercent,
          marketBreadthPercent,
        })
        : undefined;

      candidates.push({
        symbol: current.symbol, isin: current.isin, name: current.name, group,
        threshold: rule.threshold, minPrice: rule.minPrice, maxPrice: rule.maxPrice, price: current.close,
        change,
        changePercent,
        baselineDate: isCleanClose && prev.date ? prev.date : history.baseline, asOfDate: current.date,
        averageVolume, averageTurnover,
        averageTurnoverCr: roundTwo(averageTurnover / 10_000_000),
        volumeRatio: current.volume / averageVolume,
        volatility, observations: contextSamples.length,
        closeChange1dPercent: roundTwo(closeChange1dPercent),
        closeLocInRange: roundTwo(closeLocInRange),
        tightRange10dPercent,
        prior5dReturnPercent,
        prior20dReturnPercent,
        volumeRatio20d,
        turnover20dCr,
        signalLow: current.low,
        ...(current.deliveryPercent !== undefined ? { deliveryPercent: roundTwo(current.deliveryPercent) } : {}),
        ...(gapTodayPercent !== undefined ? { gapTodayPercent } : {}),
        ...(upperWickPercent !== undefined ? { upperWickPercent } : {}),
        ...(marketBreadthPercent !== undefined ? { marketBreadthPercent } : {}),
        ...(setupScore !== undefined ? { setupScore } : {}),
        priceSignals: calculatePriceSignals(contextSamples, contextDays.length, history.missingDates),
      });
    }
  }
  return candidates;
}

export function shortlist(candidates: Candidate[]): { gainers: Candidate[]; losers: Candidate[] } {
  const order = (group: Candidate['group']) => candidates.filter(candidate => ACTIVE_GROUPS.includes(group) && candidate.group === group)
    .sort((a, b) => {
      if (group === 'gainers') {
        const aScore = a.setupScore;
        const bScore = b.setupScore;
        if (aScore !== undefined && bScore !== undefined && bScore !== aScore) return bScore - aScore;
        return b.changePercent - a.changePercent || a.symbol.localeCompare(b.symbol) || a.isin.localeCompare(b.isin);
      }
      return a.changePercent - b.changePercent || a.symbol.localeCompare(b.symbol) || a.isin.localeCompare(b.isin);
    })
    .slice(0, SHORTLIST_SIZE);
  return { gainers: order('gainers'), losers: order('losers') };
}

/**
 * Conditional repeat suppression: blocks exhausted (>=12% prior 5d), low-P/E (<25),
 * or multi-repeat (>=2x in prior 7 runs) stocks while keeping fresh strong-leader continuations.
 */
export function shouldSuppressRepeat(
  candidate: Pick<Candidate, 'recentRepeatCount' | 'prior5dReturnPercent' | 'nse'>,
  peOverride?: number | null,
): boolean {
  const repeats = candidate.recentRepeatCount ?? 0;
  if (repeats <= 0) return false;
  if (repeats >= 2) return true;
  const pe = peOverride !== undefined
    ? peOverride
    : (candidate.nse?.pe?.value ?? candidate.nse?.adjustedPe ??
      candidate.nse?.historical.pe?.value ?? candidate.nse?.historical.adjustedPe?.value ?? null);
  if (pe !== null && pe > 0 && pe < 25) return true;
  return (candidate.prior5dReturnPercent ?? 0) >= 12;
}
