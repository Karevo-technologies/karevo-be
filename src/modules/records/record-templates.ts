import { ShareCategory } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';

/**
 * Built-in record templates (docs/DECISIONS.md, D-40). An organisation picks
 * one, fills its fields, and the patient sees a formatted document. The filled
 * fields are stored with their labels, so a record reads the same even if its
 * template changes later.
 */

export type TemplateFieldKind = 'text' | 'longtext' | 'date' | 'choice';

export interface TemplateField {
  key: string;
  label: string;
  kind: TemplateFieldKind;
  /** Heading the field is grouped under */
  section: string;
  required?: boolean;
  /** For `choice` */
  options?: string[];
  /** Example or guidance shown under the field */
  hint?: string;
}

export interface RecordTemplate {
  /** Only on templates an organisation built itself (D-41) */
  id?: string;
  key: string;
  name: string;
  description: string;
  /** Stored as the record's type, which the patient app uses for its icon */
  type: string;
  category: ShareCategory;
  fields: TemplateField[];
}

/** One filled field, as stored (encrypted) and as shown. */
export interface RecordFieldValue {
  key: string;
  label: string;
  section: string;
  value: string;
}

const MAX_TEXT = 200;
const MAX_LONGTEXT = 4_000;
/** The rendered text copy of a record must still fit the details column's limit. */
const MAX_RENDERED = 10_000;

const f = (
  section: string,
  key: string,
  label: string,
  kind: TemplateFieldKind,
  extra: Partial<Pick<TemplateField, 'required' | 'options' | 'hint'>> = {},
): TemplateField => ({ key, label, kind, section, ...extra });

