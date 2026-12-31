import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createReporter, reportLocation, verifyReportHosting,
} from '../src/report-storage.js';
import { detectFirstSpikeIndex, renderStockReport, reportReasoning } from '../src/reports.js';
import { candidate, research } from './helpers.js';
import type { PricePoint } from '../src/bhav.js';
import type { RankedStock } from '../src/research.js';
import { unsureResearch } from '../src/research.js';

const config = {
  CLOUDFLARE_REPORT_UPLOAD_TOKEN: 'test-token-'.repeat(4),
  CLOUDFLARE_REPORT_URL: 'https://reports.example.org',
};
const runId = '12345678-1234-1234-1234-123456789abc';
const stock = (): RankedStock => ({ candidate: candidate(), research: research(), rank: 1, riskScore: 20, recoveryScore: 80 });
const render = (item: RankedStock, prices: PricePoint[] = [{ date: '2026-10-26', close: 500 }], count = 5) =>
  renderStockReport(item, runId, prices, count, '2026-10-28T12:00:00Z', '2026-11-02T12:00:00Z');

test('reports retain business reasoning and cache provenance, not technical diagnostics or invalid metrics', () => {
  const item = stock();
  item.research.cache = { hit: true, backgroundResearchedAt: '2026-10-20T12:00:00Z' };
  item.research.assessment.warnings = [
    { field: 'marketCapCrore', code: 'numeric_evidence_mismatch', message: 'Market cap did not match the cited text.' },
    { field: 'evidenceIds.debtToEquity', code: 'invalid_submission_field', message: 'evidenceIds.debtToEquity: unusable model field (too_small); retained usable fields without requesting resubmission.' },
  ];
  item.research.assessment.risks.push(
    ...item.research.assessment.warnings.map(warning => warning.message),
    'Background research from 2026-10-20T12:00:00Z is reused; later news, sector changes and corporate actions may not be reflected.',
    'High capital requirements increase the risk of dilution.',
  );
  item.research.assessment.earningsGrowthPercent!.source = null;
  const clean = reportReasoning(item);
  assert.deepEqual(clean.metrics.map(metric => metric.label), ['P/E']);
  const html = render(item);
  assert.match(html, /High capital requirements increase the risk of dilution/);
  assert.match(html, /Market volatility and earnings disappointment/);
  assert.match(html, /Cached background/);
  assert.match(html, /2026-10-20T12:00:00Z/);
  assert.doesNotMatch(html, /too_small|unusable model|evidenceIds|did not match the cited text|Background research from/);
  assert.equal(item.research.assessment.warnings.length, 2, 'The audit remains intact');
  assert.equal(item.research.assessment.risks.length, 5);
  assert.ok(Buffer.byteLength(html) < 64_000);
});

test('responsive script-free HTML escapes all narrative content, preserves Unsure and handles single/flat series', () => {
  const item = stock();
  item.candidate.name = '<img src=x onerror=alert(1)>';
  item.research.assessment.classificationReason = '<script>alert("unsafe")</script>';
  item.research.assessment.profitProbability = null;
  for (const points of [
    [{ date: '2026-10-26', close: 500 }],
    [{ date: '2026-10-23', close: 500 }, { date: '2026-10-26', close: 500 }],
  ]) {
    const html = render(item, points);
    assert.match(html, /name="viewport"/);
    assert.match(html, /viewBox="0 0 760 260"/);
    assert.match(html, />Unsure</);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script|<img|NaN|Infinity|<link /);
    assert.match(html, /earlier observations were unavailable/);
  }
  assert.match(render(item, [], 2), /No daily closing-price observations/);
  assert.throws(() => render(item, [{ date: '2026-10-26', close: NaN }]), /Invalid report price/);
  assert.throws(() => render(item, [{ date: '2026-10-27', close: 500 }]), /chart dates/);
  assert.throws(() => render(item, [], 32), /chart length/);
});

test('report keys distinguish run, group and encoded NSE symbols and reject unsafe identities/origins', () => {
  const location = reportLocation(config, runId, 'gainers', 'M&M');
  assert.equal(location.key, `stock-reports/${runId}/gainers/M&M.html`);
  assert.equal(location.url, `https://reports.example.org/stock-reports/${runId}/gainers/M%26M.html`);
  assert.notEqual(location.url, reportLocation(config, runId, 'losers', 'M&M').url);
  for (const symbol of ['../stock', '..', 'stock\n', '/absolute']) {
    assert.throws(() => reportLocation(config, runId, 'gainers', symbol), /Unsafe/);
  }
  for (const url of ['http://reports.example.org', 'https://reports.example.org/path', 'https://user:pass@reports.example.org']) {
    assert.throws(() => reportLocation({ ...config, CLOUDFLARE_REPORT_URL: url }, runId, 'gainers', 'M&M'), /HTTPS origin/);
  }
});

