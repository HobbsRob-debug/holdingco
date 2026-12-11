import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StarlingSandboxProvider } from '../src/modules/banking/providers.ts';

const account: any = { id: 1, external_account_uid: 'acc-uid', external_category_uid: 'cat-uid' };

test('Starling sandbox provider maps balances and feed items; token stays server-side', async () => {
  freshDb();
  const calls: { url: string; auth: string }[] = [];
  const fetchFn = (async (url: string, init: any) => {
    calls.push({ url, auth: init.headers.Authorization });
    if (url.includes('/balance')) return new Response(JSON.stringify({ effectiveBalance: { currency: 'GBP', minorUnits: 1234567 } }));
    if (url.includes('/transactions-between')) return new Response(JSON.stringify({ feedItems: [
      { feedItemUid: 'f1', direction: 'IN', amount: { minorUnits: 50000 }, counterPartyName: 'E Hobbs', reference: 'HF00002 SAV', transactionTime: '2026-01-05T10:00:00Z', status: 'SETTLED' },
      { feedItemUid: 'f2', direction: 'OUT', amount: { minorUnits: 1999 }, counterPartyName: 'Netflix', reference: 'NETFLIX', transactionTime: '2026-01-06T10:00:00Z', status: 'SETTLED' },
      { feedItemUid: 'f3', direction: 'OUT', amount: { minorUnits: 5 }, counterPartyName: 'X', transactionTime: '2026-01-06T10:00:00Z', status: 'DECLINED' },
    ] }));
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const p = new StarlingSandboxProvider({ token: 'sandbox-token', base: 'https://api-sandbox.starlingbank.com', fetchFn });
  assert.equal(await p.getBalance(account), 1234567);
  const txns = await p.getTransactions(account, '2026-01-01');
  assert.deepEqual(txns.map((t) => [t.externalId, t.direction, t.amount]), [['f1', 'in', 50000], ['f2', 'out', 1999]]);
  assert.ok(calls.every((c) => c.auth === 'Bearer sandbox-token'));
  assert.ok(calls[1].url.includes('/api/v2/feed/account/acc-uid/category/cat-uid/transactions-between'));
  // Without signing keys, payments are refused rather than attempted.
  await assert.rejects(p.submitPayment(account, { idempotencyKey: 'k', amount: 100, reference: 'r', payee: { accountName: 'a', sortCode: '000000', accountNumber: '00000000' } }), /signing keys/);
  assert.throws(() => new StarlingSandboxProvider({ token: 't', base: 'https://api.starlingbank.com' }), /sandbox/);
});
