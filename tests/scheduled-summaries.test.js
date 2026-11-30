import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEEKLY_CAP_USD, PER_TICK_CAP_USD, MONSTER_THRESHOLD_CHARS, MAX_CONVERSIONS_EXAMINED, envCapUsd,
  currentWeekKey, summarizeWeekSpend, tickAllowance, sortQueueRecencyFirst, computeDraftOnly,
  assembleTick, estimateBillCostUsd, runTick, RECENT_RUNS_COLUMNS, SPEND_PAUSED,
} from '../scripts/scheduled-summaries.js';
import { PRICES_VERIFIED_THROUGH } from '../src/lib/billed-summary-chain.js';

test('caps: constants match the spec', () => {
  // Raised 2026-10-20 (5.00/1.00 -> 25.00/4.00) on Lance's approval once $200 of API credit
  // existed. This test is deliberately a LITERAL assertion and not derived from the source: its
  // whole job is that a cap cannot move without someone editing a test that says the number out
  // loud. Every OTHER test below now derives its allowances from these constants, because those
  // tests are about BEHAVIOUR at an allowance, not about the cap's value.
  assert.equal(WEEKLY_CAP_USD, 25.00);
  assert.equal(PER_TICK_CAP_USD, 4.00);
  assert.equal(MONSTER_THRESHOLD_CHARS, 100000);
});

test('envCapUsd: overrides can only shrink, never grow; junk is ignored', () => {
  process.env.TEST_CAP = '0.50';
  assert.equal(envCapUsd('TEST_CAP', 1.00), 0.50);
  process.env.TEST_CAP = '9.00';
  assert.equal(envCapUsd('TEST_CAP', 1.00), 1.00);
  process.env.TEST_CAP = 'banana';
  assert.equal(envCapUsd('TEST_CAP', 1.00), 1.00);
  delete process.env.TEST_CAP;
});

test('currentWeekKey: UTC ISO-8601 weeks, including year-boundary cases', () => {
  assert.equal(currentWeekKey(new Date('2026-08-15T12:00:00Z')), '2026-W33');
  assert.equal(currentWeekKey(new Date('2026-01-01T00:00:00Z')), '2026-W01');
  assert.equal(currentWeekKey(new Date('2027-01-01T00:00:00Z')), '2026-W53'); // Jan 1 2027 is a Friday of ISO week 53/2026
  assert.equal(currentWeekKey(new Date('2024-12-30T00:00:00Z')), '2025-W01'); // Monday belonging to next ISO year
});

test('summarizeWeekSpend: sums this week, ignores other weeks, counts crashed ticks at full allowance', () => {
  const rows = [
    { status: 'succeeded', detail: { week_key: '2026-W33', spent_usd: 0.40 } },
    { status: 'partial', detail: { week_key: '2026-W33', spent_usd: 0.25 } },
    { status: 'succeeded', detail: { week_key: '2026-W32', spent_usd: 0.90 } }, // other week
    { status: 'running', detail: {} }, // crashed/unclosed: conservative full-tick assumption
  ];
  const out = summarizeWeekSpend(rows, '2026-W33', PER_TICK_CAP_USD);
  assert.equal(out.spentUsd, 0.40 + 0.25 + PER_TICK_CAP_USD);
  assert.equal(out.crashedTicks, 1);
});

test('summarizeWeekSpend: I9 — a crashed row is charged the code default even when THIS tick is running under a lowered env cap', () => {
  const rows = [
    { status: 'running', detail: {} }, // crashed under yesterday's real $1.00 cap
  ];
  // Today's tick is deliberately throttled (e.g. the I7 first-live-tick manual procedure,
  // SUMMARY_TICK_CAP_USD=0.10) — the crashed row must still be charged the full PER_TICK_CAP_USD
  // default, never today's 0.10, or the weekly ledger would under-count real prior spend.
  const out = summarizeWeekSpend(rows, '2026-W33', 0.10);
  assert.equal(out.spentUsd, PER_TICK_CAP_USD);
  assert.equal(out.crashedTicks, 1);
});

test('tickAllowance: min(weekly remaining, per-tick cap), floored at 0', () => {
  assert.equal(tickAllowance({ weeklyCapUsd: 5, weeklySpentUsd: 4.6, perTickCapUsd: 1 }), 0.4 === 0.4 ? Number((5 - 4.6).toFixed(10)) : 0.4);
  assert.equal(tickAllowance({ weeklyCapUsd: 5, weeklySpentUsd: 2, perTickCapUsd: 1 }), 1);
  assert.equal(tickAllowance({ weeklyCapUsd: 5, weeklySpentUsd: 6, perTickCapUsd: 1 }), 0);
});

test('sortQueueRecencyFirst: session DESC, then passage before other, then smallest first', () => {
  const queue = [
    { bill_id: 'a', priority: 'other', text_length: 100 },
    { bill_id: 'b', priority: 'passage', text_length: 900 },
    { bill_id: 'c', priority: 'other', text_length: 50 },
    { bill_id: 'd', priority: 'passage', text_length: 10 },
  ];
  const sessionStart = new Map([['a', '2026-01-01'], ['b', '2026-01-01'], ['c', '2025-01-01'], ['d', '2026-01-01']]);
  const sorted = sortQueueRecencyFirst(queue, sessionStart);
  assert.deepEqual(sorted.map((q) => q.bill_id), ['d', 'b', 'a', 'c']);
});

test('computeDraftOnly: draft-only bills with rejected-attempt counts; published bills excluded', () => {
  const rows = [
    { id: 's1', bill_id: 'x', status: 'draft', bill_text_hash: 'h1' },
    { id: 's2', bill_id: 'x', status: 'rejected', bill_text_hash: 'h1' },
    { id: 's3', bill_id: 'x', status: 'rejected', bill_text_hash: 'h1' },
    { id: 's4', bill_id: 'y', status: 'draft', bill_text_hash: 'h2' },
    { id: 's5', bill_id: 'z', status: 'draft', bill_text_hash: 'h3' },
    { id: 's6', bill_id: 'z', status: 'published', bill_text_hash: 'h3' },
  ];
  const m = computeDraftOnly(rows);
  assert.equal(m.get('x').rejectedCount, 2);
  assert.equal(m.get('x').draftRow.id, 's1');
  assert.equal(m.get('y').rejectedCount, 0);
  assert.equal(m.has('z'), false);
});

