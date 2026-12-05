/**
 * Algeria Phone Number Normalization & Validation Utility
 * Supports Algerian mobile & landline prefixes:
 * - Ooredoo (05xx)
 * - Mobilis (06xx)
 * - Djezzy (07xx)
 * - Fixe / Landline (02x, 03x, 04x)
 * Standardizes numbers to E.164 (+213...) format.
 */

export type AlgerianPhoneType = 'mobile' | 'landline' | 'unknown';

export interface PhoneValidationResult {
  isValid: boolean;
  isSmsEligible: boolean;
  phoneType: AlgerianPhoneType;
  raw: string;
  e164: string;
  national: string;
  operator: 'Ooredoo' | 'Mobilis' | 'Djezzy' | 'Fixe' | 'Inconnu';
  carrier: 'Ooredoo' | 'Mobilis' | 'Djezzy' | 'Fixe' | 'Inconnu';
  prefix: string;
  error?: string;
  smsError?: string;
  note?: string;
}

const LANDLINE_SMS_ERROR =
  'Les numéros fixes algériens (02/03/04) ne peuvent pas recevoir de SMS (numéro mobile 05, 06 ou 07 requis).';

export function normalizeAlgerianPhone(raw: string | null | undefined): PhoneValidationResult {
  if (!raw || !raw.trim()) {
    return {
      isValid: false,
      isSmsEligible: false,
      phoneType: 'unknown',
      raw: raw || '',
      e164: '',
      national: '',
      operator: 'Inconnu',
      carrier: 'Inconnu',
      prefix: '',
      error: 'Numéro de téléphone vide',
      smsError: 'Numéro de téléphone vide',
    };
  }

  const asciiRaw = raw
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

  let cleaned = asciiRaw.trim().replace(/[\s\-\.\(\)\\\/]/g, '');

  while (cleaned.startsWith('+213') || cleaned.startsWith('00213') || cleaned.startsWith('213')) {
    if (cleaned.startsWith('+213')) {
      cleaned = cleaned.substring(4);
    } else if (cleaned.startsWith('00213')) {
      cleaned = cleaned.substring(5);
    } else if (cleaned.startsWith('213') && cleaned.length > 9) {
      cleaned = cleaned.substring(3);
    } else {
      break;
    }
  }

  while (cleaned.startsWith('0') && cleaned.length > 9) {
    cleaned = cleaned.substring(1);
  }
  if (cleaned.startsWith('0') && (cleaned.length === 10 || (cleaned.length === 9 && /^0[234]/.test(cleaned)))) {
    cleaned = cleaned.substring(1);
  }

  const isShortLandline = /^[234]\d{7}$/.test(cleaned);
  if (!/^\d{9}$/.test(cleaned) && !isShortLandline) {
    const errMsg = !/^\d+$/.test(cleaned)
      ? 'Le numéro contient des caractères non numériques'
      : cleaned.length < 8
      ? `Numéro trop court (${cleaned.length} chiffres)`
      : `Numéro trop long (${cleaned.length} chiffres)`;
    return {
      isValid: false,
      isSmsEligible: false,
      phoneType: 'unknown',
      raw,
      e164: raw,
      national: raw,
      operator: 'Inconnu',
      carrier: 'Inconnu',
      prefix: cleaned.substring(0, 2),
      error: errMsg,
      smsError: errMsg,
    };
  }

  const firstDigit = cleaned.charAt(0);
  let operator: PhoneValidationResult['operator'] = 'Inconnu';
  let phoneType: AlgerianPhoneType = 'unknown';

  switch (firstDigit) {
    case '5':
      operator = 'Ooredoo';
      phoneType = 'mobile';
      break;
    case '6':
      operator = 'Mobilis';
      phoneType = 'mobile';
      break;
    case '7':
      operator = 'Djezzy';
      phoneType = 'mobile';
      break;
    case '2':
    case '3':
    case '4':
      operator = 'Fixe';
      phoneType = 'landline';
      break;
    default: {
      const errMsg =
        'Préfixe opérateur non attribué (mobiles : 05, 06 ou 07 ; fixes : 02, 03 ou 04)';
      return {
        isValid: false,
        isSmsEligible: false,
        phoneType: 'unknown',
        raw,
        e164: `+213${cleaned}`,
        national: `0${cleaned}`,
        operator: 'Inconnu',
        carrier: 'Inconnu',
        prefix: cleaned.substring(0, 2),
        error: errMsg,
        smsError: errMsg,
      };
    }
  }

  const isSmsEligible = phoneType === 'mobile';
  const e164 = `+213${cleaned}`;
  const national =
    cleaned.length === 8
      ? `0${cleaned.substring(0, 2)} ${cleaned.substring(2, 4)} ${cleaned.substring(4, 6)} ${cleaned.substring(6, 8)}`
      : `0${cleaned.substring(0, 3)} ${cleaned.substring(3, 5)} ${cleaned.substring(5, 7)} ${cleaned.substring(7, 9)}`;

  return {
    isValid: true,
    isSmsEligible,
    phoneType,
    raw,
    e164,
    national,
    operator,
    carrier: operator,
    prefix: `0${cleaned.substring(0, 2)}`,
    ...(isSmsEligible ? {} : { smsError: LANDLINE_SMS_ERROR }),
    note: isSmsEligible
      ? 'Opérateur identifié par préfixe historique (sans garantie de portabilité MNP active)'
      : 'Numéro fixe algérien valide pour contact (non éligible à la réception de SMS)',
  };
}

/**
 * Validates a general Algerian contact phone number (accepts valid mobile 05/06/07 and landline 02/03/04).
 */
export function validateAlgerianContactPhone(
  raw: string | null | undefined
): PhoneValidationResult {
  return normalizeAlgerianPhone(raw);
}

/**
 * Validates an Algerian SMS destination phone number (requires valid mobile 05/06/07; rejects landlines 02/03/04).
 */
export function validateAlgerianSmsPhone(
  raw: string | null | undefined
): PhoneValidationResult {
  const parsed = normalizeAlgerianPhone(raw);
  if (!parsed.isValid) {
    return parsed;
  }
  if (!parsed.isSmsEligible) {
    return {
      ...parsed,
      isValid: false,
      error: parsed.smsError || LANDLINE_SMS_ERROR,
    };
  }
  return parsed;
}
