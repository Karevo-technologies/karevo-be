import { checkTemplateFields, summariseFields } from '../records/record-templates';
import { TemplateFieldDto } from './dto/org.dto';
import { MAX_ORG_TEMPLATES, normaliseFields, OrgTemplatesService, resolveTemplate } from './org-templates.service';

const me = { id: 'member-1', orgId: 'org-1', role: 'admin' } as never;
const field = (label: string, extra: Partial<TemplateFieldDto> = {}): TemplateFieldDto => ({ label, section: 'Eyes', kind: 'text', ...extra });
const dto = (extra = {}) => ({ name: 'Eye test', category: 'clinical' as const, fields: [field('Left eye')], ...extra });

function setup({ count = 0, sameName = false, found = true } = {}) {
  const row = { id: 't-1', orgId: 'org-1', name: 'Eye test', description: '', category: 'clinical', fields: normaliseFields([field('Left eye', { required: true })]) };
  const prisma: any = {
    $queryRaw: jest.fn(),
    orgRecordTemplate: {
      count: jest.fn(async () => count),
      findFirst: jest.fn(async ({ where }: any) => (where.name ? (sameName ? { id: 'other' } : null) : found && where.orgId === 'org-1' ? row : null)),
      create: jest.fn(async ({ data }: any) => ({ ...data, id: 't-new' })),
      update: jest.fn(async ({ data }: any) => ({ ...row, ...data })),
      delete: jest.fn(),
    },
  };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  const activity = { recordOrg: jest.fn() };
  return { service: new OrgTemplatesService(prisma, activity as never), prisma, activity, row };
}

const errorsOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.fields as Record<string, string>;
  }
  throw new Error('accepted');
};

describe('normaliseFields', () => {
  it('cleans labels, keeps sections together and drops options from other kinds', () => {
    const out = normaliseFields([field(' Left \n eye '), field('Notes', { section: 'Other', options: ['x'] }), field('Right eye')]);
    expect(out.map((x) => `${x.section}/${x.label}`)).toEqual(['Eyes/Left eye', 'Eyes/Right eye', 'Other/Notes']);
    expect(out[2].options).toBeUndefined();
  });

  it('refuses duplicates, blank names and too few or repeated choices', () => {
    expect(errorsOf(() => normaliseFields([field('Left eye'), field('LEFT EYE')]))).toHaveProperty(['fields.1.label']);
    expect(errorsOf(() => normaliseFields([field(' ')]))).toHaveProperty(['fields.0.label']);
    expect(errorsOf(() => normaliseFields([field('Side', { kind: 'choice', options: ['Left', ' '] })]))).toHaveProperty(['fields.0.options']);
    expect(errorsOf(() => normaliseFields([field('Side', { kind: 'choice', options: ['Left', 'Left'] })]))).toHaveProperty(['fields.0.options']);
  });

  it('a renamed field gets a new key, so an open form cannot file an answer under it', async () => {
    const [before] = normaliseFields([field('Left eye')]);
    const [same] = normaliseFields([field('Left eye', { required: true, hint: 'e.g. 6/6' })]);
    const [renamed] = normaliseFields([field('Right eye')]);
    expect(same.key).toBe(before.key);
    expect(renamed.key).not.toBe(before.key);
    const template = { key: 'org:x', name: 'Eye test', description: '', type: 'Eye test', category: 'clinical' as const, fields: [renamed] };
    expect(errorsOf(() => checkTemplateFields(template, { [before.key]: '6/6' }))).toHaveProperty([`fields.${before.key}`]);
  });
});

describe('OrgTemplatesService', () => {
  it('creates a template for the signed-in organisation and logs it', async () => {
    const { service, prisma, activity } = setup();
    expect(await service.create(me, dto())).toMatchObject({ id: 't-new', key: 'org:t-new', type: 'Eye test' });
    expect(prisma.orgRecordTemplate.create.mock.calls[0][0].data).toMatchObject({ orgId: 'org-1', createdById: 'member-1' });
    expect(activity.recordOrg).toHaveBeenCalledWith('org-1', 'member-1', 'Template Created', expect.any(String), 'info', prisma);
  });

  it('refuses a name in use, a built-in name, and more than the limit', async () => {
    await expect(setup({ sameName: true }).service.create(me, dto())).rejects.toMatchObject({ status: 400 });
    await expect(setup().service.create(me, dto({ name: 'PRESCRIPTION' }))).rejects.toMatchObject({ status: 400 });
    await expect(setup({ count: MAX_ORG_TEMPLATES }).service.create(me, dto())).rejects.toMatchObject({ status: 409 });
  });

  it("can't change or delete a template that isn't this organisation's", async () => {
    const { service, prisma } = setup({ found: false });
    await expect(service.update(me, 't-1', dto())).rejects.toMatchObject({ status: 404 });
    await expect(service.remove(me, 't-1')).rejects.toMatchObject({ status: 404 });
    expect(prisma.orgRecordTemplate.update).not.toHaveBeenCalled();
    expect(prisma.orgRecordTemplate.delete).not.toHaveBeenCalled();
  });

  it('resolves built-in templates and only the own organisation’s custom ones', async () => {
    const { prisma } = setup();
    expect((await resolveTemplate(prisma, 'org-1', 'prescription')).name).toBe('Prescription');
    expect((await resolveTemplate(prisma, 'org-1', 'org:t-1')).name).toBe('Eye test');
    await expect(resolveTemplate(prisma, 'org-2', 'org:t-1')).rejects.toMatchObject({ status: 400 });
  });

  it('the readable summary of a custom record is its name, never an answer', async () => {
    const template = await resolveTemplate(setup().prisma, 'org-1', 'org:t-1');
    const filled = checkTemplateFields(template, { [template.fields[0].key]: 'private answer' });
    expect(summariseFields(template, filled)).toBe('Eye test');
  });
});
