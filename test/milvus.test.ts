import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MilvusService, createMilvusService, type MarketInsight } from '../src/milvus.js';

test('createMilvusService returns null when no address is configured in env', () => {
  const service = createMilvusService({});
  assert.equal(service, null);
});

test('createMilvusService initializes service when address is provided', () => {
  const mockClient = { hasCollection: async () => ({ value: true }), loadCollectionSync: async () => {} };
  const service = new MilvusService({
    address: 'mock-address',
    client: mockClient,
    similarityThreshold: 0.82,
  });
  assert.ok(service instanceof MilvusService);
  assert.equal(service.collectionName, 'market_insights');
  assert.equal(service.similarityThreshold, 0.82);
});

test('MilvusService searchInsight filters by similarity threshold', async () => {
  const mockClient: any = {
    hasCollection: async () => ({ value: true }),
    loadCollectionSync: async () => {},
    search: async () => ({
      results: [
        {
          id: '101',
          text: 'Acquisition in IT services triggers short term rally',
          category: 'M&A',
          fortification_count: 2,
          last_observed_date: '2026-11-01',
          example_stocks: 'INFY, TCS',
          score: 0.88,
        },
      ],
    }),
  };

  const service = new MilvusService({
    client: mockClient,
    similarityThreshold: 0.85,
  });

  // Score 0.88 >= 0.85 threshold -> returns insight
  const matched = await service.searchInsight(Array(2048).fill(0.1));
  assert.ok(matched);
  assert.equal(matched.id, '101');
  assert.equal(matched.fortification_count, 2);
  assert.equal(matched.score, 0.88);

  // When score is below threshold (e.g. 0.80 < 0.85) -> returns null
  mockClient.search = async () => ({
    results: [
      {
        id: '102',
        text: 'Unrelated pattern',
        score: 0.80,
      },
    ],
  });

  const belowThreshold = await service.searchInsight(Array(2048).fill(0.1));
  assert.equal(belowThreshold, null);
});

test('MilvusService fortifyInsight increments count and appends unique stocks', async () => {
  let upsertData: any = null;
  const mockClient = {
    hasCollection: async () => ({ value: true }),
    loadCollectionSync: async () => {},
    flushSync: async () => {},
    upsert: async (params: any) => {
      upsertData = params;
    },
  };

  const service = new MilvusService({
    client: mockClient,
  });

  const insight: MarketInsight = {
    id: '200',
    text: 'Winning large defense orders triggers positive momentum',
    category: 'Order Win',
    fortification_count: 3,
    last_observed_date: '2026-11-01',
    example_stocks: 'HAL, BEL',
    vector: Array(2048).fill(0.1),
  };

  await service.fortifyInsight(insight, 'BHEL', '2026-11-12');
  assert.ok(upsertData);
  assert.equal(upsertData.data[0].id, '200');
  assert.equal(upsertData.data[0].fortification_count, 4);
  assert.equal(upsertData.data[0].last_observed_date, '2026-11-12');
  assert.equal(upsertData.data[0].example_stocks, 'HAL, BEL, BHEL');
});

test('MilvusService insertInsight creates new insight with fortification_count = 1', async () => {
  let insertData: any = null;
  const mockClient = {
    hasCollection: async () => ({ value: true }),
    loadCollectionSync: async () => {},
    flushSync: async () => {},
    insert: async (params: any) => {
      insertData = params;
    },
  };

  const service = new MilvusService({
    client: mockClient,
  });

  await service.insertInsight(
    Array(2048).fill(0.2),
    'War de-escalation stabilizes energy and gas stocks',
    'Geopolitical',
    '2026-11-12',
    'ONGC',
  );

  assert.ok(insertData);
  assert.equal(insertData.data[0].fortification_count, 1);
  assert.equal(insertData.data[0].category, 'Geopolitical');
  assert.equal(insertData.data[0].example_stocks, 'ONGC');
});

