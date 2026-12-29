import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Jobs } from '../src/jobs.js';
import { todayIST, addDays } from '../src/dates.js';
import { loadScreeningConfig } from '../src/screening.js';
import { csv, equity, reportReference, research, seedNse } from './helpers.js';

for (const lookback of [2, 3, 30]) {
  test(`jobs persist report URLs and cache provenance before publication with a ${lookback}-day window`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'report-job-'));
    let reports = 0;
    let publications = 0;
    let failUpload = false;
    let enriched = 0;
    const date = todayIST();
    const jobs: Jobs = new Jobs({
      root, screeningConfig: () => loadScreeningConfig({ LOOKBACK_DAYS: String(lookback) }),
      resetFrameworkState: async () => {},
      researcher: () => async c => {
        assert.ok(c.priceSignals, 'Price/volume signals must be present before fresh or cached research');
        return research(c.symbol);
      },
      enrich: async stocks => {
        enriched++;
        stocks[0]!.research.assessment.profitProbability = 'medium';
        stocks[0]!.research.assessment.classificationReason = 'The completed enrichment changes the final investment outlook.';
        stocks[0]!.research.reads.push({
          kind: 'exa', evidenceId: 'supplemental-disclosure', url: 'https://company.example/disclosure',
          observedAt: new Date().toISOString(), publishedAt: new Date().toISOString(),
          output: 'The company published a disclosure about execution risks and project progress.',
        });
      },
      request: async () => { throw new Error('All bhavcopies must be cached'); },
      report: async (stock, runId, prices, count) => {
        reports++;
        assert.equal(enriched, reports);
        assert.equal(stock.research.assessment.profitProbability, 'medium');
        if (failUpload) throw new Error('Cloudflare upload unavailable');
        assert.equal(count, 22);
        assert.equal(prices.length, count);
        assert.equal(prices.at(-1)!.date, date);
        return reportReference(stock.candidate.symbol, runId);
      },
      publish: async (results, runId) => {
        publications++;
        assert.equal(results.gainers[0]!.report!.url, reportReference('EXAMPLE', runId).url);
        const persisted = (await jobs.get(runId))!;
        assert.equal(results.gainers[0]!.research.assessment.profitProbability, 'medium');
        assert.equal(persisted.stockOutcomes![0]!.profitProbability, 'medium');
        assert.equal(persisted.stockOutcomes![0]!.classificationReason, 'The completed enrichment changes the final investment outlook.');
        assert.equal(persisted.stockOutcomes![0]!.report!.url, results.gainers[0]!.report!.url);
        assert.equal(persisted.stockOutcomes![0]!.cache!.hit, publications > 1);
        assert.equal(persisted.stockOutcomes![0]!.supplementalEvidence![0]!.kind, 'exa');
        assert.ok(persisted.stockOutcomes![0]!.evidenceQuality);
      },
    });
    try {
      await jobs.initialize();
      for (let day = addDays(date, -30); day <= date; day = addDays(day, 1)) {
        await seedNse(root, day);
        await writeFile(path.join(root, 'bhav', `${day}.csv`), csv(day, [equity({
          date: day, close: day === date ? 500 : 300, high: day === date ? 520 : 320, low: day === date ? 480 : 280,
        })]));
      }
      for (let run = 0; run < 2; run++) {
        const job = await jobs.start(date);
        await jobs.wait();
        const saved = (await jobs.get(job.id))!;
        assert.equal(saved.status, 'completed', saved.error);
        assert.equal(saved.stockOutcomes![0]!.cache!.hit, run > 0);
        assert.ok(saved.stockOutcomes![0]!.report!.expiresAt);
        assert.equal(saved.stockOutcomes![0]!.supplementalEvidence![0]!.evidenceId, 'supplemental-disclosure',
          'Supplemental evidence survives successful intermediate cleanup');
      }
      failUpload = true;
      const failed = await jobs.start(date);
      await jobs.wait();
      const saved = (await jobs.get(failed.id))!;
      assert.equal(saved.status, 'failed');
      assert.equal(saved.phase, 'reporting');
      assert.match(saved.error!, /Cloudflare upload unavailable/);
      assert.equal(publications, 2, 'Upload failure must prevent Supabase cleanup and insertion');
      assert.equal(reports, 3);
    } finally { await jobs.wait(); await rm(root, { recursive: true }); }
  });
}

