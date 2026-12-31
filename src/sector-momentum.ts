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

const IDENTITY_SECTOR_RULES: readonly { label: string; pattern: RegExp }[] = [
  { label: 'Pharma', pattern: /\b(?:pharma(?:ceuticals?)?|life\s*sciences?|biotech|biopharma|drug|medicines?|labs?|laborator(?:y|ies)|formulations?|alivus|solara|cohance|sailife|rubicon|symbiotec|sudeepphrm|orchpharma|shilpamed|jublpharma|bajajhcare|sunpharma|drreddy|cipla|lupin|aurobindo|divislab|lauruslabs)\b/i },
  { label: 'Healthcare', pattern: /\b(?:health\s*care|hospital|diagnostic|clinic|medical|medtech|polymed|maxhealth|apollo\s*hosp|fortis|asterdm|encube|thyrocare|lalpathlab)\b/i },
  { label: 'Defence', pattern: /\b(?:defen[cs]e|aerospace|military|munitions?|radar|missiles?|drones?|krishnadef|paras|hal|bel|bdl|mazdock|cochinship|ideaforge|astramicro|unimech|datapattns|mtar|zen\s*tech)\b/i },
  { label: 'PSU Bank', pattern: /\b(?:state\s*bank|bank\s*of\s*(?:baroda|india|maharashtra)|punjab\s*national|canara\s*bank|union\s*bank|indian\s*bank|central\s*bank|uco\s*bank|iob|psb|sbin|bankbaroda|pnb|canbk|unionbank)\b/i },
  { label: 'Private Bank', pattern: /\b(?:hdfc\s*bank|icici\s*bank|axis\s*bank|kotak\s*mahindra\s*bank|indusind\s*bank|idfc\s*first|federal\s*bank|bandhan\s*bank|rbl\s*bank|yes\s*bank|karur\s*vysya|south\s*indian\s*bank|hdfcbank|icicibank|axisbank|kotakbank|indusindbk)\b/i },
  { label: 'Bank', pattern: /\bbank(?:ing|s)?\b/i },
  { label: 'Capital Mkts', pattern: /\b(?:capital\s*markets?|securities|broking|brokerage|stock\s*exchange|depository|asset\s*management|amc|motilalofs|angelone|cdsl|bse|mcx|cams|kfintech|hdfcamc|nam-india|iifl\s*sec|edelalts)\b/i },
  { label: 'Fin Services', pattern: /\b(?:financ(?:e|ial)|finserv|insurance|nbfc|housing\s*fin|lending|credit|mutual\s*fund|policybzr|bajaj\s*fin|cholafin|shriramfin|muthoot|manappuram|aavas|homefirst|creditacc|sbicard|lic)\b/i },
  { label: 'Auto', pattern: /\b(?:auto(?:motive|mobiles?)?|motors?|tyres?|tractors?|forging|gears?|scooters?|cycles?|batter(?:y|ies)|shardamotr|bharatforg|apollotyre|mrf|ceat|balkrisind|eicher|mahindra|ashokley|maruti|bajaj\s*auto|hero\s*moto|tvs\s*motor|atherenerg|sonacoms|endurance|lumax|uno\s*minda|sansera|carraro)\b/i },
  { label: 'IT', pattern: /\b(?:infosys|infotech|software|technologies|tech\s*mahindra|wipro|hcltech|tcs|coforge|persistent|ltimindtree|mphasis|kpit|zensar|cyient|emudhra|hext|birlsoft|sonatasoftw|tata\s*elxsi|saksoft|newgen|intellect|it\s*services|saas|digital\s*services)\b/i },
  { label: 'Chemicals', pattern: /\b(?:chem(?:icals?)?|agrochem|pesticid|fertiliz|fertilis|fluorochem|petrochem|pigment|dyes|resins|anuras|aether|deepakfert|deepakntr|navinfluor|srf|piind|upl|atch|gspcrop|balaji\s*amines|balamines|clean\s*science|tatachemicals|ghcl|aci)\b/i },
  { label: 'Metal', pattern: /\b(?:steel|metal|alumin(?:ium|um)|copper|zinc|iron|alloys?|mining|minerals?|hindalco|vedl|jswsteel|tatasteel|sail|nmdc|coalindia|nalco|hindzinc|ratnaveer|jindal|apl\s*apollo|welspun\s*corp)\b/i },
  { label: 'Realty', pattern: /\b(?:realty|real\s*estate|properties|developers?|housing|township|builders?|dlf|oberoirealty|godrejprop|prestige|brigade|sobha|phoenixltd|lodha|macrotech|sunteck|anantraj)\b/i },
  { label: 'Oil & Gas', pattern: /\b(?:oil|gas|petroleum|refiner|petrol|lng|lpg|ongc|bpcl|hpcl|ioc|gail|igl|mgl|gujgas|petronet|aegislog|chennpetro|mrpl|oil\s*india)\b/i },
  { label: 'Energy', pattern: /\b(?:power|energy|solar|wind|renewables?|thermal|hydro|grid|electric(?:al)?|transmiss|ntpc|powergrid|tatapower|adanigreen|adanipower|jswenergy|torntpower|nhpc|sjvn|ireda|suzlon|waaree|qpower|premier\s*energies|inoxwind)\b/i },
  { label: 'Consumer Dur', pattern: /\b(?:appliances?|electronics?|cables?|wires?|lighting|luggage|jewell?ery|watches?|footwear|paints?|titan|havells|polycab|kei|dixon|voltas|bluestar|whirlpool|crompton|amber|vguard|safari|bluestone|kalyan|asianpaint|bergerpaint|timex|pgil|stylebaaza|gokex|spal)\b/i },
  { label: 'FMCG', pattern: /\b(?:consumer|foods?|beverages?|brewer(?:y|ies)|distiller|dairy|personal\s*care|soap|tobacco|tea|coffee|sugar|biscuit|fmcg|itc|hindunilvr|nestle|britannia|dabur|marico|godrejcp|colpal|emamiltd|tataconsum|varun\s*bev|vbl|radico|united\s*spirits|piccadil|bikaji)\b/i },
  { label: 'Media', pattern: /\b(?:media|broadcast|television|cinema|multiplex|entertainment|publishing|films?|pvrinox|zeel|suntv|network18|saregama|tips|nazara)\b/i },
  { label: 'Tourism', pattern: /\b(?:hotels?|resorts?|hospitality|tourism|travel|airlines?|airways|aviation|indhotel|ihcl|lemon\s*tree|eih|chalet|indigo|interglobe|easemytrip|irctc|yatra|wonderla)\b/i },
  { label: 'Infra', pattern: /\b(?:infra(?:structure)?|construction|engineering|cement|ports?|roads?|highways?|railways?|logistics?|epc|l&t|larsen|ultratech|ambuja|shreecem|acc|adaniports|concor|delhivery|rvnl|ircon|irfc|nbcc|ncc|kpil|kec|ahlucont|gmmpfaudlr|avalon|sbcl)\b/i },
  { label: 'Manufacturing', pattern: /\b(?:manufactur(?:ing|er)|industrial|machinery|equipments?|precision|castings?|bearings?|pumps?|valves?|compressors?|tools?|abb|siemens|cummins|thermax|cgpower|bhel|bharat\s*elec|kaynes|syrma|dixon|timken|skf|schaeffler|elgi|grindwell)\b/i },
  { label: 'PSE', pattern: /\b(?:public\s*sector|govt|government\s*of\s*india|bharat\s*petroleum|hindustan\s*petroleum|indian\s*oil|coal\s*india|ntpc|ongc|gail|bhel|bel|hal|sail|nmdc|rec|pfc|irfc|rvnl|rail\s*vikas|mstc|mstcltd)\b/i },
];

