import crypto from 'node:crypto';
import type { InvoiceStatus, PaymentMethod } from '../../shared/types/domain.ts';
import { centimesToDzd, dzdToCentimes, sumCentimes } from '../../shared/utils/money.ts';

export type LegacyMedicalRecordType =
  | 'consultation'
  | 'vital'
  | 'note'
  | 'document'
  | 'treatment'
  | 'reminder'
  | 'communication';

export interface NormalizedLegacyMedicalRecord {
  id: string;
  animalId: string;
  recordType: LegacyMedicalRecordType;
  recordedAt: string;
  author: string;
  title: string;
  payload: Record<string, unknown>;
}

export interface NormalizedLegacyVaccination {
  id: string;
  animalId: string;
  ownerId: string;
  vaccineName: string;
  administeredDate: string;
  nextDueDate: string;
  lotNumber: string;
  veterinarian: string;
  notes: string;
  status: 'Effectué' | 'À planifier' | 'En retard';
}

export interface NormalizedLegacyInvoiceItem {
  id: string;
  description: string;
  quantity: number;
  unitPriceCentimes: number;
  lineTotalCentimes: number;
  unitPriceDzd: number;
  lineTotalDzd: number;
}

export interface NormalizedLegacyInvoice {
  id: string;
  number: string;
  ownerId: string | null;
  clientName: string;
  animalId: string | null;
  patientName: string;
  issueDate: string;
  status: InvoiceStatus;
  paymentMethod: PaymentMethod;
  notes: string;
  subtotalCentimes: number;
  taxCentimes: number;
  totalCentimes: number;
  paidCentimes: number;
  items: NormalizedLegacyInvoiceItem[];
}

export function normalizeVaccineKey(vaccineName: string): string {
  return String(vaccineName || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function computeMigrationBatchHash(payload: any): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        clients: payload.clients || [],
        patients: payload.patients || [],
        appointments: payload.appointments || [],
        tasks: payload.tasks || [],
        stocks: payload.stocks || [],
        vaccinations: payload.vaccinations || [],
        consultations: payload.consultations || [],
        vitals: payload.vitals || [],
        notes: payload.notes || [],
        documents: payload.documents || [],
        treatments: payload.treatments || [],
        reminders: payload.reminders || [],
        communications: payload.communications || [],
        invoices: payload.invoices || [],
      })
    )
    .digest('hex');
}

export function normalizeLegacyIsoDate(raw: unknown, fallback = ''): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  const fr = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (fr) return `${fr[3]}-${fr[2]}-${fr[1]}`;
  return fallback;
}

const MEDICAL_ARRAY_MAP: ReadonlyArray<{
  key: string;
  recordType: LegacyMedicalRecordType;
}> = [
  { key: 'consultations', recordType: 'consultation' },
  { key: 'vitals', recordType: 'vital' },
  { key: 'notes', recordType: 'note' },
  { key: 'documents', recordType: 'document' },
  { key: 'treatments', recordType: 'treatment' },
  { key: 'reminders', recordType: 'reminder' },
  { key: 'communications', recordType: 'communication' },
];

export function extractLegacyMedicalRecords(payload: any): NormalizedLegacyMedicalRecord[] {
  const out: NormalizedLegacyMedicalRecord[] = [];
  for (const { key, recordType } of MEDICAL_ARRAY_MAP) {
    const arr = Array.isArray(payload?.[key]) ? payload[key] : [];
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '').trim();
      const animalId = String(raw.animalId || raw.patientId || '').trim();
      const recordedAt = String(
        raw.recordedAt || raw.date || raw.uploadDate || raw.startDate || ''
      ).trim();
      const author = String(raw.author || raw.veterinarian || '').trim();
      const title = String(
        raw.title || raw.name || raw.type || raw.channel || recordType
      ).trim();

      const {
        id: _id,
        clinicId: _clinicId,
        animalId: _animalId,
        patientId: _patientId,
        recordType: _recordType,
        ...rest
      } = raw as Record<string, unknown>;

      const nestedPayload =
        rest.payload && typeof rest.payload === 'object' && !Array.isArray(rest.payload)
          ? { ...(rest.payload as Record<string, unknown>) }
          : rest;

      out.push({
        id,
        animalId,
        recordType,
        recordedAt: recordedAt || '—',
        author,
        title: title.slice(0, 255),
        payload: nestedPayload,
      });
    }
  }
  return out;
}

const ALLOWED_VACCINATION_STATUSES = new Set(['Effectué', 'À planifier', 'En retard']);