export const RECORD_TEMPLATES: RecordTemplate[] = [
  {
    key: 'medical_record',
    name: 'Medical record',
    description: 'A consultation or admission: complaint, findings, diagnosis and plan.',
    type: 'Medical Record',
    category: 'clinical',
    fields: [
      f('Visit', 'visit_type', 'Type of visit', 'choice', { required: true, options: ['Outpatient', 'Inpatient', 'Emergency', 'Follow-up', 'Telemedicine'] }),
      f('Visit', 'clinician', 'Attending clinician', 'text', { required: true }),
      f('Visit', 'department', 'Department or clinic', 'text'),
      f('Assessment', 'complaint', 'Presenting complaint', 'longtext', { required: true }),
      f('Assessment', 'history', 'History', 'longtext'),
      f('Assessment', 'vitals', 'Vital signs', 'text', { hint: 'e.g. BP 120/80 mmHg, pulse 72, temp 36.8 °C' }),
      f('Assessment', 'examination', 'Examination findings', 'longtext'),
      f('Assessment', 'diagnosis', 'Diagnosis', 'longtext', { required: true }),
      f('Plan', 'treatment', 'Treatment given', 'longtext'),
      f('Plan', 'medications', 'Medications', 'longtext'),
      f('Plan', 'follow_up', 'Follow-up', 'text'),
    ],
  },
  {
    key: 'general_checkup',
    name: 'General check-up',
    description: 'Routine health check: measurements, findings and the outcome.',
    type: 'General Check-up',
    category: 'clinical',
    fields: [
      f('Measurements', 'height', 'Height (cm)', 'text'),
      f('Measurements', 'weight', 'Weight (kg)', 'text'),
      f('Measurements', 'bmi', 'BMI', 'text'),
      f('Measurements', 'blood_pressure', 'Blood pressure (mmHg)', 'text', { required: true }),
      f('Measurements', 'pulse', 'Pulse (beats per minute)', 'text'),
      f('Measurements', 'temperature', 'Temperature (°C)', 'text'),
      f('Measurements', 'vision', 'Vision', 'text'),
      f('Findings', 'general', 'General appearance', 'longtext'),
      f('Findings', 'heart_lungs', 'Heart and lungs', 'longtext'),
      f('Findings', 'abdomen', 'Abdomen', 'longtext'),
      f('Findings', 'other', 'Other findings', 'longtext'),
      f('Outcome', 'overall', 'Overall', 'choice', { required: true, options: ['Healthy', 'Healthy, minor findings', 'Needs follow-up', 'Referred to a specialist'] }),
      f('Outcome', 'recommendations', 'Recommendations', 'longtext'),
      f('Outcome', 'next_checkup', 'Next check-up', 'date'),
      f('Outcome', 'examined_by', 'Examined by', 'text', { required: true }),
    ],
  },
  {
    key: 'certificate',
    name: 'Medical certificate',
    description: 'Fitness to work, school or travel, or sick leave.',
    type: 'Medical Certificate',
    category: 'certificates',
    fields: [
      f('Certificate', 'certificate_type', 'Certificate for', 'choice', { required: true, options: ['Fitness to work', 'Fitness for school', 'Sick leave', 'Fitness to travel', 'Fitness for sports', 'Other'] }),
      f('Certificate', 'purpose', 'Issued to (employer, school or purpose)', 'text', { required: true }),
      f('Certificate', 'statement', 'Statement', 'longtext', { required: true, hint: 'e.g. I examined the patient on this date and found them medically fit to resume work.' }),
      f('Certificate', 'restrictions', 'Restrictions or conditions', 'longtext'),
      f('Validity', 'valid_from', 'Valid from', 'date'),
      f('Validity', 'valid_until', 'Valid until', 'date'),
      f('Signed by', 'doctor', 'Examining doctor', 'text', { required: true }),
      f('Signed by', 'registration', 'MDCN registration number', 'text'),
    ],
  },
  {
    key: 'record_release',
    name: 'Record release form',
    description: 'Who the patient’s records were released to, which ones, and on whose authority.',
    type: 'Record Release Form',
    category: 'clinical',
    fields: [
      f('Release', 'released_to', 'Released to (person or organisation)', 'text', { required: true }),
      f('Release', 'recipient_contact', 'Their address or contact', 'text'),
      f('Release', 'purpose', 'Purpose', 'choice', { required: true, options: ['Continuing care', 'Insurance claim', 'Legal', 'Employment', 'Patient’s own request', 'Other'] }),
      f('Release', 'records', 'Records released', 'longtext', { required: true }),
      f('Release', 'period', 'Period covered', 'text', { hint: 'e.g. January 2024 to June 2026' }),
      f('Authorisation', 'consent', 'Patient’s authorisation', 'choice', { required: true, options: ['Signed by the patient', 'Signed by a parent or guardian', 'Verbal consent, witnessed'] }),
      f('Authorisation', 'released_on', 'Date released', 'date', { required: true }),
      f('Authorisation', 'released_by', 'Released by (staff name)', 'text', { required: true }),
      f('Authorisation', 'expires', 'Authorisation valid until', 'date'),
    ],
  },
  {
    key: 'patient_information',
    name: 'Patient information form',
    description: 'Registration details: contacts, next of kin and key medical facts.',
    type: 'Patient Information Form',
    category: 'clinical',
    fields: [
      f('Personal details', 'date_of_birth', 'Date of birth', 'date'),
      f('Personal details', 'sex', 'Sex', 'choice', { options: ['Female', 'Male'] }),
      f('Personal details', 'phone', 'Phone', 'text'),
      f('Personal details', 'address', 'Address', 'longtext'),
      f('Personal details', 'occupation', 'Occupation', 'text'),
      f('Next of kin', 'kin_name', 'Name', 'text'),
      f('Next of kin', 'kin_relationship', 'Relationship', 'text'),
      f('Next of kin', 'kin_phone', 'Phone', 'text'),
      f('Medical', 'blood_group', 'Blood group', 'choice', { options: ['A+', 'A−', 'B+', 'B−', 'AB+', 'AB−', 'O+', 'O−', 'Not known'] }),
      f('Medical', 'genotype', 'Genotype', 'choice', { options: ['AA', 'AS', 'AC', 'SS', 'SC', 'Not known'] }),
      f('Medical', 'allergies', 'Allergies', 'longtext'),
      f('Medical', 'conditions', 'Existing conditions', 'longtext'),
      f('Medical', 'medications', 'Current medications', 'longtext'),
      f('Cover', 'insurance', 'HMO or insurance', 'text'),
      f('Cover', 'insurance_number', 'Membership number', 'text'),
    ],
  },
  {
    key: 'lab_result',
    name: 'Lab result',
    description: 'A test’s results with reference ranges and interpretation.',
    type: 'Blood Test Result',
    category: 'blood',
    fields: [
      f('Test', 'test', 'Test', 'text', { required: true, hint: 'e.g. Full blood count' }),
      f('Test', 'specimen', 'Specimen', 'text', { hint: 'e.g. Venous blood' }),
      f('Test', 'collected', 'Collected on', 'date'),
      f('Results', 'results', 'Results', 'longtext', { required: true, hint: 'One per line: test, result, unit, reference range' }),
      f('Results', 'interpretation', 'Interpretation', 'longtext'),
      f('Signed by', 'performed_by', 'Performed by', 'text'),
      f('Signed by', 'verified_by', 'Verified by', 'text', { required: true }),
    ],
  },
  {
    key: 'prescription',
    name: 'Prescription',
    description: 'Medicines with dose, frequency and duration.',
    type: 'Prescription',
    category: 'scripts',
    fields: [
      f('Prescription', 'medicines', 'Medicines', 'longtext', { required: true, hint: 'One per line: medicine, strength, dose, how often, for how long' }),
      f('Prescription', 'instructions', 'Instructions', 'longtext', { hint: 'e.g. Take after meals' }),
      f('Prescription', 'diagnosis', 'For (diagnosis)', 'text'),
      f('Prescription', 'refills', 'Refills', 'choice', { options: ['None', '1', '2', '3'] }),
      f('Signed by', 'prescriber', 'Prescriber', 'text', { required: true }),
      f('Signed by', 'registration', 'Registration number', 'text'),
    ],
  },
  {
    key: 'vaccination',
    name: 'Vaccination',
    description: 'A vaccine given, its dose, and when the next one is due.',
    type: 'Vaccination History',
    category: 'vaccines',
    fields: [
      f('Vaccine', 'vaccine', 'Vaccine', 'text', { required: true, hint: 'e.g. Hepatitis B' }),
      f('Vaccine', 'dose', 'Dose', 'choice', { required: true, options: ['Dose 1', 'Dose 2', 'Dose 3', 'Booster', 'Single dose'] }),
      f('Vaccine', 'batch', 'Batch or lot number', 'text'),
      f('Vaccine', 'site', 'Where it was given', 'choice', { options: ['Left arm', 'Right arm', 'Left thigh', 'Right thigh', 'By mouth'] }),
      f('Vaccine', 'next_due', 'Next dose due', 'date'),
      f('Signed by', 'given_by', 'Given by', 'text', { required: true }),
    ],
  },
  {
    key: 'allergy',
    name: 'Allergy record',
    description: 'An allergy, the reaction it causes and what to avoid.',
    type: 'Allergy Record',
    category: 'allergies',
    fields: [
      f('Allergy', 'allergen', 'Allergic to', 'text', { required: true, hint: 'e.g. Penicillin' }),
      f('Allergy', 'reaction', 'Reaction', 'longtext', { required: true }),
      f('Allergy', 'severity', 'Severity', 'choice', { required: true, options: ['Mild', 'Moderate', 'Severe', 'Life-threatening'] }),
      f('Allergy', 'first_noticed', 'First noticed', 'date'),
      f('Advice', 'advice', 'What to avoid or do', 'longtext'),
      f('Advice', 'recorded_by', 'Recorded by', 'text', { required: true }),
    ],
  },
];

