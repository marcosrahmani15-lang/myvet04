import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequest } from '../server/core/http.ts';
import type { SmsSendRequest, SmsSendResult } from '../server/services/sms/types.ts';

interface FakeAuditRow {
  id: string;
  clinic_id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  details: {
    state: 'in_progress' | 'completed' | 'failed_after_dispatch';
    ownerToken?: string;
    acquiredAt?: string;
    completedAt?: string;
    failedAt?: string;
    expiresAt?: string;
    response?: any;
    error?: string;
    partialSummary?: any;
  };
  created_at: string;
}

class FakePostgresPoolHarness {
  rows = new Map<string, FakeAuditRow>();
  nowMs = Date.parse('2026-08-01T09:00:00.000Z');
  recordedQueries: Array<{ text: string; params: unknown[] }> = [];
  private lockQueue: Promise<void> = Promise.resolve();
  deleteRowAfterFirstConflict = false;
  private conflictHookFired = false;

  reset() {
    this.rows.clear();
    this.nowMs = Date.parse('2026-08-01T09:00:00.000Z');
    this.recordedQueries = [];
    this.lockQueue = Promise.resolve();
    this.deleteRowAfterFirstConflict = false;
    this.conflictHookFired = false;
  }

  private async withRowLock<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const prev = this.lockQueue;
    this.lockQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async execute(text: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount: number }> {
    this.recordedQueries.push({ text, params });
    const normalized = text.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('INSERT INTO audit_logs') && normalized.includes('ON CONFLICT (id) DO NOTHING')) {
      return this.withRowLock(async () => {
        // Yield once so concurrent callers genuinely overlap on the primary-key lock
        await Promise.resolve();
        const [id, clinicId, entityId, ownerToken, ttlMs] = params as [
          string,
          string,
          string,
          string,
          number,
        ];
        const existing = this.rows.get(id);
        const nowIso = new Date(this.nowMs).toISOString();
        const expiresAt = new Date(this.nowMs + Number(ttlMs)).toISOString();

        if (!existing) {
          this.rows.set(id, {
            id,
            clinic_id: clinicId,
            action: 'BULK_SMS_IDEMPOTENCY',
            entity_type: 'sms_bulk_idempotency',
            entity_id: entityId,
            details: {
              state: 'in_progress',
              ownerToken,
              acquiredAt: nowIso,
              expiresAt,
            },
            created_at: nowIso,
          });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (this.deleteRowAfterFirstConflict && !this.conflictHookFired) {
          this.conflictHookFired = true;
          this.rows.delete(id);
        }

        return { rows: [], rowCount: 0 };
      });
    }

    if (normalized.startsWith('SELECT details,') && normalized.includes('FROM audit_logs')) {
      const [clinicId, id] = params as [string, string];
      const existing = this.rows.get(id);
      if (!existing || existing.clinic_id !== clinicId || existing.action !== 'BULK_SMS_IDEMPOTENCY') {
        return { rows: [], rowCount: 0 };
      }
      const isExpired =
        existing.details.expiresAt != null && Date.parse(existing.details.expiresAt) <= this.nowMs;
      return {
        rows: [{ details: structuredClone(existing.details), is_expired: isExpired }],
        rowCount: 1,
      };
    }

    if (normalized.startsWith('UPDATE audit_logs') && normalized.includes("'completed'")) {
      const [clinicId, id, responseJson, ownerToken, ttlMs] = params as [
        string,
        string,
        string,
        string | null,
        number,
      ];
      const existing = this.rows.get(id);
      if (
        !existing ||
        existing.clinic_id !== clinicId ||
        existing.action !== 'BULK_SMS_IDEMPOTENCY' ||
        existing.details.state !== 'in_progress' ||
        (ownerToken !== null && existing.details.ownerToken !== ownerToken)
      ) {
        return { rows: [], rowCount: 0 };
      }
      existing.details = {
        state: 'completed',
        ownerToken: ownerToken ?? existing.details.ownerToken,
        completedAt: new Date(this.nowMs).toISOString(),
        expiresAt: new Date(this.nowMs + Number(ttlMs)).toISOString(),
        response: JSON.parse(responseJson),
      };
      return { rows: [{ id }], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE audit_logs') && normalized.includes("'failed_after_dispatch'")) {
      const [clinicId, id, error, ownerToken, ttlMs, partialJson] = params as [
        string,
        string,
        string,
        string | null,
        number,
        string,
      ];
      const existing = this.rows.get(id);
      if (
        !existing ||
        existing.clinic_id !== clinicId ||
        existing.action !== 'BULK_SMS_IDEMPOTENCY' ||
        existing.details.state !== 'in_progress' ||
        (ownerToken !== null && existing.details.ownerToken !== ownerToken)
      ) {
        return { rows: [], rowCount: 0 };
      }
      existing.details = {
        state: 'failed_after_dispatch',
        ownerToken: ownerToken ?? existing.details.ownerToken,
        failedAt: new Date(this.nowMs).toISOString(),
        expiresAt: new Date(this.nowMs + Number(ttlMs)).toISOString(),
        error,
        partialSummary: JSON.parse(partialJson),
      };
      return { rows: [{ id }], rowCount: 1 };
    }

    if (normalized.startsWith('DELETE FROM audit_logs')) {
      const [clinicId, id, ownerToken] = params as [string, string, string | null];
      const existing = this.rows.get(id);
      if (
        !existing ||
        existing.clinic_id !== clinicId ||
        existing.action !== 'BULK_SMS_IDEMPOTENCY' ||
        existing.details.state !== 'in_progress' ||
        (ownerToken !== null && existing.details.ownerToken !== ownerToken)
      ) {
        return { rows: [], rowCount: 0 };
      }
      this.rows.delete(id);
      return { rows: [{ id }], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE sms_reminders SET lease_expires_at = GREATEST')) {
      return { rows: [{ id: params[1] }], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE sms_reminders SET status = $3')) {
      return { rows: [{ id: params[1] }], rowCount: 1 };
    }

    throw new Error(`Unexpected mocked SQL query: ${normalized}`);
  }
}

const pgHarness = new FakePostgresPoolHarness();

vi.mock('../server/database/pool.ts', () => ({
  query: (text: string, params?: unknown[]) => pgHarness.execute(text, params),
  withTransaction: async <T>(fn: (client: { query: typeof pgHarness.execute }) => Promise<T>) =>
    fn({ query: (text: string, params?: unknown[]) => pgHarness.execute(text, params) }),
  isDatabaseConfigured: () => false,
  checkPostgresHealth: async () => ({ connected: false, configured: false }),
  getPool: () => {
    throw new Error('Live DB pool must not be used in unit tests');
  },
  closePool: async () => {},
  DatabaseUnavailableError: class DatabaseUnavailableError extends Error {
    readonly code = 'DATABASE_UNAVAILABLE';
    readonly statusCode = 503;
  },
}));

import { dispatchApiRequest } from '../server/core/router.ts';
import {
  REMINDER_LEASE_DURATION_MS,
  REMINDER_LEASE_RENEWAL_INTERVAL_MS,
  buildProviderSmsIdempotencyKey,
  processDueReminders,
} from '../server/jobs/reminderEngine.ts';
import { GenericHttpSmsAdapter } from '../server/services/sms/GenericHttpSmsAdapter.ts';
import { TestSMSProvider } from '../server/services/sms/TestSMSProvider.ts';
import { MemoryClinicStore } from '../server/store/memoryStore.ts';
import { PostgresClinicStore } from '../server/store/postgresStore.ts';

function req(
  method: string,
  path: string,
  body?: any,
  headers: Record<string, string> = {}
): HttpRequest {
  return {
    method,
    url: path,
    path,
    query: {},
    headers,
    body: body ?? {},
    ip: '127.0.0.1',
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Stage 2 Reliability Review — Lease Heartbeat, Provider Key Stability & Bulk Idempotency', () => {
  const clinicId = 'clinic-myvet-ouled-fayet';
  const originalEnv = { ...process.env };
  let store: MemoryClinicStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-01T09:00:00+01:00'));
    process.env.NODE_ENV = 'test';
    delete process.env.AUTO_DEV_LOGIN;
    delete process.env.SMS_API_URL;
    delete process.env.SMS_API_KEY;
    process.env.SESSION_SECRET = 'test-secret-key-at-least-32-chars-long';
    pgHarness.reset();
    store = new MemoryClinicStore();
    (store as any).smsReminders = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    process.env = { ...originalEnv };
  });

  function seedDueReminder(
    id: string,
    scheduledAt = '2026-08-01T08:30:00+01:00',
    overrides: Partial<{ clinic_id: string; idempotency_key: string; status: string }> = {}
  ) {
    (store as any).smsReminders.push({
      id,
      clinic_id: overrides.clinic_id ?? clinicId,
      owner_id: 'c1',
      animal_id: 'nina',
      vaccination_id: 'vac-1',
      reminder_type: 'VACCINATION_1D',
      scheduled_at: scheduledAt,
      status: overrides.status ?? 'Scheduled',
      idempotency_key: overrides.idempotency_key ?? `idem-${id}`,
      attempts: 0,
      is_simulated: true,
    });
  }

  describe('Scenario 1: Five-minute lease expiry & full bulk batch heartbeat coverage', () => {
    it('prevents cron from reclaiming an active manual dispatch that takes longer than 5 minutes via lease renewal heartbeat', async () => {
      seedDueReminder('rem-slow-manual');
      const expectedProviderKey = buildProviderSmsIdempotencyKey({
        clinic_id: clinicId,
        id: 'rem-slow-manual',
        idempotency_key: 'idem-rem-slow-manual',
      });
      const providerStarted = createDeferred<SmsSendRequest>();
      const providerFinish = createDeferred<SmsSendResult>();
      let providerCalls = 0;

      vi.spyOn(TestSMSProvider.prototype, 'sendSms').mockImplementation(async (sendReq) => {
        providerCalls += 1;
        providerStarted.resolve(sendReq);
        return providerFinish.promise;
      });
      const renewSpy = vi.spyOn(store, 'renewReminderLease');

      const manualPromise = dispatchApiRequest(req('POST', '/api/sms/send-now/rem-slow-manual'), store);
      const capturedReq = await providerStarted.promise;

      expect(capturedReq.idempotencyKey).toBe(expectedProviderKey);
      const initialRow = (store as any).smsReminders.find((r: any) => r.id === 'rem-slow-manual');
      expect(initialRow.status).toBe('Processing');
      expect(Date.parse(initialRow.lease_expires_at)).toBe(Date.parse('2026-08-01T09:05:00+01:00'));

      // Advance past the original 5-minute lease (5m30s); 2 heartbeats (2m, 4m) must have renewed the lease
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
      expect(renewSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(Date.parse(initialRow.lease_expires_at)).toBeGreaterThan(Date.now());

      const cronAt5m30 = await processDueReminders(store, { clinicId, now: new Date() });
      expect(cronAt5m30.claimed).toBe(0);
      expect(cronAt5m30.sent).toBe(0);
      expect(providerCalls).toBe(1);

      // Advance further to 6m30s (3rd heartbeat at 6m); cron still cannot reclaim
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renewSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

      const cronAt6m30 = await processDueReminders(store, { clinicId, now: new Date() });
      expect(cronAt6m30.claimed).toBe(0);
      expect(cronAt6m30.sent).toBe(0);
      expect(providerCalls).toBe(1);

      // Provider finally responds after 6m45s
      await vi.advanceTimersByTimeAsync(15_000);
      providerFinish.resolve({
        success: true,
        isSimulated: true,
        providerName: 'TestSMSProvider (Mode Simulation)',
        providerMessageId: 'SIM-SLOW-001',
        status: 'Sent',
        rawResponse: { simulated: true, delayedMs: 405_000 },
      });

      const manualRes = await manualPromise;
      expect(manualRes.status).toBe(200);
      expect(manualRes.body.success).toBe(true);
      expect(manualRes.body.status).toBe('Sent');
      expect(providerCalls).toBe(1);

      const logs = (await store.listSmsLogs(clinicId)).filter((l) => l.reminder_id === 'rem-slow-manual');
      expect(logs).toHaveLength(1);
      expect(logs[0].provider_message_id).toBe('SIM-SLOW-001');

      expect(initialRow.status).toBe('Sent');
      expect(initialRow.locked_at).toBeNull();
      expect(initialRow.lease_expires_at).toBeNull();
      expect(initialRow.worker_id).toBeNull();

      // Confirm heartbeat timer was stopped in finally (no extra renewals after completion)
      const renewalsAfterFinish = renewSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(REMINDER_LEASE_RENEWAL_INTERVAL_MS * 3);
      expect(renewSpy.mock.calls.length).toBe(renewalsAfterFinish);
    });

    it('renews leases for ALL queued reminders (r2, r3, r4) in send-bulk while r1 hangs >6 minutes, blocking cron from reclaiming any of them', async () => {
      const ids = ['rem-bulk-q1', 'rem-bulk-q2', 'rem-bulk-q3', 'rem-bulk-q4'];
      for (const id of ids) seedDueReminder(id);

      const firstStarted = createDeferred<void>();
      const firstFinish = createDeferred<SmsSendResult>();
      const sentIds: string[] = [];

      vi.spyOn(TestSMSProvider.prototype, 'sendSms').mockImplementation(async (sendReq) => {
        const remId = sendReq.metadata?.reminderId || '';
        sentIds.push(remId);
        if (remId === 'rem-bulk-q1') {
          firstStarted.resolve();
          return firstFinish.promise;
        }
        return {
          success: true,
          isSimulated: true,
          providerName: 'TestSMSProvider (Mode Simulation)',
          providerMessageId: `SIM-${remId}`,
          status: 'Sent',
          rawResponse: { simulated: true },
        };
      });

      const bulkPromise = dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', { reminderIds: ids }),
        store
      );
      await firstStarted.promise;

      const initialExpiryMs = Date.parse('2026-08-01T09:05:00+01:00');
      for (const id of ids) {
        const row = (store as any).smsReminders.find((r: any) => r.id === id);
        expect(row.status).toBe('Processing');
        expect(Date.parse(row.lease_expires_at)).toBe(initialExpiryMs);
      }

      // Advance to 5m30s (past original 5m lease): ALL 4 reminders must have fresh leases > now
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
      for (const id of ids) {
        const row = (store as any).smsReminders.find((r: any) => r.id === id);
        expect(row.status).toBe('Processing');
        expect(Date.parse(row.lease_expires_at)).toBeGreaterThan(Date.now());
      }

      const cronAt5m30 = await processDueReminders(store, { clinicId, now: new Date() });
      expect(cronAt5m30.claimed).toBe(0);
      expect(cronAt5m30.sent).toBe(0);
      expect(sentIds).toEqual(['rem-bulk-q1']);

      // Advance to 6m30s: cron STILL cannot claim any queued reminder
      await vi.advanceTimersByTimeAsync(60_000);
      for (const id of ids) {
        const row = (store as any).smsReminders.find((r: any) => r.id === id);
        expect(Date.parse(row.lease_expires_at)).toBeGreaterThan(Date.now());
      }

      const cronAt6m30 = await processDueReminders(store, { clinicId, now: new Date() });
      expect(cronAt6m30.claimed).toBe(0);
      expect(cronAt6m30.sent).toBe(0);

      // Finish r1 -> remaining queued items r2, r3, r4 dispatch sequentially exactly once each
      firstFinish.resolve({
        success: true,
        isSimulated: true,
        providerName: 'TestSMSProvider (Mode Simulation)',
        providerMessageId: 'SIM-rem-bulk-q1',
        status: 'Sent',
        rawResponse: { simulated: true },
      });

      const bulkRes = await bulkPromise;
      expect(bulkRes.status).toBe(200);
      expect(bulkRes.body.sent).toBe(4);
      expect(bulkRes.body.skipped).toBe(0);
      expect(sentIds).toEqual(ids);

      for (const id of ids) {
        const row = (store as any).smsReminders.find((r: any) => r.id === id);
        expect(row.status).toBe('Sent');
        expect(row.lease_expires_at).toBeNull();
        expect(row.worker_id).toBeNull();
      }
    });

    it('isolates a transient renewReminderLease error on one queued reminder so later queued reminders still renew on the same tick', async () => {
      const ids = ['rem-iso-1', 'rem-iso-2', 'rem-iso-3'];
      for (const id of ids) seedDueReminder(id);

      const firstStarted = createDeferred<void>();
      const firstFinish = createDeferred<SmsSendResult>();
      vi.spyOn(TestSMSProvider.prototype, 'sendSms').mockImplementation(async (sendReq) => {
        if (sendReq.metadata?.reminderId === 'rem-iso-1') {
          firstStarted.resolve();
          return firstFinish.promise;
        }
        return {
          success: true,
          isSimulated: true,
          providerName: 'TestSMSProvider (Mode Simulation)',
          providerMessageId: `SIM-${sendReq.metadata?.reminderId}`,
          status: 'Sent',
          rawResponse: { simulated: true },
        };
      });

      const originalRenew = store.renewReminderLease.bind(store);
      let failedOnce = false;
      vi.spyOn(store, 'renewReminderLease').mockImplementation(async (cId, id, wId, now, dur) => {
        if (id === 'rem-iso-2' && !failedOnce) {
          failedOnce = true;
          throw new Error('transient single-row timeout');
        }
        return originalRenew(cId, id, wId, now, dur);
      });

      const bulkPromise = dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', { reminderIds: ids }),
        store
      );
      await firstStarted.promise;

      // After first heartbeat tick at 2m, rem-iso-2 threw once, yet rem-iso-3 MUST already be extended to 09:07
      await vi.advanceTimersByTimeAsync(REMINDER_LEASE_RENEWAL_INTERVAL_MS);
      expect(failedOnce).toBe(true);
      const r3AfterFirstTick = (store as any).smsReminders.find((r: any) => r.id === 'rem-iso-3');
      expect(Date.parse(r3AfterFirstTick.lease_expires_at)).toBe(Date.parse('2026-08-01T09:07:00+01:00'));

      // Next heartbeat at 4m recovers rem-iso-2 too, so cron at 5m30s claims 0
      await vi.advanceTimersByTimeAsync(3 * 60_000 + 30_000);
      const cronRes = await processDueReminders(store, { clinicId, now: new Date() });
      expect(cronRes.claimed).toBe(0);

      firstFinish.resolve({
        success: true,
        isSimulated: true,
        providerName: 'TestSMSProvider (Mode Simulation)',
        providerMessageId: 'SIM-rem-iso-1',
        status: 'Sent',
        rawResponse: { simulated: true },
      });
      const res = await bulkPromise;
      expect(res.status).toBe(200);
      expect(res.body.sent).toBe(3);
    });

    it('still allows cron recovery when a worker genuinely crashes without heartbeats, and fences stale worker writes', async () => {
      seedDueReminder('rem-crashed-worker');

      const claimedByA = await store.claimReminderById(
        clinicId,
        'rem-crashed-worker',
        'manual-worker-A',
        ['Scheduled'],
        new Date()
      );
      expect(claimedByA?.worker_id).toBe('manual-worker-A');

      await vi.advanceTimersByTimeAsync(REMINDER_LEASE_DURATION_MS + 1_000);

      const cronRecovery = await processDueReminders(store, { clinicId, now: new Date() });
      expect(cronRecovery.claimed).toBe(1);
      expect(cronRecovery.sent).toBe(1);

      expect(await store.renewReminderLease(clinicId, 'rem-crashed-worker', 'manual-worker-A')).toBe(false);
      expect(
        await store.updateReminderDispatchState(clinicId, 'rem-crashed-worker', {
          status: 'Failed',
          expectedWorkerId: 'manual-worker-A',
          lastError: 'stale timeout',
        })
      ).toBe(false);

      const finalRow = await store.getSmsReminderById(clinicId, 'rem-crashed-worker');
      expect(finalRow?.status).toBe('Sent');
    });

    it('persists reminder Sent state before sms_logs so a logging failure cannot flip an accepted SMS to Failed', async () => {
      seedDueReminder('rem-log-fail');
      vi.spyOn(store, 'createSmsLog').mockRejectedValueOnce(new Error('disk full on sms_logs'));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const res = await dispatchApiRequest(req('POST', '/api/sms/send-now/rem-log-fail'), store);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.status).toBe('Sent');
      expect(warnSpy).toHaveBeenCalled();

      const rem = await store.getSmsReminderById(clinicId, 'rem-log-fail');
      expect(rem?.status).toBe('Sent');
      expect(rem?.worker_id).toBeNull();
      expect(rem?.lease_expires_at).toBeNull();

      expect((await dispatchApiRequest(req('POST', '/api/sms/send-now/rem-log-fail'), store)).status).toBe(
        409
      );
      expect(
        (await processDueReminders(store, { clinicId, now: new Date(Date.now() + 10 * 60_000) })).claimed
      ).toBe(0);
    });
  });

