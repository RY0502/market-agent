import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { addDays, dateValue } from './dates.js';
import { defaultNseFetch } from './proxy.js';
import { atomicWrite, readOptional } from './storage.js';

export const BENCHMARK_INDEX_NAME = 'Nifty 50';

export const TRACKED_SECTOR_INDICES: readonly { name: string; label: string }[] = [
  { name: 'Nifty Pharma', label: 'Pharma' },
  { name: 'Nifty Healthcare Index', label: 'Healthcare' },
  { name: 'Nifty India Defence', label: 'Defence' },
  { name: 'Nifty India Manufacturing', label: 'Manufacturing' },
  { name: 'Nifty Auto', label: 'Auto' },
  { name: 'Nifty Bank', label: 'Bank' },
  { name: 'Nifty PSU Bank', label: 'PSU Bank' },
  { name: 'Nifty Private Bank', label: 'Private Bank' },
  { name: 'Nifty Financial Services', label: 'Fin Services' },
  { name: 'Nifty Capital Markets', label: 'Capital Mkts' },
  { name: 'Nifty IT', label: 'IT' },
  { name: 'Nifty FMCG', label: 'FMCG' },
  { name: 'Nifty Consumer Durables', label: 'Consumer Dur' },
  { name: 'Nifty Metal', label: 'Metal' },
  { name: 'Nifty Energy', label: 'Energy' },
  { name: 'Nifty Oil & Gas', label: 'Oil & Gas' },
  { name: 'Nifty Chemicals', label: 'Chemicals' },
  { name: 'Nifty Realty', label: 'Realty' },
  { name: 'Nifty Media', label: 'Media' },
  { name: 'Nifty Infrastructure', label: 'Infra' },
  { name: 'Nifty PSE', label: 'PSE' },
  { name: 'Nifty India Tourism', label: 'Tourism' },
];

export interface ParsedIndexRow {
  name: string;
  close: number;
  change1dPct: number | null;
  pe: number | null;
}

export interface SectorMomentumItem {
  name: string;
  label: string;
  close: number;
  change1dPct: number | null;
  changeLookbackPct: number;
  vsNiftyPct: number;
  pe: number | null;
}

export interface SectorGuidance {
  asOfDate: string;
  baselineDate: string;
  nifty1dPct: number | null;
  niftyLookbackPct: number;
  hotSectors: SectorMomentumItem[];
  weakSectors: SectorMomentumItem[];
  allSectors: SectorMomentumItem[];
  summaryLine: string;
}

export function indexCloseUrl(date: string): string {
  dateValue(date);
  const stamp = date.slice(8, 10) + date.slice(5, 7) + date.slice(0, 4);
  return `https://nsearchives.nseindia.com/content/indices/ind_close_all_${stamp}.csv`;
}

function parseIndexDate(raw: string): string | null {
  const trimmed = raw.trim();
  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(trimmed);
  if (dmy) {
    const iso = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    try { dateValue(iso); return iso; } catch { return null; }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    try { dateValue(trimmed); return trimmed; } catch { return null; }
  }
  return null;
}

function optionalNum(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed || /^(?:|-|--|NA|N\/A)$/i.test(trimmed)) return null;
  const val = Number(trimmed);
  return Number.isFinite(val) ? val : null;
}

export function parseIndexCloses(csv: string, expectedDate?: string): Map<string, ParsedIndexRow> {
  const result = new Map<string, ParsedIndexRow>();
  const trimmed = csv.trim();
  if (!trimmed || trimmed.startsWith('<')) return result;
  const rows: Record<string, string>[] = parse(csv, {
    columns: (headers: string[]) => headers.map(h => h.trim()),
    bom: true, skip_empty_lines: true, trim: true,
  });
  if (!rows.length || !('Index Name' in rows[0]!) || !('Closing Index Value' in rows[0]!)) {
    return result;
  }
  for (const row of rows) {
    const name = row['Index Name']?.trim();
    if (!name) continue;
    if (expectedDate && row['Index Date']) {
      const parsedDate = parseIndexDate(row['Index Date']);
      if (parsedDate && parsedDate !== expectedDate) return new Map();
    }
    const close = optionalNum(row['Closing Index Value']);
    if (close === null || close <= 0) continue;
    result.set(name.toLowerCase(), {
      name,
      close,
      change1dPct: optionalNum(row['Change(%)']),
      pe: optionalNum(row['P/E']),
    });
  }
  return result;
}

function fmtSigned(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
}