const TEXT_FALLBACK_RULES: readonly { label: string; pattern: RegExp }[] = [
  { label: 'Pharma', pattern: /\b(?:pharmaceuticals?|cdmo|cro|api\s+(?:maker|manufacturer|company)|drugmaker|specialty\s+pharma|formulations?)\b/i },
  { label: 'Healthcare', pattern: /\b(?:hospital\s+chain|healthcare\s+(?:provider|company|services)|diagnostic\s+chain|medical\s+devices?|medtech)\b/i },
  { label: 'Defence', pattern: /\b(?:defen[cs]e\s+(?:electronics|manufacturer|sector|contracts?|orders?|systems?)|aerospace\s+and\s+defen[cs]e|military\s+drones?|radar\s+systems?)\b/i },
  { label: 'PSU Bank', pattern: /\b(?:public\s+sector\s+bank|psu\s+bank)\b/i },
  { label: 'Private Bank', pattern: /\bprivate\s+sector\s+bank\b/i },
  { label: 'Capital Mkts', pattern: /\b(?:asset\s+management\s+company|stock\s+broking|wealth\s+management|capital\s+markets?\s+platform)\b/i },
  { label: 'Fin Services', pattern: /\b(?:nbfc|non-banking\s+financial|life\s+insurance|general\s+insurance|microfinance|housing\s+finance)\b/i },
  { label: 'Auto', pattern: /\b(?:auto\s+(?:ancillary|components?|oem|maker)|two-wheeler|electric\s+vehicle|passenger\s+vehicle|commercial\s+vehicle)\b/i },
  { label: 'IT', pattern: /\b(?:it\s+services|software\s+(?:company|services|solutions)|digital\s+engineering|cybersecurity|cloud\s+services)\b/i },
  { label: 'Chemicals', pattern: /\b(?:specialty\s+chemicals?|agrochemicals?|fluorochemicals?|chemical\s+manufacturer)\b/i },
  { label: 'Metal', pattern: /\b(?:steel\s+(?:maker|manufacturer|producer)|non-ferrous|aluminium\s+producer|metals?\s+and\s+mining)\b/i },
  { label: 'Realty', pattern: /\b(?:real\s+estate\s+developer|residential\s+developer|realty\s+sector)\b/i },
  { label: 'Oil & Gas', pattern: /\b(?:oil\s+(?:and|&)\s+gas|city\s+gas\s+distribution|refining\s+and\s+marketing)\b/i },
  { label: 'Energy', pattern: /\b(?:power\s+(?:generation|transmission|utility)|renewable\s+energy|solar\s+(?:module|epc|power))\b/i },
  { label: 'Consumer Dur', pattern: /\b(?:consumer\s+(?:durables?|electronics?|appliances?)|home\s+appliances?|luggage\s+maker|jewellery\s+retailer|ems\s+(?:company|player|provider))\b/i },
  { label: 'FMCG', pattern: /\b(?:fmcg|consumer\s+staples|packaged\s+foods?|personal\s+care\s+products?)\b/i },
  { label: 'Media', pattern: /\b(?:multiplex\s+operator|media\s+and\s+entertainment|broadcasting\s+company)\b/i },
  { label: 'Tourism', pattern: /\b(?:hospitality\s+chain|hotel\s+operator|airline\s+operator|tourism\s+company)\b/i },
  { label: 'Infra', pattern: /\b(?:infrastructure\s+(?:company|developer|epc)|cement\s+(?:maker|manufacturer)|port\s+operator|logistics\s+provider)\b/i },
  { label: 'Manufacturing', pattern: /\b(?:industrial\s+equipment|precision\s+engineering|heavy\s+engineering|process\s+equipment)\b/i },
];

