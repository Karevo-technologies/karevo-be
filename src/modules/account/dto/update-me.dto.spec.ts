import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateMeDto } from './account.dto';

const errorsFor = (body: object) =>
  validateSync(plainToInstance(UpdateMeDto, body)).map((e) => e.property);

describe('UpdateMeDto', () => {
  it('accepts a preset avatar id, null, or nothing', () => {
    expect(errorsFor({ avatar: 'av-01' })).toEqual([]);
    expect(errorsFor({ avatar: 'av-24' })).toEqual([]);
    expect(errorsFor({ avatar: null })).toEqual([]);
    expect(errorsFor({ name: 'Ada Lovelace' })).toEqual([]);
  });

  it('refuses anything that is not a shipped avatar', () => {
    for (const avatar of ['av-00', 'av-25', 'https://evil.test/x.png', '', 7]) {
      expect(errorsFor({ avatar })).toEqual(['avatar']);
    }
  });
});
