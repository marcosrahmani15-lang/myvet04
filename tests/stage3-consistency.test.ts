import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequest } from '../server/core/http.ts';

// ---------------------------------------------------------------------------
// Mocked PostgreSQL pool harness (used strictly for mocked unit parity tests;
// NOT a live PostgreSQL integration test).
// ---------------------------------------------------------------------------
type RecordedSql = { text: string; params: unknown[]; clinicId?: string };

class MockPgDriver {
  queries: RecordedSql[] = [];
  txCount = 0;
  handler: ((text: string, params: unknown[]) => { rows: any[]; rowCount: number }) | null = null;

  reset() {
    this.queries = [];
    this.txCount = 0;
    this.handler = null;
  }

  async run(text: string, params: unknown[] = [], clinicId?: string) {
    this.queries.push({ text: text.replace(/\s+/g, ' ').trim(), params, clinicId });
    if (this.handler) {
      return this.handler(text.replace(/\s+/g, ' ').trim(), params);
    }
    return { rows: [], rowCount: 0 };
  }
}

const mockPg = vi.hoisted(() => ({
  instance: null as MockPgDriver | null,
}));

vi.mock('../server/database/pool.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/database/pool.ts')>();
  return {
    ...actual,
    query: async (text: string, params: unknown[] = [], clinicId?: string) => {
      if (!mockPg.instance) throw new Error('MockPgDriver not initialized');
      return mockPg.instance.run(text, params, clinicId);
    },
    withTransaction: async <T>(
      fn: (client: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }> }) => Promise<T>,
      clinicId?: string
    ): Promise<T> => {
      if (!mockPg.instance) throw new Error('MockPgDriver not initialized');
      mockPg.instance.txCount += 1;
      const client = {
        query: async (text: string, params: unknown[] = []) => mockPg.instance!.run(text, params, clinicId),
      };
      return fn(client);
    },
  };
});

import { dispatchApiRequest } from '../server/core/router.ts';
import { dispatchSingleReminder, processDueReminders } from '../server/jobs/reminderEngine.ts';
import { TestSMSProvider } from '../server/services/sms/TestSMSProvider.ts';
import { MemoryClinicStore } from '../server/store/memoryStore.ts';
import { PostgresClinicStore } from '../server/store/postgresStore.ts';
import { computeMigrationBatchHash } from '../server/store/migrationHelper.ts';
import {
  normalizeAlgerianPhone,
  validateAlgerianContactPhone,
  validateAlgerianSmsPhone,
} from '../shared/utils/phone.ts';
import { DEFAULT_SMS_TEMPLATES, renderReminderMessage } from '../shared/utils/smsTemplate.ts';

const CLINIC_A = 'clinic-myvet-ouled-fayet';
const CLINIC_B = 'clinic-second-oran';

function seedSecondClinic(store: MemoryClinicStore) {
  const s = store as any;
  s.clinics.push({
    id: CLINIC_B,
    name: 'Clinique Oran Vet',
    slug: 'oran-vet',
    slogan: 'Soins vétérinaires Oran',
    address: 'Oran Centre',
    phone: '0550 00 11 22',
    email: 'contact@oran-vet.dz',
    timezone: 'Africa/Algiers',
    currency: 'DZD',
  });
  s.users.push({
    id: 'user-oran-admin',
    email: 'admin@oran-vet.dz',
    username: 'oran.admin',
    fullName: 'Dr. Oran',
    avatarInitials: 'DO',
    passwordHash: s.users[0].passwordHash,
    isActive: true,
  });
  s.memberships.push({
    userId: 'user-oran-admin',
    clinicId: CLINIC_B,
    clinicName: 'Clinique Oran Vet',
    clinicSlug: 'oran-vet',
    role: 'clinic_admin',
    title: 'Directeur',
    isDefault: true,
  });
}

async function loginCookie(store: MemoryClinicStore, identifier = 'dr.vet@myvet.dz', password = 'MyVet2026!'): Promise<string> {
  const res = await dispatchApiRequest(
    {
      method: 'POST',
      url: '/api/auth/login',
      path: '/api/auth/login',
      query: {},
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      body: { identifier, password },
      ip: '127.0.0.1',
    },
    store
  );
  expect(res.status).toBe(200);
  if (!res.cookies || res.cookies.length === 0) return '';
  return res.cookies.map((c) => c.split(';')[0]).join('; ');
}

function makeReq(method: string, url: string, cookie: string, body?: any): HttpRequest {
  const parsed = new URL(url, 'http://localhost:3000');
  const query: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    query[key] = value;
  });
  return {
    method,
    url,
    path: parsed.pathname,
    query,
    headers: {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      cookie,
    },
    body: body ?? {},
    ip: '127.0.0.1',
  };
}