test('assembleTick: fresh → conversions → at most ONE monster; parked and ≥2-rejected conversions skipped', () => {
  const out = assembleTick({
    freshQueue: [{ bill_id: 'f1' }, { bill_id: 'f2' }],
    conversions: [
      { bill_id: 'c1', rejectedCount: 0 },
      { bill_id: 'c2', rejectedCount: 2 }, // spec: skip ≥2 prior rejected attempts
      { bill_id: 'c3', rejectedCount: 1 },
    ],
    monsters: [{ bill_id: 'm1' }, { bill_id: 'm2' }],
    parkedIds: new Set(['c3', 'f2']),
  });
  assert.deepEqual(out.map((e) => `${e.lane}:${e.item.bill_id}`), ['fresh:f1', 'conversion:c1', 'monster:m1']);
});

test('estimateBillCostUsd: I3 — matches the review\'s own worked example, padded above the real worst case', () => {
  // 400k-char bill: input (100000/1e6 Mtok * 7.0) + $0.665 fixed output ceiling ≈ $1.365 —
  // deliberately above the real worst-case chain cost the review itself computed (~$0.99: haiku
  // author 100k-in/16k-out + sonnet verify 100k-in/32k-out + sonnet provisions 100k-in/4k-out +
  // coverage ~$0.05), never below it.
  const est400k = estimateBillCostUsd(400000);
  assert.ok(Math.abs(est400k - 1.365) < 0.001, `expected ~1.365, got ${est400k}`);
  assert.ok(est400k > 0.99, 'the padded estimate must stay above the real worst-case cost');
  // A trivially small bill still costs at least the fixed output ceiling — the guard is never
  // free, since every chain call pays fixed per-stage output tokens regardless of input size.
  assert.ok(Math.abs(estimateBillCostUsd(0) - 0.665) < 0.0001);
});

function fakeDeps(overrides = {}) {
  const calls = {
    childCli: [], closed: [], logs: [], records: [], parkedWrites: [], overflowWrites: [],
  };
  return {
    calls,
    deps: {
      client: {},
      anthropic: {},
      now: () => new Date('2026-08-15T12:00:00Z'),
      acquireLockFn: () => ({ acquired: true, nonce: 'n1', reason: 'fresh' }),
      releaseLockFn: () => {},
      selectRecentRuns: async () => overrides.recentRuns ?? [],
      openRunFn: async () => 'run-1',
      closeRunFn: async (client, runId, status, detail) => { calls.closed.push({ runId, status, detail }); },
      runChildCliFn: (script, args) => {
        calls.childCli.push({ script, args });
        if (args[0] === 'plan') return { parsed: { queue: overrides.queue ?? [] } };
        return { parsed: overrides.recordResult ?? { counts: { published: 1, gated: 0, failures: 0 }, gated: [], failures: [] } };
      },
      loadSessionStartByBill: async () => overrides.sessionStart ?? new Map(),
      loadSummaryRows: async () => overrides.summaryRows ?? [],
      loadTextRow: async (billId) => (overrides.texts ?? {})[billId] ?? null,
      loadDraftObjectionsFn: async () => overrides.draftObjections ?? { priorSummary: { what_it_does: [{ point: 'p', section: 's' }], stated_purpose: '' }, objections: ['fix it'], hasVerifications: true },
      runBillChainFn: async (a, tracker, { bill }) => {
        tracker.record('claude-haiku-4-5', { input_tokens: 10000, output_tokens: 1000 }, `author:${bill.identifier}`);
        return { envelope: { bill_id: bill.bill_id, identifier: bill.identifier, bill_text_hash: bill.bill_text_hash, summary: {}, verdicts: [], completeness: {}, provenance: 'api', author_model: 'claude-haiku-4-5', verifier_model: 'claude-sonnet-5' } };
      },
      writeRecordsFile: (p, payload) => { calls.records.push({ p, payload }); },
      appendLog: (line) => { calls.logs.push(line); },
      readParked: () => overrides.parked ?? {},
      writeParked: (payload) => { calls.parkedWrites.push(payload); },
      readOverflowParks: () => (overrides.overflowParks === undefined ? {} : overrides.overflowParks),
      writeOverflowParks: (payload) => { calls.overflowWrites.push(payload); },
      dryRun: overrides.dryRun ?? false,
      // Explicitly FALSE so the ~30 tests below keep exercising the billed path after the
      // 2026-11-29 spend pause shipped with SPEND_PAUSED = true. Without this line every one of
      // them would return {outcome:'spend-paused'} and assert nothing about the pipeline, which is
      // a suite that passes by not looking. The pause itself is pinned by its own tests at the
      // bottom of this file, in both directions.
      spendPaused: overrides.spendPaused ?? false,
      ...overrides.deps,
    },
  };
}

// ---------------------------------------------------------------------------
// A park is PERMANENT - it removes a bill from every future tick's budget - so it must only ever
// follow a failure that will RECUR. 2026-10-20: one tick parked HB 594, HB 1909 and SB 748 because
// the completeness CHECKER mis-shaped its own output, discarding three publishable bills forever.
// These two tests pin the distinction in both directions; without the negative one, a future change
// that drops the `retryable` flag would silently restore the old behaviour and nothing would fail.
// ---------------------------------------------------------------------------

test('runTick: a RETRYABLE checker malformation is NOT parked - the bill stays eligible', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'b-stoch', identifier: 'HB 594', title: 'T', bill_text_hash: 'h', text_length: 500, priority: 'other' }],
    texts: { 'b-stoch': { content: 'text', content_hash: 'h' } },
    recordResult: {
      counts: { published: 0, gated: 0, failures: 1 },
      gated: [],
      failures: [{
        bill_id: 'b-stoch',
        error: 'MalformedSummaryError',
        message: "completeness check for bill HB 594 is malformed — key_provisions has 9 entries, outside the required 3-7",
        retryable: true,
      }],
    },
  });
  await runTick(deps);
  assert.equal(calls.parkedWrites.length, 0, 'a stochastic checker failure must never write a park');
  assert.equal(calls.closed[0].detail.parked, 0);
  // It must still be VISIBLE - an unparked failure that reports nothing is just a silent loss.
  assert.ok(
    calls.closed[0].detail.skipped.some((x) => /NOT parked \(stays eligible/.test(x.reason)),
    'the tick must say out loud that it declined to park, and why',
  );
});

