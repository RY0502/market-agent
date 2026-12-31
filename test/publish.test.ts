import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPublisher, hasShortTermGainPotential, meetsInitialShortTermCriteria, publicationFile, publicationRow } from '../src/publish.js';
import { fetchRecentTopGainers } from '../src/agent.js';
import { initializeStorage } from '../src/storage.js';
import { candidate, research, reportReference } from './helpers.js';

const stock = () => ({
  candidate: candidate({ deliveryPercent: 48 }),
  research: research('EXAMPLE', { pe: { value: 55, source: { url: 'https://example.org', excerpt: 'PE 55' } } }),
  riskScore: 20, recoveryScore: 80, rank: 1, report: reportReference(),
});
const displayKeys = ['change', 'change_percent', 'name', 'price', 'profit_probability', 'report_url', 'short_term_gain_potential', 'updated_at'];

test('missing, expired or non-HTTPS report references prevent all Supabase operations', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'report-publish-'));
  try {
    await initializeStorage(root);
    let calls = 0;
    const publish = createPublisher('https://example.supabase.co', 'test-key', root, async () => {
      calls++;
      throw new Error('No Supabase request is permitted');
    });
    for (const [index, report] of [
      undefined, { ...reportReference(), expiresAt: '2000-01-01T00:00:00.000Z' },
      { ...reportReference(), url: 'http://reports.example.org/stock.html' },
    ].entries()) {
      await assert.rejects(publish({ gainers: [{ ...stock(), report }], losers: [] }, `invalid-${index}`));
    }
    assert.equal(calls, 0);
  } finally { await rm(root, { recursive: true }); }
});