export function computeSectorGuidance(
  asOfDate: string,
  baselineDate: string,
  currentMap: Map<string, ParsedIndexRow>,
  baselineMap: Map<string, ParsedIndexRow>,
): SectorGuidance | null {
  const curBench = currentMap.get(BENCHMARK_INDEX_NAME.toLowerCase());
  const baseBench = baselineMap.get(BENCHMARK_INDEX_NAME.toLowerCase());
  if (!curBench || !baseBench || !(baseBench.close > 0)) return null;

  const niftyLookbackPct = ((curBench.close - baseBench.close) / baseBench.close) * 100;
  const allSectors: SectorMomentumItem[] = [];

  for (const sector of TRACKED_SECTOR_INDICES) {
    const cur = currentMap.get(sector.name.toLowerCase());
    const base = baselineMap.get(sector.name.toLowerCase());
    if (!cur || !base || !(base.close > 0)) continue;
    const changeLookbackPct = ((cur.close - base.close) / base.close) * 100;
    allSectors.push({
      name: sector.name,
      label: sector.label,
      close: cur.close,
      change1dPct: cur.change1dPct,
      changeLookbackPct: Math.round(changeLookbackPct * 100) / 100,
      vsNiftyPct: Math.round((changeLookbackPct - niftyLookbackPct) * 100) / 100,
      pe: cur.pe,
    });
  }

  if (allSectors.length < 3) return null;
  allSectors.sort((a, b) => b.vsNiftyPct - a.vsNiftyPct || a.label.localeCompare(b.label));

  const hotSectors = allSectors.slice(0, 5);
  const weakSectors = allSectors.slice(-4).reverse();

  const hotText = hotSectors.map(s => `${s.label} ${fmtSigned(s.changeLookbackPct)}`).join(', ');
  const weakText = weakSectors.map(s => `${s.label} ${fmtSigned(s.changeLookbackPct)}`).join(', ');
  const summaryLine = `Leading (${baselineDate} to ${asOfDate}, Nifty 50 ${fmtSigned(niftyLookbackPct)}): ${hotText} | Lagging: ${weakText}`;

  return {
    asOfDate,
    baselineDate,
    nifty1dPct: curBench.change1dPct,
    niftyLookbackPct: Math.round(niftyLookbackPct * 100) / 100,
    hotSectors,
    weakSectors,
    allSectors,
    summaryLine,
  };
}

const NSE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nseindia.com/',
};

async function loadIndexDay(
  root: string,
  date: string,
  request: typeof fetch,
): Promise<Map<string, ParsedIndexRow> | null> {
  const file = path.join(root, 'indices', `${date}.csv`);
  const cached = await readOptional(file);
  if (cached) {
    try {
      const parsed = parseIndexCloses(cached.toString('utf8'), date);
      if (parsed.size > 0) return parsed;
    } catch {
      return null;
    }
  }
  try {
    const res = await request(indexCloseUrl(date), {
      headers: NSE_HEADERS,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      if (res.status !== 404) {
        console.warn(JSON.stringify({ event: 'sector_index_unavailable', date, status: res.status }));
      }
      return null;
    }
    const csv = await res.text();
    const parsed = parseIndexCloses(csv, date);
    if (parsed.size > 0) {
      await atomicWrite(file, csv);
      return parsed;
    }
    return null;
  } catch (err) {
    console.warn(JSON.stringify({
      event: 'sector_index_error', date,
      error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
    }));
    return null;
  }
}

/**
 * Load high-level NSE sectoral relative strength using just 2 cached 17KB index CSVs
 * (current day + ~1 month prior trading day). Non-fatal: returns null on any unavailability.
 */
export async function loadSectorGuidance(
  root: string,
  asOfDate: string,
  baselineDate?: string,
  request: typeof fetch = defaultNseFetch,
): Promise<SectorGuidance | null> {
  dateValue(asOfDate);
  const currentMap = await loadIndexDay(root, asOfDate, request);
  if (!currentMap) return null;

  const candidates = baselineDate && baselineDate < asOfDate
    ? [baselineDate, addDays(baselineDate, 1), addDays(baselineDate, -1)]
    : Array.from({ length: 7 }, (_, i) => addDays(asOfDate, -28 + i)).filter(d => d < asOfDate);

  for (const baseDate of candidates) {
    const baseMap = await loadIndexDay(root, baseDate, request);
    if (!baseMap) continue;
    const guidance = computeSectorGuidance(asOfDate, baseDate, currentMap, baseMap);
    if (guidance) return guidance;
  }
  return null;
}