test('runTick: a NON-retryable malformation is still parked - the fix must not disable parking', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'b-struct', identifier: 'HB 700', title: 'T', bill_text_hash: 'h', text_length: 500, priority: 'other' }],
    texts: { 'b-struct': { content: 'text', content_hash: 'h' } },
    recordResult: {
      counts: { published: 0, gated: 0, failures: 1 },
      gated: [],
      failures: [{
        bill_id: 'b-struct',
        error: 'MalformedSummaryError',
        message: 'summary has zero what_it_does bullets',
        retryable: false,
      }],
    },
  });
  await runTick(deps);
  assert.equal(calls.closed[0].detail.parked, 1);
  assert.equal(calls.parkedWrites.length, 1);
  assert.ok(calls.parkedWrites[0]['b-struct'], 'the structural failure is the one that still parks');
});

test('runTick: a failure with NO retryable field parks - absent is not retryable, so an old record CLI stays safe', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'b-old', identifier: 'HB 800', title: 'T', bill_text_hash: 'h', text_length: 500, priority: 'other' }],
    texts: { 'b-old': { content: 'text', content_hash: 'h' } },
    recordResult: {
      counts: { published: 0, gated: 0, failures: 1 },
      gated: [],
      failures: [{ bill_id: 'b-old', error: 'MalformedSummaryError', message: 'malformed' }],
    },
  });
  await runTick(deps);
  assert.equal(calls.closed[0].detail.parked, 1, 'undefined must not be read as retryable');
});

test('runTick: budget-exhausted week opens NO run row and spends nothing', async () => {
  const { deps, calls } = fakeDeps({
    recentRuns: [{ status: 'succeeded', detail: { week_key: '2026-W33', spent_usd: WEEKLY_CAP_USD } }],
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'budget-exhausted');
  assert.equal(calls.closed.length, 0);
});

test('runTick: a fresh bill flows plan → chain → records file → record CLI → closed run with honest detail', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 'text', content_hash: 'h1' } },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'ok');
  assert.equal(calls.records.length, 1); // fresh records file only (no conversions this tick)
  assert.equal(calls.closed[0].status, 'succeeded');
  assert.equal(calls.closed[0].detail.week_key, '2026-W33');
  assert.ok(calls.closed[0].detail.spent_usd > 0);
  assert.equal(calls.closed[0].detail.lanes.fresh, 1);
});