test('publication payload contains only display columns, never reasons or metadata', () => {
  const row = publicationRow(stock(), '2026-10-27T12:00:00Z');
  assert.deepEqual(Object.keys(row).sort(), displayKeys);
  assert.equal(row.profit_probability, 'high');
  assert.equal(row.short_term_gain_potential, true);

  const lowStock = { ...stock(), research: research('EXAMPLE', { profitProbability: 'low' }) };
  assert.equal(publicationRow(lowStock, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  // High-PE growth compounder with 'high' conviction is NO LONGER banned by legacy PE > 70 heuristic
  const highPeCompounder = {
    ...stock(),
    research: research('EXAMPLE', { pe: { value: 85, source: { url: 'https://example.org', excerpt: 'PE 85' } } }),
  };
  assert.equal(publicationRow(highPeCompounder, '2026-10-27T12:00:00Z').short_term_gain_potential, true);

  // Medium requires >= 10 Cr 20d turnover, healthy P/E (or >= 20 Cr turnover) & clean tight-base setup
  const medLowRiskHighTurnover = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium', pe: { value: 45, source: { url: 'https://example.org', excerpt: 'PE 45' } } }),
    riskScore: 35,
    candidate: { ...stock().candidate, averageTurnover: 120_000_000, closeLocInRange: 0.8, prior5dReturnPercent: 1.5, tightRange10dPercent: 10 },
  };
  assert.equal(publicationRow(medLowRiskHighTurnover, '2026-10-27T12:00:00Z').short_term_gain_potential, true);

  const med6CrBelow10Cr = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium' }),
    riskScore: 35,
    candidate: { ...stock().candidate, averageTurnover: 60_000_000 }, // 6 Cr < 10 Cr
  };
  assert.equal(publicationRow(med6CrBelow10Cr, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const medHighRisk = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium' }),
    riskScore: 48,
    candidate: { ...stock().candidate, averageTurnover: 120_000_000 },
  };
  assert.equal(publicationRow(medHighRisk, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const medIlliquid = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium' }),
    riskScore: 30,
    candidate: { ...stock().candidate, averageTurnover: 20_000_000 }, // 2 Cr < 10 Cr
  };
  assert.equal(publicationRow(medIlliquid, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  // Anti-trap guards block extended runners, mania volume spikes, faded closes, repeat alerts, and low-PE value traps
  const extendedRunner = {
    ...stock(),
    candidate: { ...stock().candidate, prior5dReturnPercent: 7.5 },
  };
  assert.equal(publicationRow(extendedRunner, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const maniaVolume = {
    ...stock(),
    candidate: { ...stock().candidate, volumeRatio20d: 12.5 },
  };
  assert.equal(publicationRow(maniaVolume, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const repeatAlert = {
    ...stock(),
    candidate: { ...stock().candidate, recentRepeatCount: 1 },
  };
  assert.equal(publicationRow(repeatAlert, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  // Initial criteria: fresh strong leader repeat kept for initial screening, blocked in final strict STGP
  const freshLeaderRepeat = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 40.2, source: { url: 'https://example.org', excerpt: 'PE 40.2' } } }),
    candidate: { ...stock().candidate, recentRepeatCount: 1, prior5dReturnPercent: 3.7, deliveryPercent: 48 },
  };
  assert.equal(meetsInitialShortTermCriteria(freshLeaderRepeat), true, 'Fresh strong leader repeat kept in initial criteria');
  assert.equal(publicationRow(freshLeaderRepeat, '2026-10-27T12:00:00Z').short_term_gain_potential, false, 'Repeat alert blocked in final strict STGP');

  const multiRepeatBlocked = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 40.2, source: { url: 'https://example.org', excerpt: 'PE 40.2' } } }),
    candidate: { ...stock().candidate, recentRepeatCount: 2, prior5dReturnPercent: 1.0, deliveryPercent: 48 },
  };
  assert.equal(meetsInitialShortTermCriteria(multiRepeatBlocked), false);
  assert.equal(publicationRow(multiRepeatBlocked, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const medLowPeTrap = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium', pe: { value: 21, source: { url: 'https://example.org', excerpt: 'PE 21' } } }),
    riskScore: 30,
    candidate: { ...stock().candidate, averageTurnover: 250_000_000, closeLocInRange: 0.8 }, // 25 Cr < 50 Cr fails for PE < 25
  };
  assert.equal(meetsInitialShortTermCriteria(medLowPeTrap), false);
  assert.equal(publicationRow(medLowPeTrap, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const medLowPeLiquidOk = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium', pe: { value: 21, source: { url: 'https://example.org', excerpt: 'PE 21' } } }),
    riskScore: 30,
    candidate: { ...stock().candidate, averageTurnover: 550_000_000, closeLocInRange: 0.8, prior5dReturnPercent: 1, tightRange10dPercent: 10 }, // 55 Cr >= 50 Cr passes initial only
  };
  assert.equal(meetsInitialShortTermCriteria(medLowPeLiquidOk), true, 'Liquid PE 21 passes initial criteria');
  assert.equal(publicationRow(medLowPeLiquidOk, '2026-10-27T12:00:00Z').short_term_gain_potential, false, 'PE 21 < 40 fails final strict STGP');

  const extremeLowPeHighBlocked = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 11.9, source: { url: 'https://example.org', excerpt: 'PE 11.9' } } }),
    riskScore: 20,
    candidate: { ...stock().candidate, averageTurnover: 1_000_000_000 }, // 100 Cr still blocked when PE < 15
  };
  assert.equal(publicationRow(extremeLowPeHighBlocked, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const loserStock = { ...stock(), candidate: { ...stock().candidate, group: 'losers' as const } };
  assert.equal(publicationRow(loserStock, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  // Delivery % anti-trap guards: low-delivery churn blocked on medium, and DELIV<25 & PE<30 blocked even on high
  const medLowDeliv = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'medium', pe: { value: 55, source: { url: 'https://example.org', excerpt: 'PE 55' } } }),
    riskScore: 30,
    candidate: { ...stock().candidate, averageTurnover: 200_000_000, closeLocInRange: 0.8, prior5dReturnPercent: 1, tightRange10dPercent: 10, deliveryPercent: 19 },
  };
  assert.equal(publicationRow(medLowDeliv, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const highAntiDna = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 22, source: { url: 'https://example.org', excerpt: 'PE 22' } } }),
    riskScore: 20,
    candidate: { ...stock().candidate, deliveryPercent: 19 },
  };
  assert.equal(publicationRow(highAntiDna, '2026-10-27T12:00:00Z').short_term_gain_potential, false);

  const highStrongDeliv = {
    ...stock(),
    research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 55, source: { url: 'https://example.org', excerpt: 'PE 55' } } }),
    riskScore: 20,
    candidate: { ...stock().candidate, deliveryPercent: 48 },
  };
  assert.equal(publicationRow(highStrongDeliv, '2026-10-27T12:00:00Z').short_term_gain_potential, true);

  // Final strict STGP gate requires ALL 4: initial criteria, Delivery >= 45%, P/E >= 40, and 0 repeats
  assert.equal(hasShortTermGainPotential({ ...highStrongDeliv, candidate: { ...highStrongDeliv.candidate, deliveryPercent: 44.9 } }), false);
  assert.equal(hasShortTermGainPotential({ ...highStrongDeliv, candidate: { ...highStrongDeliv.candidate, deliveryPercent: undefined } }), false);
  assert.equal(hasShortTermGainPotential({ ...highStrongDeliv, research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 39.9, source: { url: 'https://example.org', excerpt: 'PE 39.9' } } }) }), false);
  assert.equal(hasShortTermGainPotential({ ...highStrongDeliv, research: research('EXAMPLE', { profitProbability: 'high', pe: null }) }), false);
  assert.equal(hasShortTermGainPotential({ ...highStrongDeliv, candidate: { ...highStrongDeliv.candidate, recentRepeatCount: 1 } }), false);
  assert.equal(hasShortTermGainPotential({
    ...highStrongDeliv,
    research: research('EXAMPLE', { profitProbability: 'high', pe: { value: 40, source: { url: 'https://example.org', excerpt: 'PE 40' } } }),
    candidate: { ...highStrongDeliv.candidate, deliveryPercent: 45, recentRepeatCount: 0 },
  }), true);
});