describe('Stage 3 — Data Consistency, Integration & PostgreSQL Compatibility (MemoryClinicStore)', () => {
  let store: MemoryClinicStore;
  let cookieA: string;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-secret-key-at-least-32-chars-long';
    delete process.env.DATABASE_URL;
    delete process.env.AUTO_DEV_LOGIN;
    delete process.env.REQUIRE_LOGIN;
    delete process.env.VERCEL_ENV;
    store = new MemoryClinicStore();
    mockPg.instance = new MockPgDriver();
    cookieA = await loginCookie(store);
  });

  // Scenario 1: Owner and multiple animals + live update reflection + transfer
  it('1. supports multiple animals per owner, reflects owner updates live across modules, preserves invoice snapshots, and syncs ownership transfers', async () => {
    const ownerRes = await dispatchApiRequest(
      makeReq('POST', '/api/owners', cookieA, {
        name: 'Amine Khelifi',
        phone: '0551 11 22 33',
        preferredLanguage: 'fr',
        smsConsent: true,
      }),
      store
    );
    expect(ownerRes.status).toBe(201);
    const ownerId = ownerRes.body.id;

    const pet1 = await dispatchApiRequest(
      makeReq('POST', '/api/animals', cookieA, {
        name: 'Loulou',
        species: 'Chat',
        ownerId,
        vaccineName: 'Typhus',
        vaccinationDate: '2026-10-15',
      }),
      store
    );
    const pet2 = await dispatchApiRequest(
      makeReq('POST', '/api/animals', cookieA, {
        name: 'Simba',
        species: 'Chien',
        ownerId,
      }),
      store
    );
    expect(pet1.status).toBe(201);
    expect(pet2.status).toBe(201);

    const aptRes = await dispatchApiRequest(
      makeReq('POST', '/api/appointments', cookieA, {
        patientId: pet1.body.id,
        date: '2026-10-12',
        startTime: '10:00',
        endTime: '10:30',
        type: 'Consultation',
        reason: 'Contrôle annuel',
        veterinarian: 'Dr. Martin',
      }),
      store
    );
    expect(aptRes.status).toBe(201);

    const hospRes = await dispatchApiRequest(
      makeReq('POST', '/api/hospitalizations', cookieA, {
        boxCode: 'Box H9',
        animalId: pet2.body.id,
        patientName: 'Simba',
        reason: 'Observation',
      }),
      store
    );
    expect(hospRes.status).toBe(201);
    expect(hospRes.body.ownerId).toBe(ownerId);

    const invRes = await dispatchApiRequest(
      makeReq('POST', '/api/invoices', cookieA, {
        animalId: pet1.body.id,
        clientName: 'Amine Khelifi',
        patientName: 'Loulou',
        amountDzd: 3500,
        status: 'Payée',
      }),
      store
    );
    expect(invRes.status).toBe(201);

    // Update owner details
    const updOwner = await dispatchApiRequest(
      makeReq('PATCH', `/api/owners/${ownerId}`, cookieA, {
        name: 'Amine Khelifi-Benali',
        phone: '0770 99 88 77',
      }),
      store
    );
    expect(updOwner.status).toBe(200);
    expect(updOwner.body.animalsCount).toBe(2);

    const animals = (await dispatchApiRequest(makeReq('GET', '/api/animals', cookieA), store)).body;
    for (const pid of [pet1.body.id, pet2.body.id]) {
      const a = animals.find((x: any) => x.id === pid);
      expect(a.ownerName).toBe('Amine Khelifi-Benali');
      expect(a.ownerPhone).toBe('0770 99 88 77');
    }

    const vacs = (await dispatchApiRequest(makeReq('GET', `/api/vaccinations?animalId=${pet1.body.id}`, cookieA), store)).body;
    expect(vacs[0].ownerName).toBe('Amine Khelifi-Benali');

    const apts = (await dispatchApiRequest(makeReq('GET', '/api/appointments', cookieA), store)).body;
    expect(apts.find((x: any) => x.id === aptRes.body.id).clientName).toBe('Amine Khelifi-Benali');

    const hosps = (await dispatchApiRequest(makeReq('GET', '/api/hospitalizations', cookieA), store)).body;
    expect(hosps.find((x: any) => x.id === hospRes.body.id).ownerName).toBe('Amine Khelifi-Benali');

    const rems = (await dispatchApiRequest(makeReq('GET', '/api/sms/reminders', cookieA), store)).body;
    const pet1Rems = rems.filter((r: any) => r.animal_id === pet1.body.id && r.status === 'Scheduled');
    expect(pet1Rems.length).toBeGreaterThan(0);
    expect(pet1Rems[0].owner_name).toBe('Amine Khelifi-Benali');
    expect(pet1Rems[0].phone_normalized).toBe('+213770998877');

    // Historical invoice preserves accounting snapshot
    const invs = (await dispatchApiRequest(makeReq('GET', '/api/invoices', cookieA), store)).body;
    expect(invs.find((x: any) => x.id === invRes.body.id).clientName).toBe('Amine Khelifi');

    // Transfer pet1 to a non-consenting owner -> updates vacs/appointments & cancels scheduled reminders
    const owner2 = await dispatchApiRequest(
      makeReq('POST', '/api/owners', cookieA, {
        name: 'Nadia OptOut',
        phone: '0661 22 33 44',
        smsConsent: false,
      }),
      store
    );
    const transferRes = await dispatchApiRequest(
      makeReq('PATCH', `/api/animals/${pet1.body.id}`, cookieA, { ownerId: owner2.body.id }),
      store
    );
    expect(transferRes.status).toBe(200);

    const vacsAfter = (await dispatchApiRequest(makeReq('GET', `/api/vaccinations?animalId=${pet1.body.id}`, cookieA), store)).body;
    expect(vacsAfter[0].ownerId).toBe(owner2.body.id);
    expect(vacsAfter[0].ownerName).toBe('Nadia OptOut');

    const aptAfter = (await dispatchApiRequest(makeReq('GET', '/api/appointments', cookieA), store)).body.find(
      (x: any) => x.id === aptRes.body.id
    );
    expect(aptAfter.clientId).toBe(owner2.body.id);
    expect(aptAfter.clientName).toBe('Nadia OptOut');

    const remsAfter = (await dispatchApiRequest(makeReq('GET', '/api/sms/reminders', cookieA), store)).body.filter(
      (r: any) => r.animal_id === pet1.body.id
    );
    expect(remsAfter.every((r: any) => r.status === 'Cancelled' && r.owner_id === owner2.body.id)).toBe(true);
  });

  // Scenario 2: Vaccination date update via animal profile & vaccination endpoint preserving history
  it('2. updates vaccination records, reminders, and animal.nextVisit while preserving historical administered doses', async () => {
    const beforeVac = await store.getVaccinationById(CLINIC_A, 'vac-1');
    expect(beforeVac).toBeTruthy();
    expect(beforeVac!.status).toBe('Effectué');
    expect(beforeVac!.administeredDate).toBe('2025-08-20');
    expect(beforeVac!.lotNumber).toBe('BIO-2025-X8');

    const beforeAnimal = await store.getAnimalById(CLINIC_A, 'nina');
    expect(beforeAnimal).toBeTruthy();

    // Update due date via PATCH /api/animals/nina -> must NOT overwrite administeredDate / lotNumber / status / breed
    const patchAnimal = await dispatchApiRequest(
      makeReq('PATCH', '/api/animals/nina', cookieA, {
        vaccineName: 'Vaccin annuel (Typhus-Coryza-Leucose)',
        vaccinationDate: '2027-09-30',
      }),
      store
    );
    expect(patchAnimal.status).toBe(200);
    expect(patchAnimal.body.nextVisit).toContain('2027-09-30');
    expect(patchAnimal.body.breed).toBe(beforeAnimal!.breed);
    // Must not leak transient fields onto animal object
    expect(patchAnimal.body.vaccinationDate).toBeUndefined();

    const afterVacs = await store.listVaccinations(CLINIC_A, 'nina');
    expect(afterVacs).toHaveLength(1);
    expect(afterVacs[0].id).toBe('vac-1');
    expect(afterVacs[0].nextDueDate).toBe('2027-09-30');
    expect(afterVacs[0].administeredDate).toBe('2025-08-20');
    expect(afterVacs[0].lotNumber).toBe('BIO-2025-X8');
    expect(afterVacs[0].status).toBe('Effectué');

    // Old scheduled reminders cancelled, new ones created for 2027-09-30
    const rems = (await store.listSmsReminders(CLINIC_A)).filter((r) => r.vaccination_id === 'vac-1');
    expect(rems.find((r) => r.id === 'rem-vac-1-3d')?.status).toBe('Cancelled');
    expect(rems.find((r) => r.id === 'rem-vac-1-7d')?.status).toBe('Sent');
    expect(rems.filter((r) => r.status === 'Scheduled').length).toBe(3);

    // Different vaccine via PATCH /api/animals/nina adds a new record without touching vac-1
    const addSecondVac = await dispatchApiRequest(
      makeReq('PATCH', '/api/animals/nina', cookieA, {
        vaccineName: 'Rage',
        vaccinationDate: '2027-09-10',
      }),
      store
    );
    expect(addSecondVac.status).toBe(200);
    expect((await store.listVaccinations(CLINIC_A, 'nina')).length).toBe(2);
    // Earliest upcoming due date synced to animal.nextVisit
    expect(addSecondVac.body.nextVisit).toContain('2027-09-10');

    // Direct PATCH /api/vaccinations/:id preserves status/lotNumber and syncs animal.nextVisit
    const rageVac = (await store.listVaccinations(CLINIC_A, 'nina')).find((v) => v.vaccineName === 'Rage')!;
    expect(rageVac.status).toBe('À planifier');
    const patchVac = await dispatchApiRequest(
      makeReq('PATCH', `/api/vaccinations/${rageVac.id}`, cookieA, {
        nextDueDate: '2027-10-05',
      }),
      store
    );
    expect(patchVac.status).toBe(200);
    expect(patchVac.body.status).toBe('À planifier');
    const nina = await store.getAnimalById(CLINIC_A, 'nina');
    expect(nina?.nextVisit).toContain('2027-09-30');
  });

  // Scenario 3: Duplicate vaccination prevention
  it('3. prevents exact duplicate vaccination records (409) and mismatched ownerId (400) while allowing legitimate new doses', async () => {
    const first = await dispatchApiRequest(
      makeReq('POST', '/api/vaccinations', cookieA, {
        animalId: 'rocky',
        vaccineName: 'Nobivac DHPPi',
        administeredDate: '2026-05-01',
        nextDueDate: '2027-05-01',
      }),
      store
    );
    expect(first.status).toBe(201);

    // Case & whitespace normalized duplicate -> 409
    const dup = await dispatchApiRequest(
      makeReq('POST', '/api/vaccinations', cookieA, {
        animalId: 'rocky',
        vaccineName: '  nobivac   dhppi ',
        administeredDate: '2026-05-01',
        nextDueDate: '2027-05-01',
      }),
      store
    );
    expect(dup.status).toBe(409);

    // Mismatched ownerId (c1 instead of Rocky's c2) -> 400
    const badOwner = await dispatchApiRequest(
      makeReq('POST', '/api/vaccinations', cookieA, {
        animalId: 'rocky',
        ownerId: 'c1',
        vaccineName: 'Rage',
        administeredDate: '2026-05-02',
        nextDueDate: '2027-05-02',
      }),
      store
    );
    expect(badOwner.status).toBe(400);

    // Different booster date is allowed
    const booster = await dispatchApiRequest(
      makeReq('POST', '/api/vaccinations', cookieA, {
        animalId: 'rocky',
        vaccineName: 'Nobivac DHPPi',
        administeredDate: '2027-05-01',
        nextDueDate: '2028-05-01',
      }),
      store
    );
    expect(booster.status).toBe(201);

    // Updating booster to collide with first -> 409
    const patchCollision = await dispatchApiRequest(
      makeReq('PATCH', `/api/vaccinations/${booster.body.id}`, cookieA, {
        administeredDate: '2026-05-01',
        nextDueDate: '2027-05-01',
      }),
      store
    );
    expect(patchCollision.status).toBe(409);
  });

  // Scenario 4: Consent withdrawal cancels pending reminders (and archival does too)
  it('4. cancels pending Scheduled reminders when owner withdraws consent or is archived', async () => {
    // Seeded c1 has rem-vac-1-7d (Sent), rem-vac-1-3d (Scheduled), rem-vac-1-1d (Scheduled)
    const patchRes = await dispatchApiRequest(
      makeReq('PATCH', '/api/owners/c1', cookieA, { smsConsent: false }),
      store
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.smsConsent).toBe(false);

    // Subsequent unrelated partial PATCH must NOT reset smsConsent back to true via schema defaults
    const notePatch = await dispatchApiRequest(
      makeReq('PATCH', '/api/owners/c1', cookieA, { notes: 'Ne souhaite plus de SMS' }),
      store
    );
    expect(notePatch.status).toBe(200);
    expect(notePatch.body.smsConsent).toBe(false);
    expect(notePatch.body.notes).toBe('Ne souhaite plus de SMS');

    const rems = (await store.listSmsReminders(CLINIC_A)).filter((r) => r.owner_id === 'c1');
    expect(rems.find((r) => r.id === 'rem-vac-1-7d')?.status).toBe('Sent');
    expect(rems.find((r) => r.id === 'rem-vac-1-3d')?.status).toBe('Cancelled');
    expect(rems.find((r) => r.id === 'rem-vac-1-1d')?.status).toBe('Cancelled');

    // Audit log recorded
    const auditLogs: any[] = (store as any).auditLogs;
    expect(auditLogs.some((a) => a.action === 'WITHDRAW_SMS_CONSENT' && a.entityId === 'c1')).toBe(true);

    // Owner archival also cancels pending reminders
    await store.scheduleReminders(CLINIC_A, [
      {
        id: 'rem-c2-arch',
        ownerId: 'c2',
        animalId: 'rocky',
        reminderType: 'APPOINTMENT_24H',
        scheduledAt: '2026-10-01T08:00:00Z',
        idempotencyKey: 'arch-c2-1',
      },
    ]);
    const delRes = await dispatchApiRequest(makeReq('DELETE', '/api/owners/c2', cookieA), store);
    expect(delRes.status).toBe(200);
    expect(delRes.body.action).toBe('archived');
    const c2Rem = await store.getSmsReminderById(CLINIC_A, 'rem-c2-arch');
    expect(c2Rem?.status).toBe('Cancelled');
  });

  // Scenario 5: Live consent recheck immediately before contacting SMS provider
  it('5. rechecks live consent immediately before calling provider.sendSms() after claim', async () => {
    const claimed = await store.claimReminderById(CLINIC_A, 'rem-vac-1-3d', 'worker-recheck', ['Scheduled']);
    expect(claimed).toBeTruthy();
    expect(claimed!.sms_consent).toBe(true);

    const origListTemplates = store.listSmsTemplates.bind(store);
    vi.spyOn(store, 'listSmsTemplates').mockImplementation(async (clinicId) => {
      // Simulate owner withdrawing consent between claim and provider call
      const ownerRow = (store as any).owners.find((o: any) => o.id === 'c1');
      ownerRow.smsConsent = false;
      return origListTemplates(clinicId);
    });

    const sendSpy = vi.spyOn(TestSMSProvider.prototype, 'sendSms');
    const result = await dispatchSingleReminder(store, claimed!, { now: new Date() });

    expect(result.outcome).toBe('cancelled');
    expect(result.status).toBe('Cancelled');
    expect(sendSpy).not.toHaveBeenCalled();

    const updated = await store.getSmsReminderById(CLINIC_A, 'rem-vac-1-3d');
    expect(updated?.status).toBe('Cancelled');
    sendSpy.mockRestore();
  });

  // Scenario 6: Block non-consenting owners across send-now, send-bulk, retry, test, and cron
  it('6. blocks non-consenting owners across send-now, send-bulk, retry, test, and scheduled cron', async () => {
    const sendSpy = vi.spyOn(TestSMSProvider.prototype, 'sendSms');
    // Force owner c1 smsConsent = false directly so we can inject/test Scheduled & Failed reminders
    const ownerC1 = (store as any).owners.find((o: any) => o.id === 'c1');
    ownerC1.smsConsent = false;

    await store.scheduleReminders(CLINIC_A, [
      {
        id: 'rem-nc-now',
        ownerId: 'c1',
        animalId: 'nina',
        reminderType: 'VACCINATION_1D',
        scheduledAt: '2026-08-01T08:00:00Z',
        idempotencyKey: 'nc-now',
      },
      {
        id: 'rem-nc-bulk',
        ownerId: 'c1',
        animalId: 'nina',
        reminderType: 'VACCINATION_3D',
        scheduledAt: '2026-08-01T08:00:00Z',
        idempotencyKey: 'nc-bulk',
      },
      {
        id: 'rem-nc-cron',
        ownerId: 'c1',
        animalId: 'nina',
        reminderType: 'VACCINATION_7D',
        scheduledAt: '2026-08-01T08:00:00Z',
        idempotencyKey: 'nc-cron',
      },
    ]);
    (store as any).smsReminders.push({
      id: 'rem-nc-retry',
      clinic_id: CLINIC_A,
      owner_id: 'c1',
      animal_id: 'nina',
      reminder_type: 'VACCINATION_1D',
      scheduled_at: '2026-08-01T08:00:00Z',
      status: 'Failed',
      idempotency_key: 'nc-retry',
      attempts: 1,
      is_simulated: true,
    });

    // 1. send-now -> 400 and transitions reminder to Cancelled (NOT reverted to Scheduled)
    const nowRes = await dispatchApiRequest(makeReq('POST', '/api/sms/send-now/rem-nc-now', cookieA), store);
    expect(nowRes.status).toBe(400);
    expect((await store.getSmsReminderById(CLINIC_A, 'rem-nc-now'))?.status).toBe('Cancelled');

    // 2. send-bulk -> skippedNoConsent = 1, sent = 0
    const bulkRes = await dispatchApiRequest(
      makeReq('POST', '/api/sms/send-bulk', cookieA, { reminderIds: ['rem-nc-bulk'] }),
      store
    );
    expect(bulkRes.status).toBe(200);
    expect(bulkRes.body.sent).toBe(0);
    expect(bulkRes.body.skippedNoConsent).toBe(1);
    expect((await store.getSmsReminderById(CLINIC_A, 'rem-nc-bulk'))?.status).toBe('Cancelled');

    // 3. retry -> 400
    const retryRes = await dispatchApiRequest(makeReq('POST', '/api/sms/retry/rem-nc-retry', cookieA), store);
    expect(retryRes.status).toBe(400);

    // 4. POST /api/sms/test with ownerId or animalId -> 400
    const testByOwner = await dispatchApiRequest(
      makeReq('POST', '/api/sms/test', cookieA, {
        phone: '0555 55 55 55',
        ownerId: 'c1',
        message: 'Test rappel SMS',
      }),
      store
    );
    expect(testByOwner.status).toBe(400);

    const testByAnimal = await dispatchApiRequest(
      makeReq('POST', '/api/sms/test', cookieA, {
        phone: '0555 55 55 55',
        animalId: 'nina',
        message: 'Test rappel SMS animal',
      }),
      store
    );
    expect(testByAnimal.status).toBe(400);

    // 5. cron -> cancels without calling provider
    const cronRes = await processDueReminders(store, {
      clinicId: CLINIC_A,
      now: new Date('2026-08-01T10:00:00+01:00'),
    });
    expect(cronRes.sent).toBe(0);
    expect(cronRes.cancelled).toBeGreaterThanOrEqual(1);
    expect((await store.getSmsReminderById(CLINIC_A, 'rem-nc-cron'))?.status).toBe('Cancelled');

    expect(sendSpy).not.toHaveBeenCalled();
    sendSpy.mockRestore();
  });

  // Scenario 7: owner_id and animal_id in SMS logs across all dispatch paths
  it('7. stores accurate owner_id and animal_id in sms_logs for send-now, send-bulk, cron, and /api/sms/test', async () => {
    // Seeded logs also have owner_id & animal_id
    const seededLogs = await store.listSmsLogs(CLINIC_A);
    expect(seededLogs.find((l) => l.id === 'log-1')).toMatchObject({ owner_id: 'c1', animal_id: 'nina' });
    expect(seededLogs.find((l) => l.id === 'log-2')).toMatchObject({ owner_id: 'c3', animal_id: 'felix' });

    await store.scheduleReminders(CLINIC_A, [
      {
        id: 'rem-log-now',
        ownerId: 'c1',
        animalId: 'nina',
        vaccinationId: 'vac-1',
        reminderType: 'VACCINATION_1D',
        scheduledAt: '2026-08-25T09:00:00+01:00',
        idempotencyKey: 'log-now',
      },
      {
        id: 'rem-log-bulk',
        ownerId: 'c2',
        animalId: 'rocky',
        reminderType: 'APPOINTMENT_24H',
        scheduledAt: '2026-08-25T09:00:00+01:00',
        idempotencyKey: 'log-bulk',
      },
      {
        id: 'rem-log-cron',
        ownerId: 'c4',
        animalId: 'maya',
        reminderType: 'APPOINTMENT_24H',
        scheduledAt: '2026-08-10T09:00:00+01:00',
        idempotencyKey: 'log-cron',
      },
    ]);

    const rNow = await dispatchApiRequest(makeReq('POST', '/api/sms/send-now/rem-log-now', cookieA), store);
    expect(rNow.status).toBe(200);
    expect(rNow.body.log).toMatchObject({ owner_id: 'c1', animal_id: 'nina', reminder_id: 'rem-log-now' });

    const rBulk = await dispatchApiRequest(
      makeReq('POST', '/api/sms/send-bulk', cookieA, { reminderIds: ['rem-log-bulk'] }),
      store
    );
    expect(rBulk.status).toBe(200);
    expect(rBulk.body.sent).toBe(1);

    await processDueReminders(store, {
      clinicId: CLINIC_A,
      now: new Date('2026-08-10T10:00:00+01:00'),
    });

    const rTest = await dispatchApiRequest(
      makeReq('POST', '/api/sms/test', cookieA, {
        phone: '0678 90 12 34',
        animalId: 'felix',
        message: 'Bonjour Félix',
      }),
      store
    );
    expect(rTest.status).toBe(200);
    expect(rTest.body.log).toMatchObject({
      owner_id: 'c3',
      animal_id: 'felix',
      recipient_name: 'Samira Lambert',
      animal_name: 'Félix',
    });

    const logs = (await dispatchApiRequest(makeReq('GET', '/api/sms/logs', cookieA), store)).body;
    expect(logs.find((l: any) => l.reminder_id === 'rem-log-bulk')).toMatchObject({ owner_id: 'c2', animal_id: 'rocky' });
    expect(logs.find((l: any) => l.reminder_id === 'rem-log-cron')).toMatchObject({ owner_id: 'c4', animal_id: 'maya' });
  });

  // Scenario 8: Default template behavior & single-default per (clinic, category, language)
  it('8. manages is_default updates properly, preserves is_default when omitted, enforces single default per (category, language), and leaves custom templates intact', async () => {
    // Create custom FR vaccination template (not default)
    const custom1 = await dispatchApiRequest(
      makeReq('POST', '/api/sms/templates', cookieA, {
        id: 'tpl-custom-1',
        category: 'VACCINATION',
        title: 'Custom Promo',
        content: 'Bonjour {{ownerName}}, vaccin pour {{animalName}} le {{dueDate}}.',
        language: 'fr',
        is_default: false,
      }),
      store
    );
    expect(custom1.status).toBe(201);
    expect(custom1.body.is_default).toBe(false);

    // Promote custom1 to default -> previous FR VACCINATION default (tpl-vac-fr) becomes false
    const promote = await dispatchApiRequest(
      makeReq('PUT', '/api/sms/templates/tpl-custom-1', cookieA, {
        category: 'VACCINATION',
        title: 'Custom Promo Default',
        content: 'Bonjour {{ownerName}}, vaccin spécial pour {{animalName}} le {{dueDate}}.',
        language: 'fr',
        is_default: true,
      }),
      store
    );
    expect(promote.status).toBe(200);
    expect(promote.body.is_default).toBe(true);

    let list = (await dispatchApiRequest(makeReq('GET', '/api/sms/templates', cookieA), store)).body;
    expect(list.find((t: any) => t.id === 'tpl-vac-fr').is_default).toBe(false);
    expect(list.find((t: any) => t.id === 'tpl-vac-ar').is_default).toBe(true); // AR default untouched

    // Edit title WITHOUT passing is_default -> preserves is_default: true
    const omitDefault = await dispatchApiRequest(
      makeReq('PATCH', '/api/sms/templates/tpl-custom-1', cookieA, {
        category: 'VACCINATION',
        title: 'Custom Promo Edited',
        content: 'Bonjour {{ownerName}}, vaccin spécial modifié pour {{animalName}} le {{dueDate}}.',
        language: 'fr',
      }),
      store
    );
    expect(omitDefault.status).toBe(200);
    expect(omitDefault.body.is_default).toBe(true);

    // Explicitly unset is_default -> becomes false without deleting custom content
    const unset = await dispatchApiRequest(
      makeReq('PATCH', '/api/sms/templates/tpl-custom-1', cookieA, {
        category: 'VACCINATION',
        title: 'Custom Promo Edited',
        content: 'Bonjour {{ownerName}}, vaccin spécial modifié pour {{animalName}} le {{dueDate}}.',
        language: 'fr',
        is_default: false,
      }),
      store
    );
    expect(unset.status).toBe(200);
    expect(unset.body.is_default).toBe(false);
  });

  // Scenario 9: Arabic and French default templates cover all 4 categories
  it('9. provides Arabic and French default templates for VACCINATION, APPOINTMENT, POST_OP, and URGENCE and uses AR defaults for Arabic owners', async () => {
    const categories = ['VACCINATION', 'APPOINTMENT', 'POST_OP', 'URGENCE'] as const;
    const languages = ['fr', 'ar'] as const;

    const seeded = (await dispatchApiRequest(makeReq('GET', '/api/sms/templates', cookieA), store)).body;
    expect(DEFAULT_SMS_TEMPLATES).toHaveLength(8);

    for (const cat of categories) {
      for (const lang of languages) {
        const match = seeded.find((t: any) => t.category === cat && t.language === lang && t.is_default === true);
        expect(match, `Missing default template for ${cat}/${lang}`).toBeTruthy();
        expect(match.content.length).toBeGreaterThan(15);
      }
    }

    // Verify rendering for AR appointment reminder uses Arabic default template
    const rendered = renderReminderMessage(
      {
        reminder_type: 'APPOINTMENT_24H',
        preferred_language: 'ar',
        owner_name: 'أمين',
        animal_name: 'سيمبا',
        appointment_date: '2026-09-10',
        appointment_time: '10:30',
      },
      seeded
    );
    expect(rendered).toContain('سيمبا');
    expect(rendered).toContain('2026-09-10');
    expect(rendered).toContain('10:30');
    expect(rendered).toContain('عيادة');
  });

  // Scenario 10: General contact phone vs strict SMS mobile phone validation
  it('10. accepts Algerian landlines for general owner contact while rejecting landlines for all SMS sending paths', async () => {
    // Utility checks
    const landlineContact = validateAlgerianContactPhone('021 45 67 89');
    expect(landlineContact.isValid).toBe(true);
    expect(landlineContact.phoneType).toBe('landline');
    expect(landlineContact.isSmsEligible).toBe(false);

    const landlineSms = validateAlgerianSmsPhone('021 45 67 89');
    expect(landlineSms.isValid).toBe(false);
    expect(landlineSms.phoneType).toBe('landline');

    const mobileSms = validateAlgerianSmsPhone('+213 550 12 34 56');
    expect(mobileSms.isValid).toBe(true);
    expect(mobileSms.phoneType).toBe('mobile');
    expect(mobileSms.isSmsEligible).toBe(true);

    // Backwards-compatible normalizeAlgerianPhone
    expect(normalizeAlgerianPhone('021 45 67 89').isValid).toBe(true);
    expect(normalizeAlgerianPhone('021 45 67 89').isSmsEligible).toBe(false);

    // Owner registration with landline succeeds
    const ownerRes = await dispatchApiRequest(
      makeReq('POST', '/api/owners', cookieA, {
        name: 'Client Fixe Alger',
        phone: '021 45 67 89',
        smsConsent: true,
      }),
      store
    );
    expect(ownerRes.status).toBe(201);
    expect(ownerRes.body.phoneNormalized).toBe('+21321456789');

    // /api/sms/test rejects landline with 400
    const testSmsRes = await dispatchApiRequest(
      makeReq('POST', '/api/sms/test', cookieA, {
        phone: '021 45 67 89',
        message: 'Test vers fixe',
      }),
      store
    );
    expect(testSmsRes.status).toBe(400);

    // TestSMSProvider defense-in-depth rejects landline
    const provider = new TestSMSProvider();
    const provRes = await provider.sendSms({
      toE164: '+21321456789',
      senderId: 'MyVet',
      message: 'Test fixe',
      recipientName: 'Client Fixe',
      category: 'MANUAL',
    });
    expect(provRes.success).toBe(false);
    expect(provRes.failureType).toBe('PERMANENT');

    // Reminder for landline owner fails permanently on send-now, send-bulk, and cron
    const petRes = await dispatchApiRequest(
      makeReq('POST', '/api/animals', cookieA, { name: 'Fifi', species: 'Chat', ownerId: ownerRes.body.id }),
      store
    );
    await store.scheduleReminders(CLINIC_A, [
      {
        id: 'rem-fixe-now',
        ownerId: ownerRes.body.id,
        animalId: petRes.body.id,
        reminderType: 'VACCINATION_1D',
        scheduledAt: '2026-08-05T08:00:00Z',
        idempotencyKey: 'fixe-now',
      },
      {
        id: 'rem-fixe-bulk',
        ownerId: ownerRes.body.id,
        animalId: petRes.body.id,
        reminderType: 'VACCINATION_3D',
        scheduledAt: '2026-08-05T08:00:00Z',
        idempotencyKey: 'fixe-bulk',
      },
      {
        id: 'rem-fixe-cron',
        ownerId: ownerRes.body.id,
        animalId: petRes.body.id,
        reminderType: 'VACCINATION_7D',
        scheduledAt: '2026-08-05T08:00:00Z',
        idempotencyKey: 'fixe-cron',
      },
    ]);

    const sendNowFixe = await dispatchApiRequest(makeReq('POST', '/api/sms/send-now/rem-fixe-now', cookieA), store);
    expect(sendNowFixe.status).toBe(400);
    expect((await store.getSmsReminderById(CLINIC_A, 'rem-fixe-now'))?.status).toBe('Failed');

    const bulkFixe = await dispatchApiRequest(
      makeReq('POST', '/api/sms/send-bulk', cookieA, { reminderIds: ['rem-fixe-bulk'] }),
      store
    );
    expect(bulkFixe.body.sent).toBe(0);
    expect(bulkFixe.body.failed).toBe(1);

    const cronFixe = await processDueReminders(store, {
      clinicId: CLINIC_A,
      now: new Date('2026-08-05T10:00:00+01:00'),
    });
    expect(cronFixe.sent).toBe(0);
    expect(cronFixe.failed).toBeGreaterThanOrEqual(1);
  });

  // Scenario 11: Full migration coverage (vaccinations, all 7 medical records, invoices + items) + idempotency
  it('11. migrates vaccinations, all 7 medical record types, and invoices with items safely, accurately previews dryRun, and deduplicates overlapping retries', async () => {
    const fullPayload = {
      dryRun: true,
      clients: [
        { id: 'mig-o1', name: 'Salim Boudiaf', phone: '021 33 44 55', preferredLanguage: 'ar', smsConsent: false },
      ],
      patients: [
        { id: 'mig-a1', name: 'Zizou', species: 'Chien', breed: 'Caniche', gender: 'Mâle', ownerId: 'mig-o1' },
      ],
      appointments: [
        { id: 'mig-apt1', patientId: 'mig-a1', clientId: 'mig-o1', date: '2026-09-01', startTime: '09:00', endTime: '09:30', type: 'Vaccin', reason: 'Rappel', veterinarian: 'Dr. Martin' },
      ],
      vaccinations: [
        { id: 'mig-v1', animalId: 'mig-a1', vaccineName: 'Rage', administeredDate: '2025-09-01', nextDueDate: '2026-09-01', lotNumber: 'LOT-99', status: 'Effectué' },
      ],
      consultations: [{ id: 'mr-1', patientId: 'mig-a1', date: '01/09/2025', title: 'Bilan initial', diagnosis: 'RAS' }],
      vitals: [{ id: 'mr-2', patientId: 'mig-a1', date: '01/09/2025', weight: '6.5 kg', temp: '38.5' }],
      notes: [{ id: 'mr-3', patientId: 'mig-a1', date: '01/09/2025', content: 'Calme' }],
      documents: [{ id: 'mr-4', patientId: 'mig-a1', uploadDate: '01/09/2025', name: 'Radio.pdf' }],
      treatments: [{ id: 'mr-5', patientId: 'mig-a1', startDate: '01/09/2025', title: 'Vermifuge' }],
      reminders: [{ id: 'mr-6', patientId: 'mig-a1', date: '01/10/2025', title: 'Pesée', completed: false }],
      communications: [{ id: 'mr-7', patientId: 'mig-a1', date: '01/09/2025', channel: 'Téléphone', summary: 'Confirmé' }],
      invoices: [
        {
          id: 'mig-inv1',
          number: 'FAC-MIG-2026-01',
          ownerId: 'mig-o1',
          animalId: 'mig-a1',
          clientName: 'Salim Boudiaf',
          patientName: 'Zizou',
          issueDate: '2025-09-01',
          status: 'Payée',
          items: [
            { description: 'Vaccin Rage', quantity: 1, unitPriceDzd: 2500 },
            { description: 'Consultation', quantity: 1, unitPriceDzd: 1500 },
          ],
        },
      ],
    };

    // batchHash must change when medical records change
    const hashA = computeMigrationBatchHash(fullPayload);
    const hashB = computeMigrationBatchHash({
      ...fullPayload,
      notes: [...fullPayload.notes, { id: 'mr-3b', patientId: 'mig-a1', content: 'Extra' }],
    });
    expect(hashA).not.toBe(hashB);

    // Dry run does not mutate
    const dry = await dispatchApiRequest(makeReq('POST', '/api/system/migrate', cookieA, fullPayload), store);
    expect(dry.status).toBe(200);
    expect(dry.body.dryRun).toBe(true);
    expect(dry.body.summary).toMatchObject({
      importedOwners: 1,
      importedAnimals: 1,
      importedAppointments: 1,
      importedVaccinations: 1,
      importedMedicalRecords: 7,
      importedInvoices: 1,
    });
    expect(await store.getOwnerById(CLINIC_A, 'mig-o1')).toBeNull();

    // Real import
    const real = await dispatchApiRequest(
      makeReq('POST', '/api/system/migrate', cookieA, { ...fullPayload, dryRun: false }),
      store
    );
    expect(real.status).toBe(200);
    expect(real.body.alreadyImported).toBe(false);
    expect(real.body.summary).toMatchObject({
      importedOwners: 1,
      importedAnimals: 1,
      importedAppointments: 1,
      importedVaccinations: 1,
      importedMedicalRecords: 7,
      importedInvoices: 1,
    });

    const importedOwner = await store.getOwnerById(CLINIC_A, 'mig-o1');
    expect(importedOwner?.preferredLanguage).toBe('ar');
    expect(importedOwner?.smsConsent).toBe(false);

    const importedMeds = await store.listMedicalRecords(CLINIC_A, 'mig-a1');
    expect(importedMeds).toHaveLength(7);

    const importedInv = (await store.listInvoices(CLINIC_A)).find((i) => i.id === 'mig-inv1');
    expect(importedInv?.amountDzd).toBe(4000);
    expect(importedInv?.items).toHaveLength(2);
    expect(importedInv?.items?.[0].id).toBe('invi-mig-inv1-1');

    // Identical batch replay
    const replay = await dispatchApiRequest(
      makeReq('POST', '/api/system/migrate', cookieA, { ...fullPayload, dryRun: false }),
      store
    );
    expect(replay.body.alreadyImported).toBe(true);

    // Overlapping batch with different hash (new note + duplicate natural vac + duplicate invoice number)
    const overlap = await dispatchApiRequest(
      makeReq('POST', '/api/system/migrate', cookieA, {
        dryRun: false,
        clients: fullPayload.clients,
        patients: fullPayload.patients,
        vaccinations: [
          // Different ID, same natural key -> must skip!
          { id: 'mig-v1-dup', animalId: 'mig-a1', vaccineName: '  rage ', administeredDate: '2025-09-01', nextDueDate: '2026-09-01' },
        ],
        notes: [
          ...fullPayload.notes,
          { id: 'mr-8', patientId: 'mig-a1', date: '02/09/2025', content: 'Nouvelle note' },
        ],
        invoices: [
          // Different ID, same invoice number -> must skip!
          { id: 'mig-inv1-dup', number: 'FAC-MIG-2026-01', clientName: 'Salim', patientName: 'Zizou', amountDzd: 4000 },
        ],
      }),
      store
    );
    expect(overlap.status).toBe(200);
    expect(overlap.body.summary.skippedOwners).toBe(1);
    expect(overlap.body.summary.skippedAnimals).toBe(1);
    expect(overlap.body.summary.skippedVaccinations).toBe(1);
    expect(overlap.body.summary.importedMedicalRecords).toBe(1);
    expect(overlap.body.summary.skippedMedicalRecords).toBe(1);
    expect(overlap.body.summary.skippedInvoices).toBe(1);
  });

  // Scenario 12: Strict tenant isolation across all affected operations
  it('12. enforces strict clinic-level tenant isolation on templates, SMS test, owner/animal links, consent, and migration collisions', async () => {
    seedSecondClinic(store);
    const cookieB = await loginCookie(store, 'admin@oran-vet.dz', 'MyVet2026!');

    // Cross-clinic template update -> 404 (Clinic B cannot modify Clinic A's tpl-vac-fr)
    const crossTpl = await dispatchApiRequest(
      makeReq('PUT', '/api/sms/templates/tpl-vac-fr', cookieB, {
        category: 'VACCINATION',
        title: 'Hijacked',
        content: 'Hijacked content message here.',
        language: 'fr',
        is_default: true,
      }),
      store
    );
    expect(crossTpl.status).toBe(404);
    const clinicATpl = (await store.listSmsTemplates(CLINIC_A)).find((t) => t.id === 'tpl-vac-fr');
    expect(clinicATpl?.title).not.toBe('Hijacked');

    // Cross-clinic /api/sms/test with Clinic A ownerId/animalId -> 404
    const crossSmsTest = await dispatchApiRequest(
      makeReq('POST', '/api/sms/test', cookieB, {
        phone: '0555 55 55 55',
        ownerId: 'c1',
        message: 'Cross tenant probe',
      }),
      store
    );
    expect(crossSmsTest.status).toBe(404);

    // Cross-clinic animal creation linking to Clinic A owner -> 400 (introuvable business FK validation) and nothing created
    const crossAnimal = await dispatchApiRequest(
      makeReq('POST', '/api/animals', cookieB, {
        name: 'Intrus',
        species: 'Chat',
        ownerId: 'c1',
      }),
      store
    );
    expect(crossAnimal.status).toBe(400);
    expect((await store.listAnimals(CLINIC_B)).find((a) => a.name === 'Intrus')).toBeUndefined();
    expect((await store.listAnimals(CLINIC_A)).find((a) => a.name === 'Intrus')).toBeUndefined();

    // Cross-clinic consent withdrawal -> 404 and does NOT cancel Clinic A reminders
    const crossConsent = await dispatchApiRequest(
      makeReq('PATCH', '/api/owners/c1', cookieB, { smsConsent: false }),
      store
    );
    expect(crossConsent.status).toBe(404);
    expect((await store.getOwnerById(CLINIC_A, 'c1'))?.smsConsent).toBe(true);
    expect((await store.getSmsReminderById(CLINIC_A, 'rem-vac-1-3d'))?.status).toBe('Scheduled');

    // Cross-clinic migration colliding with Clinic A global ID 'c1' skips safely without overwriting Clinic A
    const crossMig = await dispatchApiRequest(
      makeReq('POST', '/api/system/migrate', cookieB, {
        dryRun: false,
        clients: [{ id: 'c1', name: 'Overwrite Attempt', phone: '0550 11 22 33' }],
      }),
      store
    );
    expect(crossMig.status).toBe(200);
    expect(crossMig.body.summary.skippedOwners).toBe(1);
    expect((await store.getOwnerById(CLINIC_A, 'c1'))?.name).toBe('Fatima Mansouri');
    expect(await store.getOwnerById(CLINIC_B, 'c1')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Scenario 13: MOCKED PostgresClinicStore unit parity tests
// (NOTE: Mocked SQL driver — NOT a live PostgreSQL integration test.)
// ---------------------------------------------------------------------------
describe('Stage 3 — Mocked PostgresClinicStore Parity (Unit / Mocked SQL, NOT live DB)', () => {
  let pgStore: PostgresClinicStore;
  let driver: MockPgDriver;

  beforeEach(() => {
    driver = new MockPgDriver();
    mockPg.instance = driver;
    pgStore = new PostgresClinicStore();
  });

  it('13a. updateOwner runs in transaction, syncs active appointments/hospitalizations, and cancels Scheduled reminders on smsConsent: false', async () => {
    driver.handler = (sql) => {
      if (sql.startsWith('SELECT o.*')) {
        return {
          rows: [
            {
              id: 'c1',
              clinic_id: CLINIC_A,
              name: 'Old Name',
              phone: '0555 55 55 55',
              phone_normalized: '+213555555555',
              email: '',
              address: '',
              preferred_language: 'fr',
              sms_consent: true,
              notes: '',
              animals_count: 2,
              archived_at: null,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    };

    await pgStore.updateOwner(CLINIC_A, 'c1', { name: 'New Name', smsConsent: false });

    expect(driver.txCount).toBe(1);
    const sqls = driver.queries.map((q) => q.text);
    expect(sqls.some((s) => s.includes('UPDATE owners SET name = $3') && s.includes('WHERE clinic_id = $1 AND id = $2'))).toBe(true);
    expect(sqls.some((s) => s.includes('UPDATE appointments SET owner_name = $3') && s.includes('clinic_id = $1'))).toBe(true);
    expect(sqls.some((s) => s.includes('UPDATE hospitalizations SET owner_name = $3') && s.includes('clinic_id = $1'))).toBe(true);
    expect(
      sqls.some(
        (s) =>
          s.includes("UPDATE sms_reminders SET status = 'Cancelled'") &&
          s.includes("WHERE clinic_id = $1 AND owner_id = $2 AND status = 'Scheduled'")
      )
    ).toBe(true);
  });

  it('13b. upsertSmsTemplate updates is_default in ON CONFLICT, unsets sibling defaults, preserves omitted is_default, and blocks cross-tenant ID', async () => {
    // 1. Cross-tenant ID rejected
    driver.handler = (sql) => {
      if (sql.startsWith('SELECT clinic_id, language, is_default FROM sms_templates')) {
        return { rows: [{ clinic_id: CLINIC_B, language: 'fr', is_default: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    await expect(
      pgStore.upsertSmsTemplate(CLINIC_A, {
        id: 'tpl-other',
        category: 'VACCINATION',
        title: 'Test',
        content: 'Message test valid',
        language: 'fr',
        is_default: true,
      })
    ).rejects.toThrow('Modèle SMS introuvable');

    // 2. Setting is_default = true unsets siblings & includes is_default = EXCLUDED.is_default
    driver.reset();
    driver.handler = (sql, params) => {
      if (sql.startsWith('SELECT clinic_id, language, is_default FROM sms_templates')) {
        return { rows: [{ clinic_id: CLINIC_A, language: 'ar', is_default: true }], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO sms_templates')) {
        return {
          rows: [
            {
              id: params[0],
              category: params[2],
              title: params[3],
              content: params[4],
              language: params[5],
              is_default: params[6],
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    };

    // Omit is_default -> preserves existing true
    const res = await pgStore.upsertSmsTemplate(CLINIC_A, {
      id: 'tpl-apt-ar',
      category: 'APPOINTMENT',
      title: 'تذكير معدل',
      content: 'عيادة My Vet: موعد {{animalName}} يوم {{date}}.',
      language: 'ar',
    });
    expect(res.is_default).toBe(true);
    expect(
      driver.queries.some(
        (q) =>
          q.text.includes('UPDATE sms_templates SET is_default = FALSE') &&
          q.text.includes('category = $2 AND language = $3 AND id <> $4')
      )
    ).toBe(true);
    expect(
      driver.queries.some(
        (q) =>
          q.text.includes('ON CONFLICT (id) DO UPDATE') &&
          q.text.includes('is_default = EXCLUDED.is_default') &&
          q.text.includes('WHERE sms_templates.clinic_id = $2')
      )
    ).toBe(true);
  });

  it('13c. createSmsLog persists owner_id and animal_id, getCashClosingSummary scopes invoice join by clinic_id, and listAppointments/listHospitalizations use live LEFT JOINs', async () => {
    driver.handler = (sql) => {
      if (sql.startsWith('INSERT INTO sms_logs')) {
        return { rows: [{ created_at: '2026-08-14T10:00:00.000Z' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };

    const created = await pgStore.createSmsLog(CLINIC_A, {
      reminder_id: 'rem-1',
      owner_id: 'c1',
      animal_id: 'nina',
      recipient_name: 'Fatima Mansouri',
      recipient_phone: '+213555555555',
      animal_name: 'Nina',
      category: 'VACCINATION_3D',
      message_content: 'Hello Nina',
      encoding: 'GSM-7',
      segment_count: 1,
      status: 'Sent',
      is_simulated: true,
    });
    expect(created.owner_id).toBe('c1');
    expect(created.animal_id).toBe('nina');
    const insertLogQ = driver.queries.find((q) => q.text.startsWith('INSERT INTO sms_logs'));
    expect(insertLogQ?.text).toContain('owner_id, animal_id');
    expect(insertLogQ?.params[3]).toBe('c1');
    expect(insertLogQ?.params[4]).toBe('nina');

    await pgStore.getCashClosingSummary(CLINIC_A, '2026-08-14');
    expect(
      driver.queries.some((q) =>
        q.text.includes('LEFT JOIN invoices i ON i.id = p.invoice_id AND i.clinic_id = p.clinic_id')
      )
    ).toBe(true);

    await pgStore.listAppointments(CLINIC_A);
    expect(
      driver.queries.some(
        (q) =>
          q.text.includes('COALESCE(o.name, apt.owner_name) AS live_owner_name') &&
          q.text.includes('LEFT JOIN owners o ON o.id = apt.owner_id AND o.clinic_id = apt.clinic_id')
      )
    ).toBe(true);

    await pgStore.listHospitalizations(CLINIC_A);
    expect(
      driver.queries.some(
        (q) =>
          q.text.includes('COALESCE(o.name, h.owner_name) AS live_owner_name') &&
          q.text.includes('LEFT JOIN owners o ON o.id = h.owner_id AND o.clinic_id = h.clinic_id')
      )
    ).toBe(true);
  });

  it('13d. createVaccination checks normalized duplicates and rejects mismatched ownerId', async () => {
    driver.handler = (sql) => {
      if (sql.includes('FROM animals a')) {
        return {
          rows: [{ id: 'rocky', clinic_id: CLINIC_A, owner_id: 'c2', name: 'Rocky', species: 'Chien', owner_name: 'Karim', owner_phone: '0612 34 56 78' }],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT id FROM vaccinations')) {
        return { rows: [{ id: 'existing-vac' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };

    await expect(
      pgStore.createVaccination(CLINIC_A, {
        animalId: 'rocky',
        ownerId: 'c1',
        vaccineName: 'Rage',
        administeredDate: '2026-01-01',
        nextDueDate: '2027-01-01',
      })
    ).rejects.toThrow('ne correspond pas');

    await expect(
      pgStore.createVaccination(CLINIC_A, {
        animalId: 'rocky',
        vaccineName: '  Rage ',
        administeredDate: '2026-01-01',
        nextDueDate: '2027-01-01',
      })
    ).rejects.toThrow('existe déjà');
  });

  it('13e. runMigration produces identical batchHash and executes parameterized inserts for vaccinations, medical_records, and invoices + items', async () => {
    driver.handler = (sql) => {
      if (sql.startsWith('SELECT summary FROM migration_imports')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('SELECT id FROM owners')) return { rows: [{ id: 'mo1' }], rowCount: 1 };
      if (sql.startsWith('SELECT id, owner_id FROM animals') || sql.startsWith('SELECT id FROM animals')) {
        return { rows: [{ id: 'ma1', owner_id: 'mo1' }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT id FROM vaccinations')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('INSERT INTO')) return { rows: [], rowCount: 1 };
      return { rows: [{}], rowCount: 1 };
    };

    const payload = {
      dryRun: false,
      clients: [{ id: 'mo1', name: 'Owner PG', phone: '0550 11 22 33' }],
      patients: [{ id: 'ma1', name: 'Pet PG', species: 'Chat', ownerId: 'mo1' }],
      vaccinations: [{ id: 'mv1', animalId: 'ma1', vaccineName: 'Typhus', administeredDate: '2025-01-01', nextDueDate: '2026-01-01' }],
      consultations: [{ id: 'mc1', animalId: 'ma1', date: '01/01/2025', title: 'Consult' }],
      vitals: [{ id: 'mc2', animalId: 'ma1', date: '01/01/2025', weight: '4 kg' }],
      invoices: [
        {
          id: 'mi1',
          number: 'FAC-PG-01',
          ownerId: 'mo1',
          animalId: 'ma1',
          clientName: 'Owner PG',
          patientName: 'Pet PG',
          issueDate: '2025-01-01',
          status: 'Payée',
          items: [{ description: 'Vaccin', quantity: 1, unitPriceDzd: 3000 }],
        },
      ],
    };

    const report = await pgStore.runMigration(CLINIC_A, payload, 'Dr. Test');
    expect(report.batchHash).toBe(computeMigrationBatchHash(payload));
    expect(report.summary).toMatchObject({
      importedOwners: 1,
      importedAnimals: 1,
      importedVaccinations: 1,
      importedMedicalRecords: 2,
      importedInvoices: 1,
    });
    expect(driver.queries.some((q) => q.text.startsWith('INSERT INTO vaccinations') && q.text.includes('ON CONFLICT (id) DO NOTHING'))).toBe(true);
    expect(driver.queries.some((q) => q.text.startsWith('INSERT INTO medical_records') && q.text.includes('ON CONFLICT (id) DO NOTHING'))).toBe(true);
    expect(driver.queries.some((q) => q.text.startsWith('INSERT INTO invoices') && q.text.includes('ON CONFLICT DO NOTHING'))).toBe(true);
    expect(driver.queries.some((q) => q.text.startsWith('INSERT INTO invoice_items') && q.text.includes('ON CONFLICT (id) DO NOTHING'))).toBe(true);
    expect(
      driver.queries.some((q) => q.text.startsWith('INSERT INTO migration_imports') && q.text.includes('ON CONFLICT (clinic_id, batch_hash)'))
    ).toBe(true);
  });
});