test('runTick: billing error stops the tick, marks balance_depleted, logs BALANCE DEPLETED', async () => {
  let chainCalls = 0;
  const { deps, calls } = fakeDeps({
    queue: [
      { bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' },
      { bill_id: 'f2', identifier: 'HB 2', title: 'T', bill_text_hash: 'h2', text_length: 600, priority: 'other' },
    ],
    texts: { f1: { content: 't', content_hash: 'h1' }, f2: { content: 't', content_hash: 'h2' } },
    deps: {
      runBillChainFn: async () => {
        chainCalls += 1;
        const e = new Error('Your credit balance is too low'); e.status = 400; throw e;
      },
    },
  });
  const report = await runTick(deps);
  assert.equal(report.balanceDepleted, true);
  assert.equal(calls.closed[0].detail.balance_depleted, true);
  assert.ok(calls.logs.some((l) => /BALANCE DEPLETED/.test(l)));
  // Regression guard (task-4 review, finding 2): the assertions above would still pass even if
  // the loop continued past the billing error to bill f2 — pin the actual `break` behavior so a
  // future regression (the loop no longer stopping after a billing error) fails loudly. Only ONE
  // chain call ever fires (f1's), f2 is never attempted, and f1's own failed attempt is recorded
  // as a balance-depleted stop, not a generic skip.
  assert.equal(chainCalls, 1);
  assert.equal(calls.closed[0].detail.lanes.fresh, 0);
  assert.equal(calls.closed[0].detail.skipped.length, 0);
});

test('runTick: monster-lane 1.5x-allowance headroom gate — attempted with ample headroom, excluded (skipped, no chain call) without it', async () => {
  // text_length just over MONSTER_THRESHOLD_CHARS (100001, not the old 200000): I3's own
  // pre-bill estimateBillCostUsd guard (a SEPARATE, additive check — see the dedicated I3 test
  // below) must not itself exclude the "ample" sub-case here. estimateBillCostUsd(100001) ≈
  // $0.84, comfortably under the default tick allowance; estimateBillCostUsd(200000) ≈ $1.015
  // would not have been, which is exactly the I3 test's own point made with a bigger bill.
  const monsterQueue = [{
    bill_id: 'm1', identifier: 'HB 9', title: 'T', bill_text_hash: 'hm', text_length: 100001, priority: 'other',
  }];
  const monsterTexts = { m1: { content: 't', content_hash: 'hm' } };

  // Sub-case A: the default allowance (PER_TICK_CAP_USD, no prior spend this week) is comfortably above the gate
  // (1.5 * the 0.05 worst-bill floor = $0.075) — the monster is attempted and its chain call fires.
  let ampleChainCalls = 0;
  const ample = fakeDeps({
    queue: monsterQueue,
    texts: monsterTexts,
    deps: {
      runBillChainFn: async (a, tracker, { bill }) => {
        ampleChainCalls += 1;
        tracker.record('claude-haiku-4-5', { input_tokens: 10000, output_tokens: 1000 }, `author:${bill.identifier}`);
        return {
          envelope: {
            bill_id: bill.bill_id, identifier: bill.identifier, bill_text_hash: bill.bill_text_hash, summary: {}, verdicts: [], completeness: {}, provenance: 'api', author_model: 'claude-haiku-4-5', verifier_model: 'claude-sonnet-5',
          },
        };
      },
    },
  });
  await runTick(ample.deps);
  assert.equal(ampleChainCalls, 1);
  assert.equal(ample.calls.closed[0].detail.lanes.monster, 1);
  assert.equal(ample.calls.closed[0].detail.skipped.length, 0);

  // Sub-case B: prior spend leaves only a $0.06 tick allowance — at-or-below the
  // same 1.5x gate ($0.075) — the monster is excluded BEFORE any chain call and lands as a skip.
  let tightChainCalls = 0;
  const tight = fakeDeps({
    queue: monsterQueue,
    texts: monsterTexts,
    recentRuns: [{ status: 'succeeded', detail: { week_key: '2026-W33', spent_usd: WEEKLY_CAP_USD - 0.06 } }],
    deps: {
      runBillChainFn: async () => { tightChainCalls += 1; throw new Error('must not be called — gate should exclude this bill first'); },
    },
  });
  await runTick(tight.deps);
  assert.equal(tightChainCalls, 0);
  assert.equal(tight.calls.closed[0].detail.lanes.monster, 0);
  assert.equal(tight.calls.closed[0].detail.skipped.length, 1);
});

test('runTick: I3 — pre-bill cost-estimate guard skips an under-funded bill BEFORE any chain call, even when the OLD 1.5x-worst-bill gate alone would have let it through; ample allowance and a tight-but-sufficient allowance both still run', async () => {
  // Sub-case A: a 400k-char monster (the review's own worked example, ~$1.365 estimate) under a
  // $1.00 tick allowance, pinned here via prior weekly spend. The OLD monster-specific
  // 1.5x-worst-bill gate would have passed this (1.00 > 1.5 * 0.05 = 0.075) — the NEW I3 guard is
  // what actually excludes it.
  //
  // The $1.00 allowance is now PINNED rather than inherited from PER_TICK_CAP_USD, which is the
  // substantive repair in this file. When the per-tick cap rose to $4.00 this test went green-to-red
  // for the right reason and the wrong cause: a $1.365 bill is simply AFFORDABLE at $4.00, so the
  // guard correctly let it through and the assertion that it was excluded failed. Pinning the
  // allowance keeps the test about the guard instead of about the cap.
  let bigChainCalls = 0;
  const big = fakeDeps({
    queue: [{
      bill_id: 'm2', identifier: 'HB 99', title: 'T', bill_text_hash: 'hm2', text_length: 400000, priority: 'other',
    }],
    texts: { m2: { content: 't', content_hash: 'hm2' } },
    recentRuns: [{ status: 'succeeded', detail: { week_key: '2026-W33', spent_usd: WEEKLY_CAP_USD - 1.00 } }],
    deps: {
      runBillChainFn: async () => { bigChainCalls += 1; throw new Error('must not be called — I3 guard should exclude this bill first'); },
    },
  });
  const bigReport = await runTick(big.deps);
  assert.equal(bigChainCalls, 0);
  assert.equal(bigReport.detail.lanes.monster, 0);
  assert.equal(bigReport.detail.skipped.length, 1);
  assert.match(bigReport.detail.skipped[0].reason, /pre-bill cost estimate/);
  assert.equal(big.calls.closed[0].status, 'partial'); // a non-routine (I3-estimate) skip still marks partial

  // Sub-case B: a small FRESH-lane bill under a genuinely tight remaining allowance ($0.70, via
  // prior weekly spend of WEEKLY_CAP_USD - 0.70) still runs — its estimate (~$0.666, near the fixed output
  // floor) fits comfortably, unlike the 400k monster above at the very same allowance.
  let smallChainCalls = 0;
  const small = fakeDeps({
    queue: [{ bill_id: 'f9', identifier: 'HB 9', title: 'T', bill_text_hash: 'hf9', text_length: 500, priority: 'other' }],
    texts: { f9: { content: 't', content_hash: 'hf9' } },
    recentRuns: [{ status: 'succeeded', detail: { week_key: '2026-W33', spent_usd: WEEKLY_CAP_USD - 0.70 } }], // allowance = $0.70
    deps: {
      runBillChainFn: async (a, tracker, { bill }) => {
        smallChainCalls += 1;
        tracker.record('claude-haiku-4-5', { input_tokens: 100, output_tokens: 100 }, `author:${bill.identifier}`);
        return {
          envelope: {
            bill_id: bill.bill_id, identifier: bill.identifier, bill_text_hash: bill.bill_text_hash, summary: {}, verdicts: [], completeness: {}, provenance: 'api', author_model: 'claude-haiku-4-5', verifier_model: 'claude-sonnet-5',
          },
        };
      },
    },
  });
  await runTick(small.deps);
  assert.equal(smallChainCalls, 1);
  assert.equal(small.calls.closed[0].detail.lanes.fresh, 1);
  assert.equal(small.calls.closed[0].detail.skipped.length, 0);
});

test('runTick: I4 — a throwing record CLI call (recordLane) is caught; the run still closes honestly (status partial), the error lands in detail.skipped, records file already on disk', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 't', content_hash: 'h1' } },
    deps: {
      runChildCliFn: (script, args) => {
        if (args[0] === 'plan') return { parsed: { queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }] } };
        const e = new Error('summary-queue.js exceeded its timeout and was killed (ETIMEDOUT)');
        e.code = 'ETIMEDOUT';
        throw e;
      },
    },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'ok');
  assert.equal(calls.closed.length, 1);
  assert.equal(calls.closed[0].status, 'partial');
  assert.ok(calls.closed[0].detail.skipped.some((s) => /ETIMEDOUT/.test(s.reason)));
  assert.equal(calls.records.length, 1); // the records file was written before the throw — never lost
});

// 2026-11-04: seven `running` rows stranded between 2026-10-20 and 2026-11-03 (six of this source,
// one legiscan) and failed the ingest health check on EVERY run since, which is what the daily
// GitHub failure email was. On each stranded morning the tick opened its row and then died before
// recordLane (no records file) and before closeRun (no log line - stderr vanishes with the console
// window), so nothing said why. A throw anywhere between openRun and closeRun outside the per-bill
// try used to escape runTick uncaught. It must instead close the row honestly as `failed`, put the
// error in detail, log it, and still rethrow so main() keeps its non-zero exit.
test('runTick: a throw between openRun and closeRun (an unguarded records-file write) closes the run as failed, logs it, and rethrows - no stranded running row', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 't', content_hash: 'h1' } },
    deps: { writeRecordsFile: () => { throw new Error('EACCES: records dir not writable'); } },
  });
  await assert.rejects(() => runTick(deps), /EACCES/);
  assert.equal(calls.closed.length, 1);
  assert.equal(calls.closed[0].runId, 'run-1');
  assert.equal(calls.closed[0].status, 'failed');
  assert.match(calls.closed[0].detail.error, /EACCES/);
  assert.ok(calls.logs.some((l) => /CRASHED/.test(l) && /EACCES/.test(l)));
});