export function normalizeLegacyVaccination(raw: any): NormalizedLegacyVaccination | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const animalId = String(raw.animalId || raw.patientId || '').trim();
  const ownerId = String(raw.ownerId || raw.clientId || '').trim();
  const vaccineName = String(raw.vaccineName || raw.vaccine_name || raw.name || '').trim();
  const administeredDate = normalizeLegacyIsoDate(
    raw.administeredDate || raw.administered_date || raw.date,
    ''
  );
  const nextDueDate = normalizeLegacyIsoDate(
    raw.nextDueDate || raw.next_due_date || raw.dueDate || raw.reminderDate,
    ''
  );
  if (!id || !animalId || !vaccineName || !administeredDate || !nextDueDate) {
    return null;
  }
  const rawStatus = String(raw.status || 'Effectué');
  const status = (
    ALLOWED_VACCINATION_STATUSES.has(rawStatus) ? rawStatus : 'Effectué'
  ) as NormalizedLegacyVaccination['status'];

  return {
    id,
    animalId,
    ownerId,
    vaccineName: vaccineName.slice(0, 255),
    administeredDate,
    nextDueDate,
    lotNumber: String(raw.lotNumber || raw.lot_number || '').trim().slice(0, 128),
    veterinarian: String(raw.veterinarian || 'Dr. Martin').trim().slice(0, 128) || 'Dr. Martin',
    notes: String(raw.notes || '').trim(),
    status,
  };
}

const ALLOWED_INVOICE_STATUSES = new Set<InvoiceStatus>([
  'Payée',
  'Partielle',
  'En attente',
  'Devis',
  'Annulée',
]);

const ALLOWED_PAYMENT_METHODS = new Set<PaymentMethod>([
  'Espèces',
  'Carte Bancaire',
  'Chèque / Virement',
]);

export function safeCentimes(val: unknown): number {
  if (val === undefined || val === null || val === '') return 0;
  try {
    return Math.max(0, dzdToCentimes(val as number | string));
  } catch {
    return 0;
  }
}

export function normalizeLegacyInvoice(
  raw: any,
  fallbackDate: string
): NormalizedLegacyInvoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!id) return null;

  const number = String(raw.number || raw.invoiceNumber || raw.invoice_number || `FAC-MIG-${id}`)
    .trim()
    .slice(0, 64);
  if (!number) return null;

  const issueDate = normalizeLegacyIsoDate(
    raw.issueDate || raw.issue_date || raw.date,
    fallbackDate
  );

  const rawStatus = String(raw.status || 'En attente') as InvoiceStatus;
  const status: InvoiceStatus = ALLOWED_INVOICE_STATUSES.has(rawStatus)
    ? rawStatus
    : 'En attente';

  const rawMethod = String(raw.paymentMethod || raw.payment_method || 'Espèces') as PaymentMethod;
  const paymentMethod: PaymentMethod = ALLOWED_PAYMENT_METHODS.has(rawMethod)
    ? rawMethod
    : 'Espèces';

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: NormalizedLegacyInvoiceItem[] = rawItems
    .filter((it: any) => it && typeof it === 'object')
    .map((it: any, idx: number) => {
      const qtyRaw = Number(it.quantity ?? 1);
      const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
      const unitPriceCentimes = safeCentimes(it.unitPriceDzd ?? it.unitPrice ?? it.price ?? 0);
      const lineTotalCentimes =
        it.lineTotalDzd !== undefined
          ? safeCentimes(it.lineTotalDzd)
          : Math.round(unitPriceCentimes * quantity);
      const itemId = String(it.id || `invi-${id}-${idx + 1}`).trim().slice(0, 64);
      return {
        id: itemId,
        description: String(it.description || 'Prestation vétérinaire').trim().slice(0, 255) || 'Prestation vétérinaire',
        quantity,
        unitPriceCentimes,
        lineTotalCentimes,
        unitPriceDzd: centimesToDzd(unitPriceCentimes),
        lineTotalDzd: centimesToDzd(lineTotalCentimes),
      };
    });

  const computedSubtotal = items.length > 0 ? sumCentimes(items.map((i) => i.lineTotalCentimes)) : 0;
  const explicitAmountCentimes = safeCentimes(raw.amountDzd ?? raw.amount ?? raw.totalDzd);
  const subtotalCentimes =
    raw.subtotalDzd !== undefined
      ? safeCentimes(raw.subtotalDzd)
      : items.length > 0
      ? computedSubtotal
      : explicitAmountCentimes;
  const taxCentimes = raw.taxDzd !== undefined ? safeCentimes(raw.taxDzd) : 0;
  const totalCentimes =
    raw.amountDzd !== undefined || raw.amount !== undefined || raw.totalDzd !== undefined
      ? explicitAmountCentimes
      : subtotalCentimes + taxCentimes;

  const rawPaidCentimes =
    raw.paidDzd !== undefined
      ? safeCentimes(raw.paidDzd)
      : status === 'Payée'
      ? totalCentimes
      : 0;
  const paidCentimes = Math.min(totalCentimes, Math.max(0, rawPaidCentimes));

  const ownerIdRaw = String(raw.ownerId || raw.clientId || '').trim();
  const animalIdRaw = String(raw.animalId || raw.patientId || '').trim();

  return {
    id,
    number,
    ownerId: ownerIdRaw ? ownerIdRaw.slice(0, 64) : null,
    clientName: String(raw.clientName || raw.ownerName || 'Client').trim().slice(0, 255) || 'Client',
    animalId: animalIdRaw ? animalIdRaw.slice(0, 64) : null,
    patientName: String(raw.patientName || raw.animalName || 'Patient').trim().slice(0, 255) || 'Patient',
    issueDate,
    status,
    paymentMethod,
    notes: String(raw.notes || 'Importé depuis localStorage').trim(),
    subtotalCentimes,
    taxCentimes,
    totalCentimes,
    paidCentimes,
    items,
  };
}