test('failed cached refreshes retain cache status without publishing raw provider errors or placeholder context', () => {
  const item = stock();
  item.research = unsureResearch(item.candidate, new Error('Internal provider response must remain in the audit'));
  item.research.cache = { hit: true, backgroundResearchedAt: '2026-10-20T12:00:00Z' };
  const html = render(item);
  assert.match(html, /Cached background found; research refresh unavailable/);
  assert.match(html, /No investment outlook was produced/);
  assert.match(html, />Unsure</);
  assert.doesNotMatch(html, /Internal provider response|could not be independently verified|unusable|evidenceIds/);
});

test('Worker verification and upload validate responses and propagate failures without fake URLs', async () => {
  let requests = 0;
  const denied: typeof fetch = async () => {
    requests++;
    return new Response('Denied', { status: 403 });
  };
  await assert.rejects(verifyReportHosting(config, denied), /HTTP 403/);
  await assert.rejects(createReporter(config, denied)(stock(), runId, [], 5), /HTTP 403/);
  assert.equal(requests, 2);
  await assert.rejects(verifyReportHosting(config, async () => Response.json({ retentionDays: 30 })));
  await assert.rejects(createReporter(config, async () => Response.json({ path: 'wrong', expiresAt: 'wrong' }))(stock(), runId, [], 5));
});