test('runTick: I5 — a throwing plan CLI is caught, logged, and returns plan-failed without opening a run row', async () => {
  const { deps, calls } = fakeDeps({
    deps: {
      runChildCliFn: (script, args) => {
        if (args[0] === 'plan') {
          const e = new Error('summary-queue.js exceeded its 900000ms timeout and was killed (ETIMEDOUT)');
          e.code = 'ETIMEDOUT';
          throw e;
        }
        return { parsed: { counts: { published: 1, gated: 0, failures: 0 }, gated: [], failures: [] } };
      },
    },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'plan-failed');
  assert.equal(calls.closed.length, 0);
  assert.ok(calls.logs.some((l) => /plan CLI failed/.test(l)));
});

test('runTick: I8 — MAX_CONVERSIONS_EXAMINED caps how many draft-only bills are examined per tick; routine ineligibility skips do not force status partial', async () => {
  const summaryRows = [];
  const texts = {};
  const total = MAX_CONVERSIONS_EXAMINED + 10;
  for (let i = 0; i < total; i += 1) {
    const billId = `c${i}`;
    summaryRows.push({
      id: `s${i}`, bill_id: billId, status: 'draft', bill_text_hash: `h${i}`, created_at: `2026-01-${String(1 + (i % 28)).padStart(2, '0')}T00:00:00Z`,
    });
    texts[billId] = { content: 't', content_hash: `h${i}` };
  }
  const { deps, calls } = fakeDeps({
    queue: [], // no fresh/monster lane items — isolate the conversion lane
    summaryRows,
    texts,
    deps: {
      // Every draft is routinely ineligible (no verifications on file) — the review's own
      // "hundreds of draft-only bills examined forever" scenario.
      loadDraftObjectionsFn: async () => ({ priorSummary: {}, objections: [], hasVerifications: false }),
    },
  });
  const report = await runTick(deps);
  const routineSkips = calls.closed[0].detail.skipped.filter((s) => /no objections\/verifications/.test(s.reason));
  assert.equal(routineSkips.length, MAX_CONVERSIONS_EXAMINED, 'only MAX_CONVERSIONS_EXAMINED entries are ever examined, not all ' + total);
  assert.equal(calls.closed[0].status, 'succeeded', 'a tick that only skips routine, ineligible conversions is NOT partial');
  assert.equal(report.detail.published, 0);
});

test('runTick: I8 — a non-routine skip (e.g. a bill_texts hash mismatch) still marks status partial', async () => {
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 't', content_hash: 'WRONG-HASH' } }, // mismatch vs. queue's h1
  });
  await runTick(deps);
  assert.equal(calls.closed[0].status, 'partial');
  assert.match(calls.closed[0].detail.skipped[0].reason, /hash mismatch/);
});

test('runTick: I9-adjacent fix-in-passing — an unreadable (null) parked read never triggers writeParked, even when new park-worthy failures exist this tick', async () => {
  let writeParkedCalls = 0;
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 't', content_hash: 'h1' } },
    recordResult: { counts: { published: 0 }, gated: [], failures: [{ bill_id: 'f1', error: 'MalformedSummaryError', message: 'checker floor' }] },
    deps: {
      readParked: () => null, // simulates an unreadable/corrupt parked.json
      writeParked: () => { writeParkedCalls += 1; },
    },
  });
  await runTick(deps);
  assert.equal(writeParkedCalls, 0);
  assert.ok(calls.logs.some((l) => /parked\.json was unreadable/.test(l)));
});

test('runTick: T4-triage — the conversion lane happy path actually spends: a draft-only bill with objections runs reAuthor, records, and closes published', async () => {
  let chainArgs = null;
  const { deps, calls } = fakeDeps({
    queue: [], // no fresh/monster items — isolate the conversion lane
    summaryRows: [
      { id: 's1', bill_id: 'c1', status: 'draft', bill_text_hash: 'hc1', created_at: '2026-08-01T00:00:00Z' },
    ],
    texts: { c1: { content: 'bill text', content_hash: 'hc1' } },
    draftObjections: {
      priorSummary: { what_it_does: [{ point: 'p', section: 's' }], stated_purpose: '' },
      objections: ['fix the citation'],
      hasVerifications: true,
      identifier: 'HB 1',
      title: 'Test Bill',
    },
    recordResult: { counts: { published: 1, gated: 0, failures: 0 }, gated: [], failures: [] },
    deps: {
      runBillChainFn: async (a, tracker, args) => {
        chainArgs = args;
        tracker.record('claude-haiku-4-5', { input_tokens: 5000, output_tokens: 500 }, `reauthor:${args.bill.identifier}`);
        return {
          envelope: {
            bill_id: args.bill.bill_id, identifier: args.bill.identifier, bill_text_hash: args.bill.bill_text_hash, summary: {}, verdicts: [], completeness: {}, provenance: 'api', author_model: 'claude-haiku-4-5', verifier_model: 'claude-sonnet-5',
          },
        };
      },
    },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'ok');
  assert.ok(chainArgs, 'runBillChainFn must have been called');
  assert.ok(chainArgs.reAuthor, 'the conversion lane must pass reAuthor args');
  assert.deepEqual(chainArgs.reAuthor.objections, ['fix the citation']);
  assert.equal(chainArgs.bill.bill_id, 'c1');
  assert.equal(chainArgs.bill.identifier, 'HB 1');
  assert.equal(calls.records.length, 1); // the drafts records file, written once
  assert.equal(calls.closed[0].status, 'succeeded');
  assert.equal(calls.closed[0].detail.lanes.conversion, 1);
  assert.equal(calls.closed[0].detail.published, 1);
});

test('runTick: MalformedSummaryError from record parks the bill durably', async () => {
  const parkedWrites = [];
  const { deps } = fakeDeps({
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 't', content_hash: 'h1' } },
    recordResult: { counts: { published: 0 }, gated: [], failures: [{ bill_id: 'f1', error: 'MalformedSummaryError', message: 'checker floor' }] },
    deps: { writeParked: (obj) => parkedWrites.push(obj) },
  });
  await runTick(deps);
  assert.equal(parkedWrites.length, 1);
  assert.ok(parkedWrites[0].f1);
  assert.match(parkedWrites[0].f1.reason, /checker floor/);
});

test('runTick: dry-run assembles lanes but never opens a run, spends, or records', async () => {
  const { deps, calls } = fakeDeps({
    dryRun: true,
    queue: [{ bill_id: 'f1', identifier: 'HB 1', title: 'T', bill_text_hash: 'h1', text_length: 500, priority: 'other' }],
    texts: { f1: { content: 't', content_hash: 'h1' } },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'dry-run');
  assert.equal(report.lanes.length, 1);
  assert.equal(calls.closed.length, 0);
  assert.equal(calls.records.length, 0);
});

test('runTick: lock not acquired exits quietly without touching anything', async () => {
  const { deps, calls } = fakeDeps({ deps: { acquireLockFn: () => ({ acquired: false, reason: 'already-running' }) } });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'already-running');
  assert.equal(calls.closed.length, 0);
});