test('jobs retry failed research once during widespread outage and flag persistent all-null runs', async () => {
  const date = todayIST();
  const seedPair = async (root: string) => {
    for (let day = addDays(date, -30); day <= date; day = addDays(day, 1)) {
      await seedNse(root, day);
      await writeFile(path.join(root, 'bhav', `${day}.csv`), csv(day, [
        equity({ symbol: 'ALPHA', isin: 'INE001A01001', date: day, close: day === date ? 500 : 400, high: day === date ? 520 : 410, low: 390 }),
        equity({ symbol: 'BETA', isin: 'INE002B01001', date: day, close: day === date ? 600 : 450, high: day === date ? 620 : 460, low: 440 }),
      ]));
    }
  };

  // Case 1: Transient outage recovers on sequential retry pass
  const root1 = await mkdtemp(path.join(os.tmpdir(), 'outage-recover-'));
  const attempts = new Map<string, number>();
  const jobs1 = new Jobs({
    root: root1,
    screeningConfig: () => loadScreeningConfig({ LOOKBACK_DAYS: '3' }),
    researchRetryDelayMs: 0,
    resetFrameworkState: async () => {},
    request: async () => { throw new Error('All bhavcopies cached'); },
    researcher: () => async c => {
      const n = (attempts.get(c.symbol) ?? 0) + 1;
      attempts.set(c.symbol, n);
      if (n === 1) throw new Error('Provider 429 outage');
      return research(c.symbol);
    },
    report: async (stock, runId) => reportReference(stock.candidate.symbol, runId),
    publish: async () => {},
  });
  try {
    await jobs1.initialize();
    await seedPair(root1);
    const job = await jobs1.start(date);
    await jobs1.wait();
    const saved = (await jobs1.get(job.id))!;
    assert.equal(saved.status, 'completed', saved.error);
    assert.equal(saved.retriedSymbols?.length, 2);
    assert.equal(saved.allNullAlert, undefined);
    assert.ok(saved.stockOutcomes!.every(s => s.profitProbability === 'high'));
  } finally { await jobs1.wait(); await rm(root1, { recursive: true }); }

  // Case 2: Persistent outage aborts after 1-stock probe and sets allNullAlert = true
  const root2 = await mkdtemp(path.join(os.tmpdir(), 'outage-persist-'));
  const jobs2 = new Jobs({
    root: root2,
    screeningConfig: () => loadScreeningConfig({ LOOKBACK_DAYS: '3' }),
    researchRetryDelayMs: 0,
    resetFrameworkState: async () => {},
    request: async () => { throw new Error('All bhavcopies cached'); },
    researcher: () => async () => { throw new Error('Permanent provider outage'); },
    report: async (stock, runId) => reportReference(stock.candidate.symbol, runId),
    publish: async () => {},
  });
  try {
    await jobs2.initialize();
    await seedPair(root2);
    const job = await jobs2.start(date);
    await jobs2.wait();
    const saved = (await jobs2.get(job.id))!;
    assert.equal(saved.status, 'completed', saved.error);
    assert.equal(saved.retriedSymbols?.length, 1, 'Must abort retry after 1 failed probe stock');
    assert.equal(saved.allNullAlert, true);
  } finally { await jobs2.wait(); await rm(root2, { recursive: true }); }

  // Case 3: Timeout outages (ResearchLimitError) skip retry completely to avoid multi-hour hangs
  const root3 = await mkdtemp(path.join(os.tmpdir(), 'outage-timeout-'));
  const timeoutAttempts = new Map<string, number>();
  const jobs3 = new Jobs({
    root: root3,
    screeningConfig: () => loadScreeningConfig({ LOOKBACK_DAYS: '3' }),
    researchRetryDelayMs: 0,
    resetFrameworkState: async () => {},
    request: async () => { throw new Error('All bhavcopies cached'); },
    researcher: () => async c => {
      timeoutAttempts.set(c.symbol, (timeoutAttempts.get(c.symbol) ?? 0) + 1);
      const err = new Error('Per-stock research deadline exceeded (360000 ms)');
      err.name = 'ResearchLimitError';
      throw err;
    },
    report: async (stock, runId) => reportReference(stock.candidate.symbol, runId),
    publish: async () => {},
  });
  try {
    await jobs3.initialize();
    await seedPair(root3);
    const job = await jobs3.start(date);
    await jobs3.wait();
    const saved = (await jobs3.get(job.id))!;
    assert.equal(saved.status, 'completed', saved.error);
    assert.equal(saved.retriedSymbols, undefined, 'Timeout errors must not trigger sequential retry');
    assert.equal(saved.allNullAlert, true);
    assert.equal(timeoutAttempts.get('ALPHA'), 1);
    assert.equal(timeoutAttempts.get('BETA'), 1);
  } finally { await jobs3.wait(); await rm(root3, { recursive: true }); }
});
