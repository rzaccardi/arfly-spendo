import { describe, expect, it } from 'vitest';
import { FintableClient } from '../../src/providers/fintable/client.js';
import { extendFintableSyncStartDate } from '../../src/domain/account-history.js';

type Call = { method: string; url: string; body: unknown };

function fakeFintable(opts: { current: string | null; floor?: string; reason?: string }) {
  const calls: Call[] = [];
  let current = opts.current;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const json = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'GET') return json(200, { data: { id: 'acc_1', name: 'Caixa', sync_start_date: current } });
    const wanted = (body as { sync_start_date: string }).sync_start_date;
    if (opts.floor && wanted < opts.floor) {
      return json(422, {
        error: {
          type: 'validation_failed',
          message: `This data provider cannot capture transaction data older than: ${opts.floor}.`,
          earliest_sync_start_date: opts.floor,
          reason: opts.reason ?? 'provider_limit',
        },
      });
    }
    current = wanted;
    return json(200, { data: { id: 'acc_1', sync_start_date: current } });
  }) as typeof fetch;
  const client = new FintableClient({ baseUrl: 'https://fintable.test/api/v2', token: 't', workspaceId: 'ws_1', fetchImpl });
  return { client, calls };
}

describe('anticipare lo storico di un conto su Fintable', () => {
  it('manda solo sync_start_date con PATCH sul conto', async () => {
    const { client, calls } = fakeFintable({ current: '2026-10-21' });
    const r = await extendFintableSyncStartDate(client, 'acc_1', '2026-01-01', { today: '2026-12-09' });
    expect(r).toMatchObject({ previous: '2026-10-21', applied: '2026-01-01', earliestAllowed: null });
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe('https://fintable.test/api/v2/accounts/acc_1?workspace_id=ws_1');
    expect(patch.body).toEqual({ sync_start_date: '2026-01-01' });
  });

  it('data oltre il limite della banca: riprova con la più vecchia concessa', async () => {
    const { client, calls } = fakeFintable({ current: '2026-10-21', floor: '2026-08-22' });
    const r = await extendFintableSyncStartDate(client, 'acc_1', '2026-01-01', { clamp: true, today: '2026-12-09' });
    expect(r).toMatchObject({ applied: '2026-08-22', earliestAllowed: '2026-08-22', reason: 'provider_limit' });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
  });

  it('senza clamp non riprova e dice la data concessa', async () => {
    const { client, calls } = fakeFintable({ current: '2026-10-21', floor: '2026-08-22', reason: 'trial_limit' });
    const r = await extendFintableSyncStartDate(client, 'acc_1', '2026-01-01', { clamp: false, today: '2026-12-09' });
    expect(r).toMatchObject({ applied: null, earliestAllowed: '2026-08-22', reason: 'trial_limit' });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('non accorcia mai lo storico', async () => {
    const { client, calls } = fakeFintable({ current: '2026-10-21' });
    await expect(extendFintableSyncStartDate(client, 'acc_1', '2026-11-01', { today: '2026-12-09' })).rejects.toThrow(/anticipare/);
    await expect(extendFintableSyncStartDate(client, 'acc_1', '2027-01-01', { today: '2026-12-09' })).rejects.toThrow(/futuro/);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('se il limite è dopo la data attuale non tocca nulla', async () => {
    const { client, calls } = fakeFintable({ current: '2026-10-21', floor: '2026-11-01' });
    const r = await extendFintableSyncStartDate(client, 'acc_1', '2026-01-01', { clamp: true, today: '2026-12-09' });
    expect(r.applied).toBeNull();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });
});