// Regression, 2026-09-02. The price-expiry guard (7e614ea) read `new Date()` inside a function
// whose whole design is clock-injectable, so on 2026-09-01 ten runTick tests went red for a reason
// none of them was about. A guard that reaches around dependency injection to the wall clock makes
// every test of the code it guards depend on the day it is run. These two pin the injection itself,
// not the outcome on any particular date.
test('runTick: the price-expiry guard reads the INJECTED clock, not the wall clock', async () => {
  const expired = new Date(`${PRICES_VERIFIED_THROUGH}T00:00:00Z`);
  expired.setUTCDate(expired.getUTCDate() + 1);
  const { deps, calls } = fakeDeps({
    queue: [{ bill_id: 'b1', identifier: 'HB 1', bill_text_hash: 'h1' }],
    texts: { b1: { bill_id: 'b1', content: 'text', content_hash: 'h1' } },
    deps: { now: () => expired },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'skipped-prices-unverified');
  assert.match(report.detail, /price table unverified/);
  // The whole point of skipping BEFORE openRun: no run row to strand, nothing spent.
  assert.equal(calls.closed.length, 0);
  assert.equal(calls.records.length, 0);
  // ...but it MUST still leave a trace. Skipping before openRun writes no run row, so without a
  // log line the tick is indistinguishable from a tick that never ran at all - which is exactly
  // what happened between 2026-08-31 and 09-04, while the docs asserted a daily skip that no
  // artifact could confirm. An expected absence with no evidence disarms the check for a real one.
  assert.equal(calls.logs.filter((l) => /prices unverified/.test(l)).length, 1);
});

test('runTick: an in-window injected clock does not trip the price guard', async () => {
  const inWindow = new Date(`${PRICES_VERIFIED_THROUGH}T00:00:00Z`);
  const { deps } = fakeDeps({ deps: { now: () => inWindow } });
  const report = await runTick(deps);
  assert.notEqual(report.outcome, 'skipped-prices-unverified');
});

// ---------------------------------------------------------------------------
// A stranded row burdens ONLY its own week (2026-11-04).
//
// The running-row branch used to charge the conservative cap with no week_key check, while every
// other row is filtered to the week being summed. One stranded row therefore consumed budget in
// every week, permanently, until closed. Measured: six rows stranded 2026-10-20..11-04, $4.00 each
// against a $25.00 cap, and ISO week 2026-W45 spent only $3.41 of its cap as a result.
//
// The three cases below are the whole contract: charge it in its own week, do not charge it
// elsewhere, and when the week cannot be known, charge it anyway.
// ---------------------------------------------------------------------------

test('summarizeWeekSpend: a stranded row IS charged in the week it started', () => {
  const rows = [{ status: 'running', started_at: '2026-08-15T12:00:00Z', detail: {} }];
  const out = summarizeWeekSpend(rows, '2026-W33', PER_TICK_CAP_USD);
  assert.equal(out.spentUsd, PER_TICK_CAP_USD);
  assert.equal(out.crashedTicks, 1);
});

test('summarizeWeekSpend: a stranded row is NOT charged against an unrelated week', () => {
  // The defect this fixes. Before the fix this returned PER_TICK_CAP_USD for every weekKey asked,
  // so a single crash in W33 silently ate budget in W34, W35 and onward for as long as it sat open.
  const rows = [{ status: 'running', started_at: '2026-08-15T12:00:00Z', detail: {} }];
  const out = summarizeWeekSpend(rows, '2026-W44', PER_TICK_CAP_USD);
  assert.equal(out.spentUsd, 0, 'a crash in another week must not consume this week');
  assert.equal(out.crashedTicks, 0);
});

test('summarizeWeekSpend: a stranded row with NO usable started_at is still charged - unknown is treated as spent', () => {
  // The safe fallback, and it is deliberate: this function's doctrine is that unknown spend counts
  // as spent. Skipping an undatable crash would be the one failure direction that costs money.
  for (const started of [undefined, null, '', 'not a date']) {
    const out = summarizeWeekSpend([{ status: 'running', started_at: started, detail: {} }], '2026-W44', PER_TICK_CAP_USD);
    assert.equal(out.spentUsd, PER_TICK_CAP_USD, `started_at=${JSON.stringify(started)} must still be charged`);
    assert.equal(out.crashedTicks, 1);
  }
});

test('summarizeWeekSpend: scoping did not weaken the I9 floor - a lowered caller cap cannot under-charge a crash', () => {
  // Guards the interaction between the two rules: the row is in-week, so it is charged, and the
  // charge is still the code default rather than today's throttled cap.
  const rows = [{ status: 'running', started_at: '2026-08-15T12:00:00Z', detail: {} }];
  const out = summarizeWeekSpend(rows, '2026-W33', 0.10);
  assert.equal(out.spentUsd, PER_TICK_CAP_USD);
});

test('summarizeWeekSpend: a CLOSED crash carrying the estimated charge counts the same as it did open', () => {
  // End-to-end property across the two files: close-stranded-runs writes spent_usd + week_key, so
  // tidying a row up must not change the week's total. Before the fix this summed to 0.
  const open = summarizeWeekSpend(
    [{ status: 'running', started_at: '2026-08-15T12:00:00Z', detail: {} }],
    '2026-W33', PER_TICK_CAP_USD,
  );
  const closed = summarizeWeekSpend(
    [{ status: 'failed', started_at: '2026-08-15T12:00:00Z', detail: { week_key: '2026-W33', spent_usd: PER_TICK_CAP_USD } }],
    '2026-W33', PER_TICK_CAP_USD,
  );
  assert.equal(closed.spentUsd, open.spentUsd, 'closing a row must not change what the week was charged');
});

// ---------------------------------------------------------------------------
// max_tokens overflow: permanent, hash-keyed, UNPAID (2026-11-06).
//
// Appropriations bills exceed the output allowance and were retried on every tick - HB 2 ten times
// between 2026-10-20 and 2026-11-05, each retry paying for a discarded output
// (docs/EXPECTED_FAILURES.md entry 4). Agreed shape, from RapidForge under JOINT_CHANGE_PROTOCOL:
// permanent on unchanged input, keyed by text hash, split out of `skipped`, and counted where a
// person sees it.
//
// The expensive half of this is "UNPAID". A suppression that still ran the chain would be a
// relabelling, not a fix, so the first test asserts zero chain calls and zero spend - the only
// assertion here that money depends on.
// ---------------------------------------------------------------------------

const OVERFLOW_BILL = {
  bill_id: 'ovf1', identifier: 'HB 2', title: 'Appropriations', bill_text_hash: 'hash-aaa', text_length: 100,
};

function overflowStore(overrides = {}) {
  return {
    'ovf1@hash-aaa': {
      bill_id: 'ovf1', identifier: 'HB 2', stage: 'coverage', max_tokens: 3000,
      text_hash: 'hash-aaa', recorded_at: '2026-11-05T12:00:00Z', reason: 'hit max_tokens',
      ...overrides,
    },
  };
}

test('runTick: an overflow-parked bill costs NOTHING - no chain call, no spend, not even attempted', async () => {
  let chainCalls = 0;
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    overflowParks: overflowStore(),
    deps: { runBillChainFn: async () => { chainCalls += 1; throw new Error('must never be called'); } },
  });
  await runTick(deps);
  assert.equal(chainCalls, 0, 'suppression that still pays the chain is a relabelling, not a fix');
  const closed = calls.closed.at(-1);
  assert.equal(Number(closed.detail.spent_usd ?? 0), 0, 'the whole point: zero dollars on a bill known to overflow');
  assert.equal(closed.detail.attempted ?? 0, 0, 'nothing was attempted, so it must not be counted as attempted');
});