test('fetchRecentTopGainers queries report_url and extracts repeat counts over prior 7 runs', async () => {
  let requestedUrl = '';
  const mockReq: typeof fetch = async input => {
    requestedUrl = String(input);
    return Response.json([
      { report_url: 'https://reports.example.org/r1/gainers/EMUDHRA.html', updated_at: '2026-12-10T15:35:00Z' },
      { report_url: 'https://reports.example.org/r2/gainers/EMUDHRA.html', updated_at: '2026-12-09T15:38:00Z' },
      { report_url: 'https://reports.example.org/r2/gainers/JUBLPHARMA.html', updated_at: '2026-12-09T15:38:00Z' },
    ]);
  };
  const counts = await fetchRecentTopGainers('https://example.supabase.co', 'key', '2026-12-11', 7, mockReq);
  assert.match(requestedUrl, /select=report_url,updated_at/);
  assert.equal(counts.get('EMUDHRA'), 2);
  assert.equal(counts.get('JUBLPHARMA'), 1);
});

test('publication payload rounds change_percent to 2 decimal places maximum for gainers and losers', () => {
  const gainerStock = { ...stock(), candidate: { ...stock().candidate, changePercent: 12.34567 } };
  const gainerRow = publicationRow(gainerStock, '2026-10-27T12:00:00Z');
  assert.equal(gainerRow.change_percent, 12.35);

  const loserStock = { ...stock(), candidate: { ...stock().candidate, group: 'losers' as const, change: -150, changePercent: -18.76543 } };
  const loserRow = publicationRow(loserStock, '2026-10-27T12:00:00Z');
  assert.equal(loserRow.change_percent, -18.77);

  const singleDecimal = { ...stock(), candidate: { ...stock().candidate, changePercent: 10.4 } };
  assert.equal(publicationRow(singleDecimal, '2026-10-27T12:00:00Z').change_percent, 10.4);

  const integerDecimal = { ...stock(), candidate: { ...stock().candidate, changePercent: 25 } };
  assert.equal(publicationRow(integerDecimal, '2026-10-27T12:00:00Z').change_percent, 25);
});

