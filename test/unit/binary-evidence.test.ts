// A picture read as text would reach the classifier as garbage and be graded anyway, so it never gets that far.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { expand } from '../../src/contract/layers.ts';
import { readCodeEvidence } from '../../src/evidence/code.ts';
import { createCodeResolver, createCodeResolverAt } from '../../src/evidence/units.ts';
import { gitCommit, gitInit, tempProject } from '../helpers/project.ts';

const withPicture = (): string => {
  const { root } = tempProject();
  writeFileSync(path.join(root, 'src/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0xff, 0xd8]));
  return root;
};

describe('[C-290] evidence is text only', () => {
  it('a picture named in where: stops the request and says what to do', () => {
    const r = readCodeEvidence(withPicture(), ['src/user.ts', 'src/logo.png']);
    expect(r).toEqual({ ok: false, errors: ['✖ mak.where: "src/logo.png" is not text (a picture or another binary file) → name source files; MM3 can\'t read pictures yet'] });
  });
  it('a sweep skips it with a note and still reads the code, on disk and at a git ref', () => {
    const root = withPicture();
    gitInit(root);
    const ref = gitCommit(root);
    for (const make of [(n: string[]) => createCodeResolver(root, n), (n: string[]) => createCodeResolverAt(root, ref, n)]) {
      const notes: string[] = [];
      expect(expand({ file: 'src/*' }, { resolve: make(notes) }).items.map((i) => i.id)).toEqual(['src/user.ts']);
      expect(notes).toEqual(['src/logo.png: not text (a picture or another binary file), skipped']);
    }
  });
});