test('runTick: an overflow-parked bill lands in permanent_skips, NOT in skipped', async () => {
  // The split RapidForge asked for. Leaving it in `skipped` would hide a permanent exclusion among
  // transient ones, which is the blind spot being fixed, not a fix.
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    overflowParks: overflowStore(),
  });
  await runTick(deps);
  const d = calls.closed.at(-1).detail;
  assert.equal((d.permanent_skips ?? []).length, 1);
  assert.equal(d.permanent_skips[0].identifier, 'HB 2');
  assert.match(d.permanent_skips[0].reason, /max_tokens/);
  assert.match(d.permanent_skips[0].reason, /UNPAID/, 'a person reading this must see no money was spent');
  assert.equal(
    (d.skipped ?? []).filter((x) => String(x.identifier) === 'HB 2').length, 0,
    'a permanent exclusion must not also appear in the transient bucket',
  );
});

test('runTick: an overflow-parked bill is counted where a person sees it - the tick log line', async () => {
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    overflowParks: overflowStore(),
  });
  await runTick(deps);
  assert.ok(
    calls.logs.some((l) => /permanent_skips=1/.test(l)),
    `the one-line-per-tick log must carry the count; got: ${JSON.stringify(calls.logs)}`,
  );
});

test('runTick: a max_tokens failure WRITES an overflow record keyed by bill and text hash', async () => {
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    deps: { runBillChainFn: async () => { throw new Error('coverage:HB 2: hit max_tokens'); } },
  });
  await runTick(deps);
  const written = calls.overflowWrites.at(-1);
  assert.ok(written, 'a max_tokens stop must be recorded, or the next tick pays again');
  assert.ok(written['ovf1@hash-aaa'], 'keyed by bill + text hash, so an amended bill retries');
  assert.equal(written['ovf1@hash-aaa'].stage, 'coverage');
  assert.equal(written['ovf1@hash-aaa'].max_tokens, 3000, 'the limit it hit, so the park can expire');
});

test('runTick: a max_tokens failure does NOT touch parked.json - that store means human judgement', async () => {
  // parked.json is keyed by bill_id alone and is unparked by a person. Writing a self-expiring,
  // hash-scoped record into it would corrupt both meanings and collide with the unpark awaiting Lance.
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    deps: { runBillChainFn: async () => { throw new Error('coverage:HB 2: hit max_tokens'); } },
  });
  await runTick(deps);
  assert.equal(calls.parkedWrites.length, 0, 'the human park store must be left alone');
});

test('runTick: a NON-max_tokens chain failure writes no overflow record and stays transient', async () => {
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    deps: { runBillChainFn: async () => { throw new Error('coverage:HB 2: refused to answer'); } },
  });
  await runTick(deps);
  assert.equal(calls.overflowWrites.length, 0, 'only a max_tokens stop is permanent');
  const d = calls.closed.at(-1).detail;
  assert.ok((d.skipped ?? []).some((x) => /refused/.test(x.reason)), 'it belongs in the transient bucket');
});

test('runTick: an overflow park EXPIRES by itself once the bill text changes', async () => {
  // The store holds hash-aaa; the queue now offers hash-bbb, a different input.
  let chainCalls = 0;
  const { deps } = fakeDeps({
    queue: [{ ...OVERFLOW_BILL, bill_text_hash: 'hash-bbb' }],
    texts: { ovf1: { content: 'amended text', content_hash: 'hash-bbb' } },
    overflowParks: overflowStore(),
    deps: {
      runBillChainFn: async (a, tracker, { bill }) => {
        chainCalls += 1;
        return {
          envelope: {
            bill_id: bill.bill_id, identifier: bill.identifier, bill_text_hash: bill.bill_text_hash,
            summary: {}, verdicts: [], completeness: {}, provenance: 'api',
            author_model: 'claude-haiku-4-5', verifier_model: 'claude-sonnet-5',
          },
        };
      },
    },
  });
  await runTick(deps);
  assert.equal(chainCalls, 1, 'an amended appropriations bill deserves one fresh attempt');
});

test('runTick: an UNREADABLE overflow store is never clobbered by this tick additions', async () => {
  // Same hazard as parked.json: merge-writing onto a store we could not read would silently delete
  // every bill already suppressed, quietly re-enabling paid retries of all of them.
  const { deps, calls } = fakeDeps({
    queue: [OVERFLOW_BILL],
    texts: { ovf1: { content: 'text', content_hash: 'hash-aaa' } },
    overflowParks: null,
    deps: { runBillChainFn: async () => { throw new Error('coverage:HB 2: hit max_tokens'); } },
  });
  await runTick(deps);
  assert.equal(calls.overflowWrites.length, 0, 'never merge-write onto a store that could not be read');
  assert.ok(
    calls.logs.some((l) => /overflow/i.test(l) && /unreadable|NOT written/i.test(l)),
    `the refusal must be logged, not silent; got: ${JSON.stringify(calls.logs)}`,
  );
});

