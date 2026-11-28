import { describe, expect, it } from 'vitest';
import { buildUploadPlan } from '../src/lib/upload-plan';
import { getUploadCategoryForFile } from '../src/lib/upload-options';

function file(name: string, size = 1): File {
  return { name, size } as File;
}

function precheck(exists: boolean, extra: Record<string, unknown> = {}) {
  return { exists, ...extra };
}

describe('buildUploadPlan', () => {
  const files = [file('a.txt'), file('b.txt'), file('c.txt')];

  it('sends every file under the rename policy', () => {
    const plan = buildUploadPlan(files, [precheck(true), precheck(false), precheck(true)], 'rename');
    expect(plan.files).toEqual(files);
    expect(plan.skipped).toEqual([]);
  });

  it('sends every file under the overwrite policy', () => {
    const plan = buildUploadPlan(files, [precheck(true), precheck(true), precheck(true)], 'overwrite');
    expect(plan.files).toEqual(files);
    expect(plan.skipped).toEqual([]);
  });

  it('skips exactly the files the host confirmed as existing', () => {
    const plan = buildUploadPlan(
      files,
      [precheck(true), precheck(false), precheck(true, { error: undefined })],
      'skip',
    );
    expect(plan.skipped).toEqual([files[0], files[2]]);
    expect(plan.files).toEqual([files[1]]);
  });

  it('sends files whose precheck failed, letting the host-side skip policy decide', () => {
    const plan = buildUploadPlan(
      files,
      [precheck(false, { error: '检查超时' }), null, precheck(false)],
      'skip',
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.files).toEqual(files);
  });

  it('carries the chosen target category into the plan', () => {
    const plan = buildUploadPlan(files, files.map(() => precheck(false)), 'rename', 'archives');
    expect(plan.targetCategory).toBe('archives');
  });
});

describe('getUploadCategoryForFile', () => {
  it('maps mime types and extensions like the host', () => {
    expect(getUploadCategoryForFile('image/png', 'x.png')).toBe('images');
    expect(getUploadCategoryForFile('video/mp4', 'x.mp4')).toBe('videos');
    expect(getUploadCategoryForFile('', 'README.md')).toBe('markdown');
    expect(getUploadCategoryForFile('application/zip', 'x.zip')).toBe('archives');
    expect(getUploadCategoryForFile('application/pdf', 'x.pdf')).toBe('documents');
  });
});