for (const [gainers, losers] of [[749, 749], [750, 749], [749, 750], [751, 776]]) {
  test(`direct publication prunes gainers and leaves paused losers untouched (${gainers}/${losers})`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nse-direct-'));
    try {
      await initializeStorage(root);
      const counts: Record<string, number> = { top_gainers: gainers!, top_losers: losers! };
      const deleted: string[] = [];
      const inserted: string[] = [];
      const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const table = url.pathname.split('/').at(-1)!;
        assert.equal(table, 'top_gainers', 'Paused losers must not be queried, cleaned or inserted');
        const method = init?.method ?? 'GET';
        assert.ok(table in counts, 'No custom RPC or intermediate tables');
        if (method === 'POST') {
          const rows = JSON.parse(String(init?.body)) as Record<string, unknown>[];
          for (const row of rows) assert.deepEqual(Object.keys(row).sort(), displayKeys);
          counts[table]! += rows.length;
          inserted.push(table);
          return new Response(null, { status: 201 });
        }
        if (method === 'GET' && url.searchParams.get('limit') === '1') {
          assert.equal(url.searchParams.get('select'), 'id');
          assert.equal(new Headers(init?.headers).get('prefer'), 'count=exact');
          return Response.json([{ id: 1 }], { headers: { 'content-range': `0-0/${counts[table]}` } });
        }
        if (method === 'GET') {
          assert.equal(url.searchParams.get('order'), 'updated_at.asc.nullsfirst,id.asc');
          const expectedLimit = counts[table]! - 750;
          assert.equal(url.searchParams.get('limit'), String(expectedLimit));
          return Response.json(Array.from({ length: expectedLimit }, (_, i) => ({ id: i + 1 })));
        }
        if (method === 'DELETE') {
          const expectedDelete = counts[table]! - 750;
          assert.equal(url.searchParams.get('id'), `in.(${Array.from({ length: expectedDelete }, (_, i) => i + 1).join(',')})`);
          deleted.push(table);
          counts[table]! -= expectedDelete;
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      };
      const publish = createPublisher('https://example.supabase.co', 'test-key', root, request);
      await publish({ gainers: Array.from({ length: 25 }, stock), losers: Array.from({ length: 25 }, stock) }, 'run');
      assert.deepEqual(deleted, Object.entries({ top_gainers: gainers! })
        .filter(([, count]) => count + 25 > 750).map(([table]) => table));
      assert.deepEqual(inserted, ['top_gainers']);
      assert.equal(counts.top_gainers, Math.min(750, gainers! + 25));
      assert.equal(counts.top_losers, losers!);
      const progress = JSON.parse(await readFile(publicationFile(root, 'run'), 'utf8'));
      assert.equal(progress.tables.top_losers.phase, 'paused');
      await assert.rejects(publish({ gainers: [], losers: [] }, 'run'), /already exists/);
    } finally { await rm(root, { recursive: true }); }
  });
}