test('stock rank is displayed with total passing count in header badge and cards grid', () => {
  const item100 = { ...stock(), rank: 14, totalPassing: 100 };
  const html100 = render(item100);
  assert.match(html100, /Rank #14 of 100/);
  assert.match(html100, /Top 14 of 100 passing/);

  const item23 = { ...stock(), rank: 12, totalPassing: 23 };
  const html23 = render(item23);
  assert.match(html23, /Rank #12 of 23/);
  assert.match(html23, /Top 12 of 23 passing/);
});

test('spike annotation describes observed-close intervals without claiming consecutive trading sessions', () => {
  const sgmartPrices = [
    { date: '2026-10-16', close: 798.2 },
    { date: '2026-10-19', close: 776.25 },
    { date: '2026-10-21', close: 751.2 },
    { date: '2026-10-22', close: 756.7 },
    { date: '2026-10-23', close: 796.8 }, // +5.30% spike
    { date: '2026-10-26', close: 799.7 },
    { date: '2026-10-27', close: 799.4 },
    { date: '2026-10-28', close: 802.95 },
    { date: '2026-10-29', close: 864.55 }, // +7.67% spike
    { date: '2026-10-30', close: 856.35 },
  ];
  // The first >= 5% spike is on 2026-10-23 (index 4)
  assert.equal(detectFirstSpikeIndex(sgmartPrices), 4);
  assert.equal(detectFirstSpikeIndex(sgmartPrices.slice(0, 4)), null);

  const sgmartStock: RankedStock = {
    ...stock(),
    candidate: candidate({ symbol: 'SGMART', asOfDate: '2026-10-30' }),
  };
  const html = render(sgmartStock, sgmartPrices, 10);
  assert.match(html, /<circle cx="[^"]+" cy="[^"]+" r="6" fill="#d9480f"/);
  assert.match(html, /<text x="[^"]+" y="[^"]+" class="spike-label"[^>]*>⚡ Spike<\/text>/);
  assert.match(html, /First ≥5% rise between observed closes in this window; not necessarily one trading day/);
  assert.doesNotMatch(html, /single-day spike/);

  // Flat prices (under 5% gain) should have no spike
  const flatPrices = [
    { date: '2026-10-23', close: 500 },
    { date: '2026-10-26', close: 505 }, // +1% (no spike)
  ];
  assert.equal(detectFirstSpikeIndex(flatPrices), null);
  const flatHtml = render(stock(), flatPrices, 2);
  assert.doesNotMatch(flatHtml, /class="spike-label"/);
  assert.doesNotMatch(flatHtml, /First ≥5% single-day spike/);
});

test('report distinguishes closing-price graph, intraday screening movement and non-live prices', () => {
  const html = render(stock(), [{ date: '2026-10-26', close: 500 }], 5);
  assert.match(html, /closing-price graph is separate from the endpoint high-to-high screening calculation/i);
  assert.match(html, /This graph and the table use daily closing prices/);
  assert.match(html, /Daily closing prices \(not live LTP\)/);
  assert.match(html, /Linear price axis/);
  assert.doesNotMatch(html, /gain graph is high to high values/);
  assert.match(html, /Closing-price change across 1 observation/);
  assert.match(html, /At least two observations are required/);
});

test('report labels actual observation counts and dates rather than implying five-day returns', () => {
  const htmlWithHigh = render(stock(), [
    { date: '2026-10-22', close: 480, high: 495 },
    { date: '2026-10-23', close: 490, high: 505 },
    { date: '2026-10-26', close: 500, high: 525 },
  ], 5);
  // LTP table has Date and LTP/Close
  assert.match(htmlWithHigh, /Daily closing prices \(not live LTP\)/);
  assert.match(htmlWithHigh, /<th>Date<\/th><th>Close \(INR\)<\/th><\/tr>/);
  // Separate 5-day Highs section below it
  assert.match(htmlWithHigh, /Daily high price performance \(up to 5 observations\)/);
  assert.match(htmlWithHigh, /Daily high prices \(3 observations\)/);
  assert.match(htmlWithHigh, /<th>Date<\/th><th>Day High \(INR\)<\/th><\/tr>/);
  assert.match(htmlWithHigh, /<td>&#8377;525<\/td>/);
  assert.match(htmlWithHigh, /High-price change across 3 observations/);
  assert.match(htmlWithHigh, /Closing-price change across 3 observations/);
  assert.match(htmlWithHigh, /2026-10-22 to 2026-10-26; 2 observed intervals/);
  assert.doesNotMatch(htmlWithHigh, /5-day rupee gain|5-day high gain/);
});

test('both charts use linear price coordinates for equally sized rupee movements', () => {
  const html = render(stock(), [
    { date: '2026-10-22', close: 400, high: 600 },
    { date: '2026-10-23', close: 450, high: 650 },
    { date: '2026-10-26', close: 500, high: 700 },
  ]);
  const lines = [...html.matchAll(/<polyline fill="none" class="line up" points="([^"]+)"/g)];
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const coordinates = line[1]!.split(' ').map(point => Number(point.split(',')[1]));
    assert.ok(Math.abs((coordinates[0]! - coordinates[1]!) - (coordinates[1]! - coordinates[2]!)) < 1e-8);
  }
});

test('screen-period change card mentions gain between high to highs in period for gainers', () => {
  const gainerHtml = render(stock(), [{ date: '2026-10-26', close: 500 }], 5);
  assert.match(gainerHtml, /Gain between high to highs in the period/);

  const loserStock = stock();
  loserStock.candidate.group = 'losers';
  const loserHtml = render(loserStock, [{ date: '2026-10-26', close: 500 }], 5);
  assert.match(loserHtml, /Movement between low to lows in the period/);
});

test('report excludes investor guide, captured sources and boilerplate qualitative disclaimer', () => {
  const item = stock();
  const html = render(item);
  assert.doesNotMatch(html, /Understanding these fundamentals \(investor guide\)/);
  assert.doesNotMatch(html, /<h2>Captured sources<\/h2>/);
  assert.doesNotMatch(html, /Qualitative research, not a calibrated probability or guarantee of returns/);
});

test('clean_close reports replace legacy high-to-high labels with close-to-close and setup safety wording', () => {
  const item = stock();
  item.candidate.setupScore = 88;
  item.candidate.negativeInsightFortified = 2;
  item.candidate.insightFortified = 0;
  const html = render(item);
  assert.match(html, /Clean close-to-close gain in the period/);
  assert.match(html, /Ranked by profit probability, setup safety score/);
  assert.match(html, /Prior Miss Warning \(2x negative\)/);
  assert.doesNotMatch(html, /Gain between high to highs in the period/);
});

test('1-month chart (22 trading sessions) renders sparse labels, area fill, scrollable table, and spike on displayed window', () => {
  const item = stock();
  const points = Array.from({ length: 22 }, (_, i) => ({
    date: `2026-10-${String(1 + i).padStart(2, '0')}`,
    close: i < 10 ? 500 : i === 10 ? 535 : 535 + (i - 10) * 2,
  }));
  const html = render(item, points, 22);
  assert.match(html, /viewBox="0 0 760 260"/);
  assert.match(html, /ltp-area-up/);
  assert.match(html, /⚡ Spike/);
  assert.match(html, /22 observed trading sessions/);
  assert.match(html, /max-height:280px;overflow-y:auto/);
  // Sparse X-axis labels keep the 1-month chart readable (far fewer than 22 text labels at y="232")
  const xLabels = [...html.matchAll(/y="232"/g)];
  assert.ok(xLabels.length >= 4 && xLabels.length <= 9, `Expected 4-9 sparse labels, got ${xLabels.length}`);
});

test('reports render Delivery %, 3-day invalidation (signal-day low), and bold matched Sector focus', () => {
  const item = stock();
  item.candidate.symbol = 'SAILIFE';
  item.candidate.name = 'SAI LIFE SCIENCES LTD';
  item.candidate.deliveryPercent = 47.5;
  item.candidate.signalLow = 486.25;
  item.candidate.sectorGuidance = 'Leading (2026-12-01 to 2026-12-29, Nifty 50 +0.5%): Pharma +8.2%, Defence +5.1% | Lagging: Realty -4.1%';
  const html = render(item);
  assert.match(html, /Delivery %/);
  assert.match(html, /47\.5%/);
  assert.match(html, /Strong accumulation \(real buying\)/);
  assert.match(html, /3-day invalidation/);
  assert.match(html, /486\.25/);
  assert.match(html, /Sector focus \(NSE indices\):/);
  assert.match(html, /<strong[^>]*>Pharma \+8\.2%<\/strong>/);
});