/**
 * Best-effort zero-call detection of which tracked NSE sector index label(s) a stock belongs to.
 * Matches company name/symbol first, falling back to high-precision research text phrases only when needed.
 */
export function detectSectorLabels(input: { symbol?: string; name?: string; text?: string }): string[] {
  const identity = `${input.symbol ?? ''} ${input.name ?? ''}`.trim();
  const matched: string[] = [];
  const add = (label: string) => {
    if (!matched.includes(label)) matched.push(label);
  };
  if (identity) {
    for (const rule of IDENTITY_SECTOR_RULES) {
      if (rule.pattern.test(identity)) add(rule.label);
    }
    if (matched.includes('PSU Bank') || matched.includes('Private Bank')) add('Bank');
  }
  if (!matched.length && input.text?.trim()) {
    for (const rule of TEXT_FALLBACK_RULES) {
      if (rule.pattern.test(input.text)) add(rule.label);
    }
    if (matched.includes('PSU Bank') || matched.includes('Private Bank')) add('Bank');
  }
  return matched;
}

/**
 * Escape `summaryLine` safely and bold/highlight any matched sector entry (e.g. `Pharma +7.1%`)
 * so readers can immediately spot the stock's sector and its trend.
 */
export function highlightSectorGuidanceHtml(
  summaryLine: string,
  labels: string[],
  escapeFn: (text: string) => string,
): string {
  let html = escapeFn(summaryLine);
  if (!labels.length) return html;
  const matchedInLine = new Set<string>();
  const style = 'background:#fef08a;padding:1px 4px;border-radius:4px;color:#111827';
  for (const label of labels) {
    const escapedLabel = escapeFn(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(${escapedLabel}\\s+[+-]\\d+(?:\\.\\d+)?%)`, 'g');
    if (re.test(html)) {
      matchedInLine.add(label);
      html = html.replace(re, `<strong style="${style}">$1</strong>`);
    }
  }
  const notInLine = labels.filter(l => !matchedInLine.has(l));
  if (notInLine.length && !matchedInLine.size) {
    html += ` <span style="color:#475569">(${escapeFn('Stock sector')}: <strong>${escapeFn(notInLine.slice(0, 2).join(', '))}</strong>)</span>`;
  }
  return html;
}