test('uncertain gainer insert retains disk progress, never retries and never touches losers', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nse-uncertain-'));
  try {
    await initializeStorage(root);
    const posts: string[] = [];
    const request: typeof fetch = async (input, init) => {
      if (init?.method === 'GET') {
        assert.equal(new URL(String(input)).searchParams.get('limit'), '1');
        return Response.json([], { headers: { 'content-range': '*/0' } });
      }
      const table = new URL(String(input)).pathname.split('/').at(-1)!;
      posts.push(table);
      return Response.json({ message: 'Connection lost' }, { status: 503 });
    };
    const publish = createPublisher('https://example.supabase.co', 'test-key', root, request);
    await assert.rejects(publish({ gainers: [stock()], losers: [stock()] }, 'uncertain'), /uncertain outcome.*HTTP 503; Connection lost/);
    const progress = JSON.parse(await readFile(publicationFile(root, 'uncertain'), 'utf8'));
    assert.equal(progress.tables.top_gainers.phase, 'insert_started');
    assert.equal(progress.tables.top_losers.phase, 'paused');
    assert.deepEqual(posts, ['top_gainers']);
    await assert.rejects(publish({ gainers: [stock()], losers: [stock()] }, 'uncertain'), /already exists/);
    assert.equal(posts.length, 1);
  } finally { await rm(root, { recursive: true }); }
});

test('empty groups are not inserted and count failures never trigger deletion or insertion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nse-empty-'));
  try {
    await initializeStorage(root);
    let calls = 0;
    const request: typeof fetch = async (_input, init) => {
      calls++;
      assert.equal(init?.method, 'GET');
      return Response.json([], { headers: { 'content-range': '*/0' } });
    };
    await createPublisher('https://example.supabase.co', 'test-key', root, request)({ gainers: [], losers: [] }, 'empty');
    assert.equal(calls, 1);
    const fail: typeof fetch = async () => Response.json({ message: 'Permission denied' }, { status: 403 });
    await assert.rejects(createPublisher('https://example.supabase.co', 'test-key', root, fail)(
      { gainers: [], losers: [] }, 'failed',
    ), /count failed for top_gainers: HTTP 403; Permission denied/);
  } finally { await rm(root, { recursive: true }); }
});

for (const [name, response, expected] of [
  ['invalid API key', () => Response.json({
    message: 'Invalid API key', hint: 'Double check your service_role API key.',
  }, { status: 401, statusText: 'Unauthorized' }), /HTTP 401 Unauthorized; Invalid API key.*service_role.*SUPABASE_URL.*SUPABASE_SERVICE_ROLE_KEY/],
  ['bodyless failure', () => new Response(null, { status: 401 }), /HTTP 401; Empty error response/],
  ['missing count', () => Response.json([]), /Missing or invalid exact row count/],
  ['malformed count', () => Response.json([], { headers: { 'content-range': '*/invalid' } }), /Missing or invalid exact row count/],
  ['negative count', () => Response.json([], { headers: { 'content-range': '*/-1' } }), /Missing or invalid exact row count/],
  ['unsafe count', () => Response.json([], { headers: { 'content-range': '*/9007199254740992' } }), /Missing or invalid exact row count/],
] as const) {
  test(`count ${name} is explicit, bounded and never permits writes or an automatic replay`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nse-count-error-'));
    try {
      await initializeStorage(root);
      let calls = 0;
      const request: typeof fetch = async (input, init) => {
        calls++;
        const url = new URL(String(input));
        assert.equal(init?.method, 'GET');
        assert.equal(url.pathname, '/rest/v1/top_gainers');
        assert.equal(url.searchParams.get('select'), 'id');
        assert.equal(url.searchParams.get('limit'), '1');
        assert.equal(new Headers(init?.headers).get('prefer'), 'count=exact');
        return response();
      };
      const publish = createPublisher('https://example.supabase.co', 'test-key', root, request);
      await assert.rejects(publish({ gainers: [], losers: [] }, 'count-error'), expected);
      assert.equal(calls, 1);
      const progress = JSON.parse(await readFile(publicationFile(root, 'count-error'), 'utf8'));
      assert.equal(progress.tables.top_gainers.phase, 'pending');
      await assert.rejects(publish({ gainers: [], losers: [] }, 'count-error'), /already exists/);
      assert.equal(calls, 1);
    } finally { await rm(root, { recursive: true }); }
  });
}