test('MilvusService supports term-based filtering for short_term and monthly facts', async () => {
  const shortTermInsight = {
    id: '301',
    text: 'Stock achieved 5% gain in 3 days confirming profit threshold',
    category: 'Short-Term Price Movement Fact',
    term: 'short_term',
    fortification_count: 2,
    last_observed_date: '2026-11-10',
    example_stocks: 'TATA',
    score: 0.92,
  };

  const monthlyInsight = {
    id: '302',
    text: 'Brand moats and high institutional turnover sustain 30-day positional momentum',
    category: 'Brand & Institutional Liquidity',
    term: 'monthly',
    fortification_count: 4,
    last_observed_date: '2026-11-01',
    example_stocks: 'TITAN',
    score: 0.89,
  };

  const mockClient: any = {
    hasCollection: async () => ({ value: true }),
    loadCollectionSync: async () => {},
    search: async () => ({
      results: [shortTermInsight, monthlyInsight],
    }),
  };

  const service = new MilvusService({
    client: mockClient,
    similarityThreshold: 0.80,
  });

  // Querying for short_term returns short-term insight
  const st = await service.searchInsight(Array(2048).fill(0.1), 1, 0.80, 'short_term');
  assert.ok(st);
  assert.equal(st.id, '301');
  assert.equal(st.term, 'short_term');

  // Querying for monthly returns monthly insight
  const mt = await service.searchInsight(Array(2048).fill(0.1), 1, 0.80, 'monthly');
  assert.ok(mt);
  assert.equal(mt.id, '302');
  assert.equal(mt.term, 'monthly');
});

test('MilvusService searchBySymbol unwraps $meta, enforces exact CSV token match, and insertInsight persists outcome', async () => {
  let capturedFilter = '';
  let capturedInsert: any = null;
  const mockClient: any = {
    hasCollection: async () => ({ value: true }),
    loadCollectionSync: async () => {},
    query: async (params: any) => {
      capturedFilter = params.filter;
      return {
        data: [
          {
            id: 11,
            $meta: {
              text: 'TATAMOTORS missed target',
              category: 'Short-Term Price Movement Fact',
              term: 'short_term',
              outcome: 'negative',
              fortification_count: 1,
              last_observed_date: '2026-11-18',
              example_stocks: 'TATAMOTORS',
            },
          },
          {
            id: 12,
            text: 'TATA achieved +6% gain',
            category: 'Short-Term Price Movement Fact',
            term: 'short_term',
            outcome: 'positive',
            fortification_count: 2,
            last_observed_date: '2026-11-20',
            example_stocks: 'BEL, TATA',
          },
        ],
      };
    },
    insert: async (params: any) => { capturedInsert = params; },
  };

  const service = new MilvusService({ client: mockClient, similarityThreshold: 0.5 });
  const matches = await service.searchBySymbol('TATA', 'short_term');
  assert.match(capturedFilter, /term == "short_term"/);
  assert.equal(matches.length, 1, 'Must match exact token TATA and exclude TATAMOTORS');
  assert.equal(matches[0]!.id, 12);
  assert.equal(matches[0]!.outcome, 'positive');

  await service.insertInsight(Array(2048).fill(0.1), 'Test', 'Cat', '2026-11-21', 'BEL', 'short_term', 'negative');
  assert.equal(capturedInsert.data[0].outcome, 'negative');
  assert.equal(capturedInsert.data[0].term, 'short_term');
});

test('createMilvusService defaults to 768-dim market_insights_cf and CloudflareEmbeddings rotates accounts', async () => {
  const { CloudflareEmbeddings } = await import('../src/embeddings.js');
  const svc = createMilvusService({ MILVUS_URI: 'https://example.zilliz.com', MILVUS_TOKEN: 'tok' })!;
  try {
    assert.equal(svc.collectionName, 'market_insights_cf');
    assert.equal(svc.dimension, 768);
    assert.equal(svc.similarityThreshold, 0.68);
  } finally {
    const client = (svc as any).client;
    if (typeof client?.connectPromise?.catch === 'function') client.connectPromise.catch(() => {});
    if (typeof client?.closeConnection === 'function') await client.closeConnection();
  }

  const calledAccounts: string[] = [];
  const emb = new CloudflareEmbeddings({
    credentials: [
      { accountId: 'acc-1', apiToken: 'tok-1' },
      { accountId: 'acc-2', apiToken: 'tok-2' },
    ],
    request: async input => {
      const url = String(input);
      calledAccounts.push(url);
      if (url.includes('acc-1')) return new Response('rate limit', { status: 429 });
      return Response.json({ success: true, result: { data: [Array(768).fill(0.25)] } });
    },
  });
  const vec = await emb.embedQuery('hello market');
  assert.equal(vec.length, 768);
  assert.equal(calledAccounts.length, 2);
  assert.ok(calledAccounts[0]!.includes('acc-1'));
  assert.ok(calledAccounts[1]!.includes('acc-2'));
});
