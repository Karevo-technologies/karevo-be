import { Injectable } from '@nestjs/common';
import { OrgRecordTemplate, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { CUSTOM_TEMPLATE_PREFIX, findTemplate, RECORD_TEMPLATES, RecordTemplate, TemplateField } from '../records/record-templates';
import { SaveRecordTemplateDto, TemplateFieldDto } from './dto/org.dto';
import { RequestOrgMember } from './org-context';

type Tx = Prisma.TransactionClient;

/** Templates one organisation can keep. */
export const MAX_ORG_TEMPLATES = 30;

const CONTROL = /\p{Cc}/gu;
const oneLine = (s: string) => s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

/**
 * A field's key comes from its section, label and kind. If an admin renames a
 * field while a colleague has the form open, the old form's key no longer
 * exists and the upload is refused, so an answer is never filed under a
 * question it wasn't given for.
 */
function fieldKey(section: string, label: string, kind: string): string {
  return `f_${createHash('sha256').update(JSON.stringify([section, label, kind])).digest('hex').slice(0, 16)}`;
}

/** Cleans an admin's fields, keeps each section together, and refuses duplicates and bad choices. */
export function normaliseFields(input: TemplateFieldDto[]): TemplateField[] {
  const errors: Record<string, string> = {};
  const sections = new Map<string, TemplateField[]>();
  const seen = new Set<string>();

  input.forEach((raw, i) => {
    const label = oneLine(raw.label);
    const section = oneLine(raw.section);
    const hint = raw.hint ? oneLine(raw.hint) : '';
    if (!label) errors[`fields.${i}.label`] = 'Give every field a name.';
    if (!section) errors[`fields.${i}.section`] = 'Give every section a name.';

    const field: TemplateField = { key: fieldKey(section, label, raw.kind), label, section, kind: raw.kind };
    if (raw.required) field.required = true;
    if (hint) field.hint = hint;
    if (raw.kind === 'choice') {
      const options = (raw.options ?? []).map(oneLine).filter(Boolean);
      if (options.length < 2) errors[`fields.${i}.options`] = `Add at least two choices for ${label || 'this field'}.`;
      else if (new Set(options).size !== options.length) errors[`fields.${i}.options`] = `${label || 'This field'} has the same choice twice.`;
      field.options = options;
    }

    const id = `${section.toLowerCase()}\n${label.toLowerCase()}`;
    if (seen.has(id)) errors[`fields.${i}.label`] = `"${label}" is in ${section} twice.`;
    seen.add(id);
    sections.set(section, [...(sections.get(section) ?? []), field]);
  });

  if (Object.keys(errors).length) throw AppException.validation(errors);
  return [...sections.values()].flat();
}

function toTemplate(t: OrgRecordTemplate): RecordTemplate {
  return {
    id: t.id,
    key: `${CUSTOM_TEMPLATE_PREFIX}${t.id}`,
    name: t.name,
    description: t.description,
    type: t.name,
    category: t.category,
    fields: t.fields as unknown as TemplateField[],
  };
}

/** The template a record is filled from: a built-in one, or one of this organisation's own. */
export async function resolveTemplate(db: PrismaService | Tx, orgId: string, key: string): Promise<RecordTemplate> {
  if (!key.startsWith(CUSTOM_TEMPLATE_PREFIX)) return findTemplate(key);
  const template = await db.orgRecordTemplate.findFirst({ where: { id: key.slice(CUSTOM_TEMPLATE_PREFIX.length), orgId } });
  if (!template) throw AppException.validation({ templateKey: 'That template was removed. Choose another one.' });
  return toTemplate(template);
}

/** Record templates an organisation builds itself (docs/DECISIONS.md, D-41). */
@Injectable()
export class OrgTemplatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
  ) {}

  /** The built-in templates, then the organisation's own (those have an `id`). */
  async list(me: RequestOrgMember): Promise<RecordTemplate[]> {
    const own = await this.prisma.orgRecordTemplate.findMany({ where: { orgId: me.orgId }, orderBy: { name: 'asc' } });
    return [...RECORD_TEMPLATES, ...own.map(toTemplate)];
  }

  async create(me: RequestOrgMember, dto: SaveRecordTemplateDto): Promise<RecordTemplate> {
    const data = this.toData(dto);
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrg(tx, me.orgId);
      if ((await tx.orgRecordTemplate.count({ where: { orgId: me.orgId } })) >= MAX_ORG_TEMPLATES) {
        throw AppException.conflict(`You can keep up to ${MAX_ORG_TEMPLATES} templates. Delete one you no longer use.`);
      }
      await this.checkName(tx, me.orgId, data.name);
      const created = await tx.orgRecordTemplate.create({ data: { ...data, orgId: me.orgId, createdById: me.id } });
      await this.activity.recordOrg(me.orgId, me.id, 'Template Created', `The record template "${data.name}" was created`, 'info', tx);
      return toTemplate(created);
    });
  }

  /** Replaces the whole template. Records already sent keep the fields they were sent with. */
  async update(me: RequestOrgMember, id: string, dto: SaveRecordTemplateDto): Promise<RecordTemplate> {
    const data = this.toData(dto);
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrg(tx, me.orgId);
      await this.find(tx, me.orgId, id);
      await this.checkName(tx, me.orgId, data.name, id);
      const updated = await tx.orgRecordTemplate.update({ where: { id }, data });
      await this.activity.recordOrg(me.orgId, me.id, 'Template Changed', `The record template "${data.name}" was changed`, 'info', tx);
      return toTemplate(updated);
    });
  }

  async remove(me: RequestOrgMember, id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const template = await this.find(tx, me.orgId, id);
      await tx.orgRecordTemplate.delete({ where: { id } });
      await this.activity.recordOrg(me.orgId, me.id, 'Template Deleted', `The record template "${template.name}" was deleted`, 'info', tx);
    });
  }

  private toData(dto: SaveRecordTemplateDto) {
    const name = oneLine(dto.name);
    if (name.length < 2) throw AppException.validation({ name: 'Give the template a name.' });
    return {
      name,
      description: dto.description ? oneLine(dto.description) : '',
      category: dto.category,
      fields: normaliseFields(dto.fields) as unknown as Prisma.InputJsonValue,
    };
  }

  private async find(tx: Tx, orgId: string, id: string) {
    const template = await tx.orgRecordTemplate.findFirst({ where: { id, orgId } });
    if (!template) throw AppException.notFound('Template');
    return template;
  }

  /** Two templates with one name would look the same in the picker, built-in ones included. */
  private async checkName(tx: Tx, orgId: string, name: string, exceptId?: string) {
    const builtIn = RECORD_TEMPLATES.some((t) => t.name.toLowerCase() === name.toLowerCase());
    const taken =
      builtIn ||
      (await tx.orgRecordTemplate.findFirst({
        where: { orgId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
      }));
    if (taken) throw AppException.validation({ name: 'There is already a template with that name.' });
  }

  /** One change at a time per organisation, so the limit and the name check hold. */
  private async lockOrg(tx: Tx, orgId: string) {
    await tx.$queryRaw`SELECT id FROM "Organisation" WHERE id = ${orgId}::uuid FOR UPDATE`;
  }
}