// ---------------------------------------------------------------------------
// The ledger's week scoping must work on the rows the REAL query returns (2026-11-29).
//
// summarizeWeekSpend decides a stranded row's week from `row.started_at`. The production query
// (selectRecentRunsReal) selected 'status,detail' and never fetched that column, so startedWeek was
// always null, the scoping guard never fired, and every stranded row was charged to EVERY week
// inside the 10-day lookback — precisely the behaviour commit 1dc218d (2026-11-04) was written to
// end. The fix and the query never met: the select dates to da71760, 2026-08-15, and 1dc218d did
// not touch that line.
//
// It shipped and stayed green because every other test here builds its rows by hand, with
// started_at present. A fixture that carries a column the real select omits certifies a dead branch
// forever, and no amount of re-reading the branch reveals it.
//
// Measured live before this test was written: ISO week 2026-W48 read $24.3495 of its $25.00 cap
// when real spend was $20.3495. The next tick's allowance would have been $0.65 instead of $4.00 —
// the defect never spends a dollar, it suppresses publishing on money nobody spent.
//
// So this test does not hand summarizeWeekSpend a convenient row. It PROJECTS one through the
// production column list, the way PostgREST does, and asserts the branch still works on what
// survives. Narrow that list again and this goes red.
// ---------------------------------------------------------------------------

function projectThroughSelect(row, columns) {
  const keep = new Set(columns.split(',').map((c) => c.trim()));
  return Object.fromEntries(Object.entries(row).filter(([k]) => keep.has(k)));
}

test('summarizeWeekSpend: a stranded row is not charged to a week it does not belong to, through the REAL select', () => {
  const stranded = {
    id: 'run-1',
    source: 'scheduled-summaries',
    status: 'running',
    detail: null, // openRun writes none — the week can only come from started_at
    started_at: '2026-11-11T12:00:34.432362+00:00', // ISO week 2026-W46, a real stranded row
  };
  const asTheQueryReturnsIt = projectThroughSelect(stranded, RECENT_RUNS_COLUMNS);

  const ownWeek = summarizeWeekSpend([asTheQueryReturnsIt], '2026-W46', PER_TICK_CAP_USD);
  assert.equal(ownWeek.spentUsd, PER_TICK_CAP_USD, 'its own week must still carry the conservative charge');
  assert.equal(ownWeek.crashedTicks, 1);

  const otherWeek = summarizeWeekSpend([asTheQueryReturnsIt], '2026-W48', PER_TICK_CAP_USD);
  assert.equal(
    otherWeek.spentUsd, 0,
    'a 2026-W46 crash must not burden 2026-W48 — the $4.00/week phantom charge measured live 2026-11-29',
  );
  assert.equal(otherWeek.crashedTicks, 0);
});

test('RECENT_RUNS_COLUMNS: fetches every column the week-spend summary reads', () => {
  // The general form of the defect, stated once so a future field cannot repeat it: whatever
  // summarizeWeekSpend reads off a row, the production select must fetch.
  const columns = new Set(RECENT_RUNS_COLUMNS.split(',').map((c) => c.trim()));
  for (const required of ['status', 'detail', 'started_at']) {
    assert.ok(columns.has(required), `the production select must fetch ${required}`);
  }
});

// ---------------------------------------------------------------------------
// The spend pause (2026-11-29). Lance: "let's stop spending for now".
//
// A pause is only worth anything if it is pinned in BOTH directions. The positive test alone would
// still pass if the guard were `return` with no condition - i.e. if the scheduler were broken
// rather than paused - and the negative test alone would not notice if the guard were deleted.
// Together they say: paused means no run row and no billed work, and unpaused still works, so
// flipping one line is genuinely all it takes to resume.
// ---------------------------------------------------------------------------

test('runTick: paused spends nothing, opens NO run row, and runs no child CLI', async () => {
  const { deps, calls } = fakeDeps({
    spendPaused: true,
    queue: [{ bill_id: 'p1', identifier: 'HB 9', title: 'T', bill_text_hash: 'h', text_length: 500, priority: 'other' }],
    texts: { p1: { content: 'text', content_hash: 'h' } },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'spend-paused');
  assert.equal(calls.closed.length, 0, 'a paused tick must not write a ledger row');
  assert.equal(calls.childCli.length, 0, 'a paused tick must not even run the free plan CLI');
  assert.equal(calls.records.length, 0);
});

// The pause must be VISIBLE. A tick that skips before opening a run row leaves no trace in
// ingestion_runs by design, so the log line is the only evidence it ran at all - and without it
// "paused this morning" and "the task never fired" are the same observation. That exact confusion
// cost a week in 2026-09 with the prices-unverified guard, and is why the summary scheduler's
// liveness is judged from its LOG DIRECTORY rather than its run rows.
test('runTick: a paused tick still writes its log line, so paused never looks like dead', async () => {
  const { deps, calls } = fakeDeps({ spendPaused: true });
  await runTick(deps);
  assert.equal(calls.logs.length, 1);
  assert.match(calls.logs[0], /SPEND PAUSED/);
  assert.match(calls.logs[0], /SPEND_PAUSED/, 'the line must name the switch, so whoever reads it can undo it');
});

test('runTick: unpaused still runs the billed path - resuming is one line and nothing else', async () => {
  const { deps, calls } = fakeDeps({
    spendPaused: false,
    queue: [{ bill_id: 'u1', identifier: 'HB 10', title: 'T', bill_text_hash: 'h', text_length: 500, priority: 'other' }],
    texts: { u1: { content: 'text', content_hash: 'h' } },
  });
  const report = await runTick(deps);
  assert.equal(report.outcome, 'ok');
  assert.ok(calls.closed[0].detail.spent_usd > 0, 'the unpaused path must still be able to spend');
});

// Deliberately asserts the TYPE, not the value: Lance resuming is a one-line edit and must not
// also require editing a test. What this pins is that the switch still exists and is still a
// boolean - a `SPEND_PAUSED = 'false'` string would be truthy and would pause forever while
// reading as resumed.
test('SPEND_PAUSED: the switch exists and is a boolean, whichever way it is currently set', () => {
  assert.equal(typeof SPEND_PAUSED, 'boolean');
});
