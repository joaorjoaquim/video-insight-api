import { readdirSync } from 'fs';
import path from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import { entities } from '../src/entities';

it('every entity file is in the list, or its table never exists in production', () => {
  const folder = path.join(__dirname, '../src/entities');
  for (const file of readdirSync(folder)) require(path.join(folder, file));
  const declared = getMetadataArgsStorage().tables.map(({ target }) => target);
  expect(new Set(entities)).toEqual(new Set(declared));
});
