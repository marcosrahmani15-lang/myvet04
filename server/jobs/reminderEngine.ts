import crypto from 'node:crypto';
import { analyzeSMSContent } from '../../shared/utils/smsSegmentation.ts';
import { validateAlgerianSmsPhone } from '../../shared/utils/phone.ts';
import type { SmsConfig, SmsDeliveryStatus, SmsLog } from '../../shared/types/domain.ts';
import {
  REMINDER_LEASE_DURATION_MS,
  REMINDER_LEASE_RENEWAL_INTERVAL_MS,
  type ClaimedReminder,
  type ClinicStore,
} from '../store/index.ts';
import {
  clampToSendingWindow,
  isWithinSendingWindow,
  renderReminderMessage,
  resolveSmsProvider,
} from '../services/sms/index.ts';
import { generateId } from '../utils/crypto.ts';

const MAX_ATTEMPTS = 3;

export { REMINDER_LEASE_DURATION_MS, REMINDER_LEASE_RENEWAL_INTERVAL_MS };

/**
 * Derives a deterministic, ASCII-safe, globally unique provider Idempotency-Key for a single
 * reminder row across all clinics sharing an SMS gateway account.
 * Depends solely on immutable reminder identity fields (clinic_id, id, idempotency_key) so
 * retries across HTTP requests, send-now, send-bulk, and cron always emit the exact same key.
 */
export function buildProviderSmsIdempotencyKey(job: {
  clinic_id: string;
  id: string;
  idempotency_key?: string | null;
}): string {
  const canonical = JSON.stringify([
    'myvet-sms-reminder-v1',
    String(job.clinic_id || '').trim(),
    String(job.id || '').trim(),
    String(job.idempotency_key || '').trim(),
  ]);
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 48);
  return `mvrem_${digest}`;
}

export class PostDispatchPersistenceError extends Error {
  readonly providerCallStarted: boolean;
  readonly providerAccepted: boolean;
  readonly dispatchStatus?: SmsDeliveryStatus;
  readonly providerName?: string;
  readonly providerMessageId?: string | null;
  readonly isSimulated?: boolean;

  constructor(
    message: string,
    info: {
      providerCallStarted: boolean;
      providerAccepted: boolean;
      dispatchStatus?: SmsDeliveryStatus;
      providerName?: string;
      providerMessageId?: string | null;
      isSimulated?: boolean;
      cause?: unknown;
    }
  ) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
    this.name = 'PostDispatchPersistenceError';
    this.providerCallStarted = info.providerCallStarted;
    this.providerAccepted = info.providerAccepted;
    this.dispatchStatus = info.dispatchStatus;
    this.providerName = info.providerName;
    this.providerMessageId = info.providerMessageId;
    this.isSimulated = info.isSimulated;
  }
}

export interface LeaseHeartbeatTarget {
  clinicId: string;
  reminderId: string;
  workerId: string;
}

export interface LeaseHeartbeatHandle {
  stop: () => void;
  isLeaseLost: () => boolean;
  getRenewalCount: () => number;
}

