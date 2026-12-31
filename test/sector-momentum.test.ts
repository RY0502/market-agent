import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeSectorGuidance, detectSectorLabels, highlightSectorGuidanceHtml, loadSectorGuidance, parseIndexCloses } from '../src/sector-momentum.js';

const baseCsv = (date: string, nifty: number, pharma: number, defence: number, auto: number, realty: number, it: number) =>
  `Index Name,Index Date,Open Index Value,High Index Value,Low Index Value,Closing Index Value,Points Change,Change(%),Volume,Turnover (Rs. Cr.),P/E,P/B,Div Yield\n` +
  `Nifty 50,${date},${nifty},${nifty},${nifty},${nifty},0,0.0,100,100,21.0,3.1,1.3\n` +
  `Nifty Pharma,${date},${pharma},${pharma},${pharma},${pharma},0,0.5,100,100,50.0,6.0,0.5\n` +
  `Nifty India Defence,${date},${defence},${defence},${defence},${defence},0,1.2,100,100,58.0,11.0,0.5\n` +
  `Nifty Auto,${date},${auto},${auto},${auto},${auto},0,-0.2,100,100,30.0,4.0,1.0\n` +
  `Nifty Realty,${date},${realty},${realty},${realty},${realty},0,-1.0,100,100,38.0,5.0,0.4\n` +
  `Nifty IT,${date},${it},${it},${it},${it},0,-0.4,100,100,19.0,5.0,2.5\n`;

test('parseIndexCloses parses DD-MM-YYYY rows and rejects date mismatches', () => {
  const csv = baseCsv('29-12-2026', 25000, 31000, 9500, 27000, 900, 31500);
  const parsed = parseIndexCloses(csv, '2026-12-29');
  assert.equal(parsed.get('nifty 50')?.close, 25000);
  assert.equal(parsed.get('nifty pharma')?.pe, 50);
  assert.equal(parsed.get('nifty pharma')?.change1dPct, 0.5);
  assert.equal(parseIndexCloses(csv, '2026-12-30').size, 0);
});

test('computeSectorGuidance ranks hot and lagging sectors relative to Nifty 50', () => {
  const baseMap = parseIndexCloses(baseCsv('01-12-2026', 25000, 29000, 9000, 27000, 1000, 32000), '2026-12-01');
  const curMap = parseIndexCloses(baseCsv('29-12-2026', 25250, 31900, 9720, 27270, 900, 31360), '2026-12-29');
  const g = computeSectorGuidance('2026-12-29', '2026-12-01', curMap, baseMap)!;
  assert.ok(g);
  assert.equal(g.niftyLookbackPct, 1);
  assert.equal(g.hotSectors[0]!.label, 'Pharma');
  assert.equal(g.hotSectors[1]!.label, 'Defence');
  assert.equal(g.weakSectors[0]!.label, 'Realty');
  assert.match(g.summaryLine, /Pharma \+10\.0%/);
  assert.match(g.summaryLine, /Realty -10\.0%/);
});

test('loadSectorGuidance caches fetched CSVs and fails safely to null on errors', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sector-mom-'));
  try {
    let calls = 0;
    const mockFetch: typeof fetch = async input => {
      calls++;
      const url = String(input);
      if (url.includes('29122026')) {
        return new Response(baseCsv('29-12-2026', 25250, 31900, 9720, 27270, 900, 31360), { status: 200 });
      }
      if (url.includes('01122026')) {
        return new Response(baseCsv('01-12-2026', 25000, 29000, 9000, 27000, 1000, 32000), { status: 200 });
      }
      return new Response('', { status: 404 });
    };
    const first = await loadSectorGuidance(root, '2026-12-29', '2026-12-01', mockFetch);
    const second = await loadSectorGuidance(root, '2026-12-29', '2026-12-01', mockFetch);
    assert.ok(first && second);
    assert.equal(first.summaryLine, second.summaryLine);
    assert.equal(calls, 2, 'Second call must reuse cached CSV files');

    const failed = await loadSectorGuidance(root, '2026-12-28', '2026-12-01', async () => new Response('', { status: 500 }));
    assert.equal(failed, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('detectSectorLabels and highlightSectorGuidanceHtml bold matched stock sector safely', () => {
  assert.ok(detectSectorLabels({ symbol: 'SAILIFE', name: 'SAI LIFE SCIENCES LTD' }).includes('Pharma'));
  assert.ok(detectSectorLabels({ symbol: 'KRISHNADEF', name: 'KRISHNA DEF AND ALD IND L' }).includes('Defence'));
  assert.deepEqual(detectSectorLabels({ symbol: 'HDFCBANK', name: 'HDFC BANK LTD' }), ['Private Bank', 'Bank']);
  assert.ok(detectSectorLabels({ symbol: 'XYZ', name: 'XYZ CORP', text: 'Leading specialty chemicals manufacturer' }).includes('Chemicals'));

  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const line = 'Leading (2026-12-01 to 2026-12-29, Nifty 50 -2.4%): Pharma +7.1%, Defence -0.9% | Lagging: Realty -5.4%';
  const highlighted = highlightSectorGuidanceHtml(line, ['Pharma'], esc);
  assert.match(highlighted, /<strong[^>]*>Pharma \+7\.1%<\/strong>/);
  assert.doesNotMatch(highlighted, /<strong[^>]*>Defence -0\.9%<\/strong>/);

  const notInList = highlightSectorGuidanceHtml(line, ['IT'], esc);
  assert.match(notInList, /\(Stock sector: <strong>IT<\/strong>\)/);
});