const BY_KEY = new Map(RECORD_TEMPLATES.map((t) => [t.key, t]));
/** An organisation's own template is addressed as "org:<id>" (D-41). */
export const CUSTOM_TEMPLATE_PREFIX = 'org:';
/** The shape of a template key. Whether it exists is checked when it is looked up. */
export const TEMPLATE_KEY_REGEX = /^(?:[a-z_]{1,40}|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function findTemplate(key: string): RecordTemplate {
  const template = BY_KEY.get(key);
  if (!template) throw AppException.validation({ templateKey: 'Choose one of the record templates.' });
  return template;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Checks what staff filled in against the template and returns the filled
 * fields in template order. Unknown keys, wrong choices, bad dates, missing
 * required fields and over-long values are refused.
 */
export function checkTemplateFields(template: RecordTemplate, raw: unknown): RecordFieldValue[] {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw AppException.validation({ fields: 'Fill in the form.' });
  const input = raw as Record<string, unknown>;
  const errors: Record<string, string> = {};

  for (const key of Object.keys(input)) {
    if (!template.fields.some((field) => field.key === key)) errors[`fields.${key}`] = `${key} isn't part of this template.`;
  }

  const filled: RecordFieldValue[] = [];
  for (const field of template.fields) {
    const v = input[field.key];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      errors[`fields.${field.key}`] = `${field.label} must be text.`;
      continue;
    }
    const value = (v ?? '').replace(CONTROL, '').trim();
    if (!value) {
      if (field.required) errors[`fields.${field.key}`] = `${field.label} is required.`;
      continue;
    }
    const max = field.kind === 'longtext' ? MAX_LONGTEXT : MAX_TEXT;
    if (value.length > max) errors[`fields.${field.key}`] = `${field.label} is too long (${max} characters at most).`;
    else if (field.kind === 'date' && (!DATE.test(value) || Number.isNaN(Date.parse(value)))) errors[`fields.${field.key}`] = `${field.label} must be a date.`;
    else if (field.kind === 'choice' && !field.options!.includes(value)) errors[`fields.${field.key}`] = `Choose one of the options for ${field.label}.`;
    else filled.push({ key: field.key, label: field.label, section: field.section, value });
  }

  if (Object.keys(errors).length) throw AppException.validation(errors);
  if (!filled.length) throw AppException.validation({ fields: 'Fill in at least one field.' });
  const text = renderFields(filled);
  if (text.length > MAX_RENDERED) throw AppException.validation({ fields: 'This record is too long. Shorten the longest answers.' });
  return filled;
}

/** A plain-text copy, kept as the record's details for exports and older app versions. */
export function renderFields(fields: RecordFieldValue[]): string {
  const out: string[] = [];
  let section = '';
  for (const field of fields) {
    if (field.section !== section) {
      if (out.length) out.push('');
      out.push(field.section.toUpperCase());
      section = field.section;
    }
    out.push(field.value.includes('\n') ? `${field.label}:\n${field.value}` : `${field.label}: ${field.value}`);
  }
  return out.join('\n');
}

/**
 * A one-line summary from the most telling fields, when staff don't write one.
 * An organisation's own template gives just its name: summaries aren't
 * encrypted, and we can't know which of its fields are sensitive.
 */
export function summariseFields(template: RecordTemplate, fields: RecordFieldValue[]): string {
  const get = (key: string) => fields.find((x) => x.key === key)?.value.split('\n')[0];
  const parts: Record<string, (string | undefined)[]> = {
    medical_record: [get('diagnosis'), get('visit_type')],
    general_checkup: [get('overall'), get('blood_pressure') && `BP ${get('blood_pressure')}`],
    certificate: [get('certificate_type'), get('purpose')],
    record_release: [get('released_to') && `Released to ${get('released_to')}`, get('purpose')],
    patient_information: ['Registration details'],
    lab_result: [get('test'), get('interpretation')],
    prescription: [get('medicines'), get('diagnosis')],
    vaccination: [get('vaccine'), get('dose')],
    allergy: [get('allergen'), get('severity')],
  };
  const line = (parts[template.key] ?? []).filter(Boolean).join(' · ') || template.name;
  return line.length > 500 ? `${line.slice(0, 497)}…` : line;
}

/** Reads stored fields back. Anything unexpected is dropped rather than shown. */
export function parseStoredFields(json: string): RecordFieldValue[] {
  try {
    const data: unknown = JSON.parse(json);
    if (!Array.isArray(data)) return [];
    return data.filter(
      (x): x is RecordFieldValue =>
        !!x && typeof x.key === 'string' && typeof x.label === 'string' && typeof x.section === 'string' && typeof x.value === 'string',
    );
  } catch {
    return [];
  }
}