export function startReminderLeaseHeartbeat(
  store: ClinicStore,
  getTargets: () => LeaseHeartbeatTarget[],
  options: {
    anchorNow?: Date;
    intervalMs?: number;
    leaseDurationMs?: number;
  } = {}
): LeaseHeartbeatHandle {
  const intervalMs = Math.max(10, options.intervalMs ?? REMINDER_LEASE_RENEWAL_INTERVAL_MS);
  const leaseDurationMs = Math.max(100, options.leaseDurationMs ?? REMINDER_LEASE_DURATION_MS);
  const startedWallMs = Date.now();
  const anchorMs = options.anchorNow ? options.anchorNow.getTime() : startedWallMs;

  let stopped = false;
  let renewing = false;
  let leaseLost = false;
  let renewalCount = 0;

  const tick = async () => {
    if (stopped || renewing) return;
    const targets = getTargets();
    if (targets.length === 0) return;

    renewing = true;
    try {
      const elapsedMs = Math.max(0, Date.now() - startedWallMs);
      const effectiveNow = new Date(anchorMs + elapsedMs);
      for (const target of targets) {
        if (stopped) break;
        try {
          const ok = await store.renewReminderLease(
            target.clinicId,
            target.reminderId,
            target.workerId,
            effectiveNow,
            leaseDurationMs
          );
          if (ok) {
            renewalCount += 1;
          } else {
            leaseLost = true;
          }
        } catch {
          // Isolate transient per-target renewal errors so subsequent queued targets in the
          // same batch still receive their heartbeat on this tick.
        }
      }
    } finally {
      renewing = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  if (typeof timer === 'object' && typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
    isLeaseLost() {
      return leaseLost;
    },
    getRenewalCount() {
      return renewalCount;
    },
  };
}

export async function scheduleVaccinationReminders(
  store: ClinicStore,
  clinicId: string,
  vaccinationId: string,
  options: { now?: Date } = {}
): Promise<number> {
  const vac = await store.getVaccinationById(clinicId, vaccinationId);
  if (!vac) return 0;

  await store.cancelPendingRemindersForTarget(clinicId, { vaccinationId: vac.id });

  const config = await store.getSmsConfig(clinicId);
  if (!config.enable_vaccination_reminders) return 0;

  const owner = await store.getOwnerById(clinicId, vac.ownerId);
  if (!owner || owner.archivedAt || owner.smsConsent === false) return 0;

  const intervals = config.vaccination_intervals
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 365);

  const uniqueDays = Array.from(new Set(intervals.length > 0 ? intervals : [7, 3, 1]));
  const dueAnchor = new Date(`${vac.nextDueDate}T08:00:00+01:00`);
  if (Number.isNaN(dueAnchor.getTime())) return 0;

  const now = options.now || new Date();
  const nowMs = now.getTime();

  const remindersToInsert = uniqueDays
    .map((daysBefore) => {
      const targetDate = new Date(dueAnchor.getTime() - daysBefore * 86_400_000);
      const clamped = clampToSendingWindow(
        targetDate,
        config.sending_start_hour,
        config.sending_end_hour,
        config.timezone
      );
      if (clamped.getTime() < nowMs) {
        return null;
      }
      return {
        id: generateId('rem'),
        ownerId: vac.ownerId,
        animalId: vac.animalId,
        vaccinationId: vac.id,
        reminderType: `VACCINATION_${daysBefore}D`,
        scheduledAt: clamped.toISOString(),
        idempotencyKey: `vac-${vac.id}-${daysBefore}d-${vac.nextDueDate}`,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (remindersToInsert.length === 0) {
    return 0;
  }

  return store.scheduleReminders(clinicId, remindersToInsert);
}

export async function syncAppointmentReminders(
  store: ClinicStore,
  clinicId: string,
  appointmentId: string
): Promise<number> {
  const apt = await store.getAppointmentById(clinicId, appointmentId);
  await store.cancelPendingRemindersForTarget(clinicId, { appointmentId });

  if (!apt) return 0;
  if (apt.status === 'Annulé' || apt.status === 'Terminé' || apt.status === 'Manqué') {
    return 0;
  }

  const config = await store.getSmsConfig(clinicId);
  if (!config.enable_appointment_reminders) return 0;

  const owner = await store.getOwnerById(clinicId, apt.clientId);
  if (!owner || owner.archivedAt || owner.smsConsent === false) return 0;

  const aptDate = new Date(`${apt.date}T${apt.startTime}:00+01:00`);
  if (Number.isNaN(aptDate.getTime())) return 0;

  const leadHours = Math.max(1, config.appointment_interval_hours || 24);
  const target = new Date(aptDate.getTime() - leadHours * 3600_000);
  const clamped = clampToSendingWindow(
    target,
    config.sending_start_hour,
    config.sending_end_hour,
    config.timezone
  );

  return store.scheduleReminders(clinicId, [
    {
      id: generateId('rem'),
      ownerId: apt.clientId,
      animalId: apt.patientId,
      appointmentId: apt.id,
      reminderType: `APPOINTMENT_${leadHours}H`,
      scheduledAt: clamped.toISOString(),
      idempotencyKey: `apt-${apt.id}-${apt.date}-${apt.startTime}-${leadHours}h`,
    },
  ]);
}

export interface DispatchReminderResult {
  reminderId: string;
  outcome: 'sent' | 'deferred' | 'failed' | 'cancelled';
  status: string;
  isSimulated: boolean;
  message?: string;
  log?: SmsLog;
  reason?: string;
  leaseLost?: boolean;
}

export async function dispatchSingleReminder(
  store: ClinicStore,
  job: ClaimedReminder,
  options: {
    now?: Date;
    customMessage?: string;
    retryableOnFailure?: boolean;
    config?: SmsConfig;
    leaseRenewalIntervalMs?: number;
    leaseDurationMs?: number;
  } = {}
): Promise<DispatchReminderResult> {
  const startedWallMs = Date.now();
  const baseNow = options.now || new Date(startedWallMs);
  const anchorMs = baseNow.getTime();
  const currentNow = () => new Date(anchorMs + Math.max(0, Date.now() - startedWallMs));
  const expectedWorkerId = job.worker_id || undefined;
  const config = options.config || (await store.getSmsConfig(job.clinic_id));

  if (!job.sms_consent) {
    await store.updateReminderDispatchState(job.clinic_id, job.id, {
      status: 'Cancelled',
      lockedAt: null,
      leaseExpiresAt: null,
      workerId: null,
      expectedWorkerId,
      lastError: 'Consentement SMS désactivé pour ce propriétaire',
    });
    return {
      reminderId: job.id,
      outcome: 'cancelled',
      status: 'Cancelled',
      isSimulated: false,
      reason: 'Consentement SMS désactivé pour ce propriétaire',
    };
  }

  const phoneInfo = validateAlgerianSmsPhone(job.phone_normalized || job.owner_phone || '');
  if (!phoneInfo.isValid) {
    await store.updateReminderDispatchState(job.clinic_id, job.id, {
      status: 'Failed',
      attempts: (job.attempts || 0) + 1,
      lockedAt: null,
      leaseExpiresAt: null,
      workerId: null,
      expectedWorkerId,
      failureType: 'PERMANENT',
      lastError: phoneInfo.error || 'Numéro invalide pour SMS',
    });
    return {
      reminderId: job.id,
      outcome: 'failed',
      status: 'Failed',
      isSimulated: false,
      reason: phoneInfo.error || 'Numéro mobile algérien invalide pour SMS',
    };
  }

  const heartbeat = expectedWorkerId
    ? startReminderLeaseHeartbeat(
        store,
        () => [{ clinicId: job.clinic_id, reminderId: job.id, workerId: expectedWorkerId }],
        {
          anchorNow: baseNow,
          intervalMs: options.leaseRenewalIntervalMs,
          leaseDurationMs: options.leaseDurationMs,
        }
      )
    : null;

  try {
    const [templates, clinic] = await Promise.all([
      store.listSmsTemplates(job.clinic_id),
      store.getClinicById(job.clinic_id),
    ]);

    // Re-check live owner consent, archival, phone eligibility, and animal ownership
    // immediately before contacting the SMS provider so concurrent changes take effect.
    const [liveOwner, liveAnimal] = await Promise.all([
      job.owner_id ? store.getOwnerById(job.clinic_id, job.owner_id) : Promise.resolve(null),
      job.animal_id ? store.getAnimalById(job.clinic_id, job.animal_id) : Promise.resolve(null),
    ]);

    if (!liveOwner || liveOwner.archivedAt || liveOwner.smsConsent === false) {
      const reason = !liveOwner
        ? 'Propriétaire introuvable dans ce cabinet'
        : liveOwner.archivedAt
        ? 'Propriétaire archivé — envoi SMS annulé'
        : 'Consentement SMS désactivé pour ce propriétaire';
      await store.updateReminderDispatchState(job.clinic_id, job.id, {
        status: 'Cancelled',
        lockedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        expectedWorkerId,
        lastError: reason,
      });
      return {
        reminderId: job.id,
        outcome: 'cancelled',
        status: 'Cancelled',
        isSimulated: false,
        reason,
      };
    }

    if (liveAnimal && liveAnimal.archivedAt) {
      const reason = 'Patient archivé — envoi SMS annulé';
      await store.updateReminderDispatchState(job.clinic_id, job.id, {
        status: 'Cancelled',
        lockedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        expectedWorkerId,
        lastError: reason,
      });
      return {
        reminderId: job.id,
        outcome: 'cancelled',
        status: 'Cancelled',
        isSimulated: false,
        reason,
      };
    }

    if (liveAnimal && liveAnimal.ownerId !== liveOwner.id) {
      const reason = 'Propriétaire de l’animal modifié avant l’envoi — rappel annulé';
      await store.updateReminderDispatchState(job.clinic_id, job.id, {
        status: 'Cancelled',
        lockedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        expectedWorkerId,
        lastError: reason,
      });
      return {
        reminderId: job.id,
        outcome: 'cancelled',
        status: 'Cancelled',
        isSimulated: false,
        reason,
      };
    }

    const livePhoneInfo = validateAlgerianSmsPhone(
      liveOwner.phoneNormalized || liveOwner.phone || job.phone_normalized || job.owner_phone || ''
    );
    if (!livePhoneInfo.isValid) {
      const reason = livePhoneInfo.error || 'Numéro mobile algérien invalide pour SMS';
      await store.updateReminderDispatchState(job.clinic_id, job.id, {
        status: 'Failed',
        attempts: (job.attempts || 0) + 1,
        lockedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        expectedWorkerId,
        failureType: 'PERMANENT',
        lastError: reason,
      });
      return {
        reminderId: job.id,
        outcome: 'failed',
        status: 'Failed',
        isSimulated: false,
        reason,
      };
    }

    const resolvedOwnerName = liveOwner.name || job.owner_name || 'Client';
    const resolvedAnimalName = liveAnimal?.name || job.animal_name || null;
    const enrichedJob: ClaimedReminder = {
      ...job,
      owner_name: resolvedOwnerName,
      owner_phone: liveOwner.phone || job.owner_phone,
      phone_normalized: livePhoneInfo.e164,
      preferred_language: liveOwner.preferredLanguage || job.preferred_language || 'fr',
      sms_consent: true,
      animal_name: resolvedAnimalName || undefined,
    };

    const message =
      options.customMessage && options.customMessage.trim().length >= 3
        ? options.customMessage.trim()
        : renderReminderMessage(enrichedJob, templates, clinic);

    const seg = analyzeSMSContent(message);
    const provider = resolveSmsProvider(config);
    const attempts = (job.attempts || 0) + 1;
    const providerIdempotencyKey = buildProviderSmsIdempotencyKey(job);

    let dispatch;
    try {
      dispatch = await provider.sendSms({
        toE164: livePhoneInfo.e164,
        senderId: 'MyVet',
        message,
        recipientName: resolvedOwnerName,
        category: job.reminder_type,
        idempotencyKey: providerIdempotencyKey,
        metadata: {
          reminderId: job.id,
          clinicId: job.clinic_id,
          ownerId: liveOwner.id,
          animalId: liveAnimal?.id || job.animal_id || '',
          reminderIdempotencyKey: job.idempotency_key,
          providerIdempotencyKey,
        },
      });
    } catch (providerErr: any) {
      throw new PostDispatchPersistenceError(
        providerErr?.message || 'Erreur inattendue lors de l’appel à la passerelle SMS',
        {
          providerCallStarted: true,
          providerAccepted: false,
          cause: providerErr,
        }
      );
    }

    const completedAt = currentNow();
    const persistLogSafely = async (): Promise<SmsLog | undefined> => {
      try {
        return await store.createSmsLog(job.clinic_id, {
          reminder_id: job.id,
          owner_id: liveOwner.id,
          animal_id: liveAnimal?.id || job.animal_id || null,
          recipient_name: resolvedOwnerName,
          recipient_phone: livePhoneInfo.e164,
          animal_name: resolvedAnimalName,
          category: job.reminder_type,
          message_content: message,
          encoding: seg.encoding,
          segment_count: seg.segmentCount,
          status: dispatch.status,
          is_simulated: dispatch.isSimulated,
          provider_name: dispatch.providerName,
          provider_message_id: dispatch.providerMessageId,
          provider_response: JSON.stringify(dispatch.rawResponse),
        });
      } catch (logErr: any) {
        console.warn('[ReminderEngine] Failed to write sms_log after reminder state persistence:', logErr?.message);
        return undefined;
      }
    };

    if (dispatch.success) {
      let stateUpdated = false;
      try {
        stateUpdated = await store.updateReminderDispatchState(job.clinic_id, job.id, {
          status: dispatch.status,
          attempts,
          lockedAt: null,
          leaseExpiresAt: null,
          workerId: null,
          expectedWorkerId,
          providerId: dispatch.providerName,
          providerMessageId: dispatch.providerMessageId,
          isSimulated: dispatch.isSimulated,
          lastError: null,
          sentAt: completedAt.toISOString(),
          deliveredAt: dispatch.status === 'Delivered' ? completedAt.toISOString() : null,
        });
      } catch (stateErr: any) {
        await persistLogSafely();
        throw new PostDispatchPersistenceError(
          stateErr?.message || 'SMS accepté par le fournisseur mais échec de mise à jour du rappel',
          {
            providerCallStarted: true,
            providerAccepted: true,
            dispatchStatus: dispatch.status,
            providerName: dispatch.providerName,
            providerMessageId: dispatch.providerMessageId,
            isSimulated: dispatch.isSimulated,
            cause: stateErr,
          }
        );
      }

      const log = await persistLogSafely();
      return {
        reminderId: job.id,
        outcome: 'sent',
        status: dispatch.status,
        isSimulated: dispatch.isSimulated,
        message,
        log,
        ...(expectedWorkerId && !stateUpdated ? { leaseLost: true } : {}),
      };
    }

    if (options.retryableOnFailure && dispatch.failureType === 'RETRYABLE_TEMPORARY' && attempts < MAX_ATTEMPTS) {
      const backoffMs = attempts * 5 * 60_000;
      let stateUpdated = false;
      try {
        stateUpdated = await store.updateReminderDispatchState(job.clinic_id, job.id, {
          status: 'Scheduled',
          attempts,
          scheduledAt: new Date(completedAt.getTime() + backoffMs).toISOString(),
          lockedAt: null,
          leaseExpiresAt: null,
          workerId: null,
          expectedWorkerId,
          failureType: 'RETRYABLE_TEMPORARY',
          isAmbiguous: Boolean(dispatch.isAmbiguous),
          lastError: dispatch.errorMessage || 'Erreur temporaire passerelle',
        });
      } catch (stateErr: any) {
        await persistLogSafely();
        throw new PostDispatchPersistenceError(
          stateErr?.message || 'Échec de reprogrammation du rappel après réponse passerelle',
          {
            providerCallStarted: true,
            providerAccepted: false,
            cause: stateErr,
          }
        );
      }

      const log = await persistLogSafely();
      return {
        reminderId: job.id,
        outcome: 'deferred',
        status: 'RetryScheduled',
        isSimulated: dispatch.isSimulated,
        message,
        log,
        reason: dispatch.errorMessage,
        ...(expectedWorkerId && !stateUpdated ? { leaseLost: true } : {}),
      };
    }

    let stateUpdated = false;
    try {
      stateUpdated = await store.updateReminderDispatchState(job.clinic_id, job.id, {
        status: 'Failed',
        attempts,
        lockedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        expectedWorkerId,
        providerId: dispatch.providerName,
        providerMessageId: dispatch.providerMessageId,
        isSimulated: dispatch.isSimulated,
        failureType: attempts >= MAX_ATTEMPTS ? 'MAX_ATTEMPTS' : dispatch.failureType || 'PERMANENT',
        isAmbiguous: Boolean(dispatch.isAmbiguous),
        lastError: dispatch.errorMessage || 'Échec d’envoi SMS',
      });
    } catch (stateErr: any) {
      await persistLogSafely();
      throw new PostDispatchPersistenceError(
        stateErr?.message || 'Échec de mise à jour du statut Failed après réponse passerelle',
        {
          providerCallStarted: true,
          providerAccepted: false,
          cause: stateErr,
        }
      );
    }

    const log = await persistLogSafely();
    return {
      reminderId: job.id,
      outcome: 'failed',
      status: 'Failed',
      isSimulated: dispatch.isSimulated,
      message,
      log,
      reason: dispatch.errorMessage || 'Échec d’envoi SMS',
      ...(expectedWorkerId && !stateUpdated ? { leaseLost: true } : {}),
    };
  } finally {
    heartbeat?.stop();
  }
}

export interface ProcessRemindersResult {
  workerId: string;
  claimed: number;
  processed: number;
  sent: number;
  deferred: number;
  failed: number;
  cancelled: number;
  details: Array<{ reminderId: string; status: string; reason?: string }>;
}

export async function processDueReminders(
  store: ClinicStore,
  options: {
    clinicId?: string;
    limit?: number;
    now?: Date;
    bypassWindow?: boolean;
    leaseRenewalIntervalMs?: number;
    leaseDurationMs?: number;
  } = {}
): Promise<ProcessRemindersResult> {
  const startedWallMs = Date.now();
  const baseNow = options.now || new Date(startedWallMs);
  const anchorMs = baseNow.getTime();
  const currentNow = () => new Date(anchorMs + Math.max(0, Date.now() - startedWallMs));
  const workerId = `worker-${generateId('w')}`;
  const limit = options.limit ?? 50;

  const claimed = await store.claimDueReminders(workerId, limit, baseNow, options.clinicId);
  const result: ProcessRemindersResult = {
    workerId,
    claimed: claimed.length,
    processed: 0,
    sent: 0,
    deferred: 0,
    failed: 0,
    cancelled: 0,
    details: [],
  };

  const pendingTargets = new Map<string, LeaseHeartbeatTarget>(
    claimed.map((job) => [job.id, { clinicId: job.clinic_id, reminderId: job.id, workerId }])
  );
  const batchHeartbeat =
    claimed.length > 1
      ? startReminderLeaseHeartbeat(store, () => Array.from(pendingTargets.values()), {
          anchorNow: baseNow,
          intervalMs: options.leaseRenewalIntervalMs,
          leaseDurationMs: options.leaseDurationMs,
        })
      : null;

  try {
    for (const job of claimed) {
      pendingTargets.delete(job.id);
      const jobNow = currentNow();
      const stillOwned = await store.renewReminderLease(
        job.clinic_id,
        job.id,
        workerId,
        jobNow,
        options.leaseDurationMs ?? REMINDER_LEASE_DURATION_MS
      );
      if (!stillOwned) {
        result.details.push({
          reminderId: job.id,
          status: 'Skipped',
          reason: 'Lease lost before dispatch',
        });
        continue;
      }

      result.processed++;
      const config = await store.getSmsConfig(job.clinic_id);

      // 1. Respect owner consent before sending window check
      if (!job.sms_consent) {
        const cancelledRes = await dispatchSingleReminder(store, job, {
          now: jobNow,
          config,
          leaseRenewalIntervalMs: options.leaseRenewalIntervalMs,
          leaseDurationMs: options.leaseDurationMs,
        });
        result.cancelled++;
        result.details.push({
          reminderId: job.id,
          status: cancelledRes.status,
          reason: 'No SMS consent',
        });
        continue;
      }

      // 2. Enforce Africa/Algiers legal sending window
      if (
        !options.bypassWindow &&
        !isWithinSendingWindow(jobNow, config.sending_start_hour, config.sending_end_hour, config.timezone)
      ) {
        const nextWindow = clampToSendingWindow(
          jobNow,
          config.sending_start_hour,
          config.sending_end_hour,
          config.timezone
        );
        await store.updateReminderDispatchState(job.clinic_id, job.id, {
          status: 'Scheduled',
          scheduledAt: nextWindow.toISOString(),
          lockedAt: null,
          leaseExpiresAt: null,
          workerId: null,
          expectedWorkerId: workerId,
        });
        result.deferred++;
        result.details.push({
          reminderId: job.id,
          status: 'Deferred',
          reason: `Outside sending window (${config.sending_start_hour}h-${config.sending_end_hour}h ${config.timezone})`,
        });
        continue;
      }

      try {
        const dispatched = await dispatchSingleReminder(store, job, {
          now: jobNow,
          retryableOnFailure: true,
          config,
          leaseRenewalIntervalMs: options.leaseRenewalIntervalMs,
          leaseDurationMs: options.leaseDurationMs,
        });

        if (dispatched.outcome === 'sent') result.sent++;
        else if (dispatched.outcome === 'deferred') result.deferred++;
        else if (dispatched.outcome === 'cancelled') result.cancelled++;
        else result.failed++;

        result.details.push({
          reminderId: job.id,
          status: dispatched.status,
          ...(dispatched.reason ? { reason: dispatched.reason } : {}),
        });
      } catch (err: any) {
        if (err instanceof PostDispatchPersistenceError && err.providerAccepted && err.dispatchStatus) {
          await store
            .updateReminderDispatchState(job.clinic_id, job.id, {
              status: err.dispatchStatus,
              attempts: (job.attempts || 0) + 1,
              lockedAt: null,
              leaseExpiresAt: null,
              workerId: null,
              expectedWorkerId: workerId,
              providerId: err.providerName ?? null,
              providerMessageId: err.providerMessageId ?? null,
              isSimulated: err.isSimulated,
              sentAt: currentNow().toISOString(),
            })
            .catch(() => {});
          result.sent++;
          result.details.push({
            reminderId: job.id,
            status: err.dispatchStatus,
            reason: err.message,
          });
        } else {
          const isAmbiguous = err instanceof PostDispatchPersistenceError && err.providerCallStarted;
          await store
            .updateReminderDispatchState(job.clinic_id, job.id, {
              status: isAmbiguous ? 'Unknown' : 'Failed',
              attempts: (job.attempts || 0) + 1,
              lockedAt: null,
              leaseExpiresAt: null,
              workerId: null,
              expectedWorkerId: workerId,
              failureType: isAmbiguous ? 'AMBIGUOUS_DISPATCH' : 'UNEXPECTED_ERROR',
              isAmbiguous,
              lastError: err?.message || 'Erreur inattendue lors du traitement du rappel',
            })
            .catch(() => {});
          result.failed++;
          result.details.push({
            reminderId: job.id,
            status: isAmbiguous ? 'Unknown' : 'Failed',
            reason: err?.message || 'Erreur inattendue lors du traitement du rappel',
          });
        }
      }
    }
  } finally {
    batchHeartbeat?.stop();
  }

  return result;
}