  describe('Scenario 2 (Edge Case 2): Provider-side Idempotency-Key stability & global uniqueness', () => {
    it('generates stable, ASCII-safe, <=64-char keys that remain identical across retries, send-now, send-bulk, and cron', async () => {
      seedDueReminder('rem-stable-1', '2026-08-01T08:30:00+01:00', {
        idempotency_key: 'vac-42-1d-2026-08-02',
      });

      const observedKeys: string[] = [];
      let attempt = 0;
      vi.spyOn(TestSMSProvider.prototype, 'sendSms').mockImplementation(async (sendReq) => {
        attempt += 1;
        observedKeys.push(sendReq.idempotencyKey || '');
        if (attempt < 4) {
          return {
            success: false,
            isSimulated: true,
            providerName: 'TestSMSProvider (Mode Simulation)',
            providerMessageId: null,
            status: 'Failed',
            failureType: 'RETRYABLE_TEMPORARY',
            errorMessage: 'simulated temporary outage',
            rawResponse: { attempt },
          };
        }
        return {
          success: true,
          isSimulated: true,
          providerName: 'TestSMSProvider (Mode Simulation)',
          providerMessageId: 'SIM-STABLE-OK',
          status: 'Sent',
          rawResponse: { attempt },
        };
      });

      // Attempt 1: manual send-now
      const r1 = await dispatchApiRequest(req('POST', '/api/sms/send-now/rem-stable-1'), store);
      expect(r1.status).toBe(200);
      expect(r1.body.status).toBe('Failed');

      // Explicit retry -> Attempt 2: send-bulk with bulk key A
      expect((await dispatchApiRequest(req('POST', '/api/sms/retry/rem-stable-1'), store)).status).toBe(200);
      const r2 = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-stable-1'],
          idempotencyKey: 'bulk-http-key-alpha',
        }),
        store
      );
      expect(r2.status).toBe(200);
      expect(r2.body.failed).toBe(1);

      // Explicit retry -> Attempt 3: send-bulk with DIFFERENT bulk key B
      expect((await dispatchApiRequest(req('POST', '/api/sms/retry/rem-stable-1'), store)).status).toBe(200);
      const r3 = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-stable-1'],
          idempotencyKey: 'bulk-http-key-beta',
        }),
        store
      );
      expect(r3.status).toBe(200);
      expect(r3.body.failed).toBe(1);

      // Explicit retry -> Attempt 4: cron worker
      expect((await dispatchApiRequest(req('POST', '/api/sms/retry/rem-stable-1'), store)).status).toBe(200);
      const r4 = await processDueReminders(store, { clinicId, now: new Date() });
      expect(r4.sent).toBe(1);

      expect(observedKeys).toHaveLength(4);
      expect(new Set(observedKeys).size).toBe(1);
      expect(observedKeys[0]).toMatch(/^mvrem_[0-9a-f]{48}$/);
      expect(observedKeys[0].length).toBe(54);
    });

    it('produces distinct provider keys for different reminders in the same clinic AND identical reminder keys across different clinics', () => {
      const clinicARem1 = buildProviderSmsIdempotencyKey({
        clinic_id: 'clinic-alpha',
        id: 'rem-1',
        idempotency_key: 'vac-vac-1-3d',
      });
      const clinicARem2 = buildProviderSmsIdempotencyKey({
        clinic_id: 'clinic-alpha',
        id: 'rem-2',
        idempotency_key: 'vac-vac-1-1d',
      });
      const clinicBRemSameIdem = buildProviderSmsIdempotencyKey({
        clinic_id: 'clinic-beta',
        id: 'rem-1',
        idempotency_key: 'vac-vac-1-3d',
      });
      const clinicARem1SameAgain = buildProviderSmsIdempotencyKey({
        clinic_id: 'clinic-alpha',
        id: 'rem-1',
        idempotency_key: 'vac-vac-1-3d',
      });

      expect(clinicARem1).toBe(clinicARem1SameAgain);
      expect(clinicARem1).not.toBe(clinicARem2);
      expect(clinicARem1).not.toBe(clinicBRemSameIdem);
      expect(clinicARem2).not.toBe(clinicBRemSameIdem);
    });

    it('forwards the exact deterministic Idempotency-Key header in GenericHttpSmsAdapter (mocked fetch, no real SMS)', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ messageId: 'GW-IDEM-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const providerKey = buildProviderSmsIdempotencyKey({
        clinic_id: clinicId,
        id: 'rem-http-1',
        idempotency_key: 'vac-1-1d-2026-08-15',
      });
      const adapter = new GenericHttpSmsAdapter({
        apiUrl: 'https://sms-gateway.example.invalid/send',
        apiKey: 'dummy-test-token',
        senderId: 'MyVet',
      });

      const res = await adapter.sendSms({
        toE164: '+213555112233',
        senderId: 'MyVet',
        message: 'Test message',
        recipientName: 'Fatima',
        category: 'VACCINATION_1D',
        idempotencyKey: providerKey,
      });

      expect(res.success).toBe(true);
      expect(res.status).toBe('Accepted');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0];
      expect((init?.headers as Record<string, string>)['Idempotency-Key']).toBe(providerKey);
      expect(JSON.parse(String(init?.body)).idempotencyKey).toBe(providerKey);
    });
  });

  describe('Scenario 3: Bulk idempotency failure windows & post-24h expiration retention', () => {
    it('does NOT release the key on post-dispatch completeBulkIdempotency failure, AND keeps blocking even after >24 hours', async () => {
      seedDueReminder('rem-idem-1', '2026-08-10T08:00:00+01:00');
      const sendSpy = vi.spyOn(TestSMSProvider.prototype, 'sendSms');
      vi.spyOn(console, 'error').mockImplementation(() => {});

      vi.spyOn(store, 'completeBulkIdempotency').mockRejectedValueOnce(
        new Error('simulated DB failure persisting bulk response')
      );

      const first = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-10',
          idempotencyKey: 'bulk-post-accept-fail',
        }),
        store
      );
      expect(first.status).toBe(500);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Brand-new reminder scheduled on the same date before retry
      seedDueReminder('rem-idem-new', '2026-08-10T09:00:00+01:00');

      const retryBefore24h = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-10',
          idempotencyKey: 'bulk-post-accept-fail',
        }),
        store
      );
      expect(retryBefore24h.status).toBe(409);
      expect(retryBefore24h.body.details?.state).toBe('failed_after_dispatch');
      expect(retryBefore24h.body.details?.partialSummary?.sent).toBe(1);
      expect(retryBefore24h.body.details?.partialSummary?.attemptedReminderIds).toEqual(['rem-idem-1']);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Advance 25 hours past TTL -> STILL blocked (never silently re-acquired!)
      await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);

      const retryAfter24h = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-10',
          idempotencyKey: 'bulk-post-accept-fail',
        }),
        store
      );
      expect(retryAfter24h.status).toBe(409);
      expect(retryAfter24h.body.details?.state).toBe('failed_after_dispatch');
      expect(retryAfter24h.body.details?.retentionExpired).toBe(true);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Newly scheduled reminder was NEVER dispatched under the failed key
      expect((await store.getSmsReminderById(clinicId, 'rem-idem-new'))?.status).toBe('Scheduled');
    });

    it('replays a completed bulk key within 24h, then returns 409 expired after 24h without dispatching newly scheduled reminders', async () => {
      seedDueReminder('rem-comp-1', '2026-08-14T08:00:00+01:00');
      const sendSpy = vi.spyOn(TestSMSProvider.prototype, 'sendSms');

      const first = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-14',
          idempotencyKey: 'bulk-completed-24h',
        }),
        store
      );
      expect(first.status).toBe(200);
      expect(first.body.sent).toBe(1);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Add a newly scheduled reminder for the same date
      seedDueReminder('rem-comp-2', '2026-08-14T10:00:00+01:00');

      // Within 24h (at +23h): replays original cached response (200 deduplicated)
      await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
      const replay = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-14',
          idempotencyKey: 'bulk-completed-24h',
        }),
        store
      );
      expect(replay.status).toBe(200);
      expect(replay.body.deduplicated).toBe(true);
      expect(replay.body.sent).toBe(1);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Past 24h (at +25h): returns explicit 409 expired and MUST NOT dispatch rem-comp-2
      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
      const after24h = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-14',
          idempotencyKey: 'bulk-completed-24h',
        }),
        store
      );
      expect(after24h.status).toBe(409);
      expect(after24h.body.details?.state).toBe('expired');
      expect(after24h.body.details?.previousState).toBe('completed');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect((await store.getSmsReminderById(clinicId, 'rem-comp-2'))?.status).toBe('Scheduled');

      // Using a brand-new idempotency key explicitly sends only the remaining unsent reminder
      const freshKeyRes = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          date: '2026-08-14',
          idempotencyKey: 'bulk-completed-24h-followup',
        }),
        store
      );
      expect(freshKeyRes.status).toBe(200);
      expect(freshKeyRes.body.sent).toBe(1);
      expect(freshKeyRes.body.results.map((r: any) => r.reminderId)).toEqual(['rem-comp-2']);
      expect(sendSpy).toHaveBeenCalledTimes(2);
    });

    it('fails closed when both completeBulkIdempotency and markBulkIdempotencyFailed fail, including after >24h', async () => {
      seedDueReminder('rem-idem-double-fail', '2026-08-11T08:00:00+01:00');
      const sendSpy = vi.spyOn(TestSMSProvider.prototype, 'sendSms');
      vi.spyOn(console, 'error').mockImplementation(() => {});

      vi.spyOn(store, 'completeBulkIdempotency').mockRejectedValueOnce(new Error('db outage 1'));
      vi.spyOn(store, 'markBulkIdempotencyFailed').mockRejectedValueOnce(new Error('db outage 2'));

      const first = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-double-fail'],
          idempotencyKey: 'bulk-double-fail',
        }),
        store
      );
      expect(first.status).toBe(500);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      const retryBefore24h = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-double-fail'],
          idempotencyKey: 'bulk-double-fail',
        }),
        store
      );
      expect(retryBefore24h.status).toBe(409);
      expect(retryBefore24h.body.details?.state).toBe('in_progress');

      // Even after 25 hours, orphaned in_progress lock MUST NOT silently re-acquire
      await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);
      const retryAfter24h = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-double-fail'],
          idempotencyKey: 'bulk-double-fail',
        }),
        store
      );
      expect(retryAfter24h.status).toBe(409);
      expect(retryAfter24h.body.details?.state).toBe('expired');
      expect(retryAfter24h.body.details?.previousState).toBe('in_progress');
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it('replays 200 deduplicated response if writeAuditLog fails after completeBulkIdempotency already persisted', async () => {
      seedDueReminder('rem-idem-audit-fail', '2026-08-12T08:00:00+01:00');
      const sendSpy = vi.spyOn(TestSMSProvider.prototype, 'sendSms');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(store, 'writeAuditLog').mockRejectedValueOnce(new Error('audit log timeout'));

      const first = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-audit-fail'],
          idempotencyKey: 'bulk-audit-fail',
        }),
        store
      );
      expect(first.status).toBe(500);
      expect(sendSpy).toHaveBeenCalledTimes(1);

      const replay = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-audit-fail'],
          idempotencyKey: 'bulk-audit-fail',
        }),
        store
      );
      expect(replay.status).toBe(200);
      expect(replay.body.deduplicated).toBe(true);
      expect(replay.body.sent).toBe(1);
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves safe immediate retry when failure occurs BEFORE dispatch begins', async () => {
      seedDueReminder('rem-idem-prefail', '2026-08-13T08:00:00+01:00');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(store, 'listSmsReminders').mockRejectedValueOnce(new Error('transient read error'));

      const first = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-prefail'],
          idempotencyKey: 'bulk-pre-dispatch-fail',
        }),
        store
      );
      expect(first.status).toBe(500);

      const retry = await dispatchApiRequest(
        req('POST', '/api/sms/send-bulk', {
          reminderIds: ['rem-idem-prefail'],
          idempotencyKey: 'bulk-pre-dispatch-fail',
        }),
        store
      );
      expect(retry.status).toBe(200);
      expect(retry.body.sent).toBe(1);
      expect(retry.body.deduplicated).toBe(false);
    });

    it('PostgresClinicStore: enforces ON CONFLICT DO NOTHING, ownerToken fencing, post-24h non-reacquisition for all dispatched/orphaned states, and pre-dispatch retry (no live DB)', async () => {
      const pgStore = new PostgresClinicStore();
      const ttlMs = 24 * 60 * 60 * 1000;

      // 1) Two concurrent acquireBulkIdempotency calls for the same key
      const [a1, a2] = await Promise.all([
        pgStore.acquireBulkIdempotency(clinicId, 'pg-concurrent-key', ttlMs),
        pgStore.acquireBulkIdempotency(clinicId, 'pg-concurrent-key', ttlMs),
      ]);
      expect([a1.status, a2.status].sort()).toEqual(['acquired', 'in_progress']);

      const winner = a1.status === 'acquired' ? a1 : a2;
      if (winner.status !== 'acquired') throw new Error('expected winner');
      expect(winner.ownerToken).toMatch(/^idem-/);

      // Verify atomic INSERT ... ON CONFLICT (id) DO NOTHING with PostgreSQL NOW() (no DELETE-on-expiry)
      const insertSql = pgHarness.recordedQueries.find((q) =>
        q.text.includes('ON CONFLICT (id) DO NOTHING')
      );
      expect(insertSql).toBeTruthy();
      expect(insertSql?.text).toContain("INTERVAL '1 millisecond'");
      expect(insertSql?.text).toContain('NOW()');
      expect(pgHarness.recordedQueries.some((q) => q.text.trim().startsWith('DELETE FROM audit_logs'))).toBe(
        false
      );

      // 2) Wrong ownerToken CANNOT release, fail, or complete the active lock
      expect(await pgStore.releaseBulkIdempotency(clinicId, 'pg-concurrent-key', 'idem-wrong')).toBe(false);
      expect(
        await pgStore.markBulkIdempotencyFailed(
          clinicId,
          'pg-concurrent-key',
          { error: 'forged' },
          ttlMs,
          'idem-wrong'
        )
      ).toBe(false);
      expect(
        await pgStore.completeBulkIdempotency(
          clinicId,
          'pg-concurrent-key',
          { sent: 99 },
          ttlMs,
          'idem-wrong'
        )
      ).toBe(false);

      // 3) Advance DB clock past 24h on an orphaned in_progress key -> returns expired (NOT acquired)
      pgHarness.nowMs += ttlMs + 60_000;
      const expiredInProgress = await pgStore.acquireBulkIdempotency(
        clinicId,
        'pg-concurrent-key',
        ttlMs
      );
      expect(expiredInProgress.status).toBe('expired');
      if (expiredInProgress.status === 'expired') {
        expect(expiredInProgress.previousState).toBe('in_progress');
      }

      // 4) Completed key: replays before 24h, returns expired after 24h (never re-acquired)
      const compAcq = await pgStore.acquireBulkIdempotency(clinicId, 'pg-completed-key', ttlMs);
      if (compAcq.status !== 'acquired') throw new Error('expected acquired');
      expect(
        await pgStore.completeBulkIdempotency(
          clinicId,
          'pg-completed-key',
          { sent: 2 },
          ttlMs,
          compAcq.ownerToken
        )
      ).toBe(true);
      expect(await pgStore.acquireBulkIdempotency(clinicId, 'pg-completed-key', ttlMs)).toEqual({
        status: 'replay',
        response: { sent: 2 },
      });

      pgHarness.nowMs += ttlMs + 60_000;
      const expiredCompleted = await pgStore.acquireBulkIdempotency(clinicId, 'pg-completed-key', ttlMs);
      expect(expiredCompleted.status).toBe('expired');
      if (expiredCompleted.status === 'expired') {
        expect(expiredCompleted.previousState).toBe('completed');
      }

      // 5) failed_after_dispatch key stays failed_after_dispatch before AND after 24h
      const failAcq = await pgStore.acquireBulkIdempotency(clinicId, 'pg-failed-key', ttlMs);
      if (failAcq.status !== 'acquired') throw new Error('expected acquired');
      expect(
        await pgStore.markBulkIdempotencyFailed(
          clinicId,
          'pg-failed-key',
          { error: 'post-dispatch crash', partialSummary: { sent: 1 } },
          ttlMs,
          failAcq.ownerToken
        )
      ).toBe(true);

      expect(await pgStore.acquireBulkIdempotency(clinicId, 'pg-failed-key', ttlMs)).toEqual({
        status: 'failed_after_dispatch',
        error: 'post-dispatch crash',
        partialSummary: { sent: 1 },
      });

      pgHarness.nowMs += ttlMs + 60_000;
      expect(await pgStore.acquireBulkIdempotency(clinicId, 'pg-failed-key', ttlMs)).toEqual({
        status: 'failed_after_dispatch',
        error: 'post-dispatch crash',
        partialSummary: { sent: 1 },
        retentionExpired: true,
      });

      // 6) Bounded retry recovers cleanly when a pre-dispatch release deletes a row between INSERT and SELECT
      const seeded = await pgStore.acquireBulkIdempotency(clinicId, 'pg-race-delete', ttlMs);
      expect(seeded.status).toBe('acquired');
      pgHarness.deleteRowAfterFirstConflict = true;
      const recovered = await pgStore.acquireBulkIdempotency(clinicId, 'pg-race-delete', ttlMs);
      expect(recovered.status).toBe('acquired');

      // 7) Verify SQL fencing for renewReminderLease and updateReminderDispatchState
      expect(
        await pgStore.renewReminderLease(
          clinicId,
          'rem-1',
          'manual-w1',
          new Date('2026-08-01T09:02:00.000Z'),
          REMINDER_LEASE_DURATION_MS
        )
      ).toBe(true);
      const renewQuery = pgHarness.recordedQueries.at(-1);
      expect(renewQuery?.text).toContain('GREATEST(COALESCE(lease_expires_at');
      expect(renewQuery?.text).toContain("status = 'Processing'");
      expect(renewQuery?.text).toContain('worker_id = $3');

      expect(
        await pgStore.updateReminderDispatchState(clinicId, 'rem-1', {
          status: 'Sent',
          expectedWorkerId: 'manual-w1',
        })
      ).toBe(true);
      const updateQuery = pgHarness.recordedQueries.at(-1);
      expect(updateQuery?.text).toContain('$17::text IS NULL OR worker_id = $17::text');
      expect(updateQuery?.params[16]).toBe('manual-w1');
    });
  });
});
