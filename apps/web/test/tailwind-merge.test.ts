import { describe, expect, it } from 'vitest';
import { twMerge } from 'tailwind-merge';

// tailwind-merge 当前只作为依赖存在（应用代码尚未使用 cn/twMerge 组合入口），
// 这里锁定 Tailwind CSS 4 下关键冲突组的合并行为，避免后续接入时静默失效。
describe('tailwind-merge 3 + Tailwind CSS 4', () => {
  it('合并间距与 flex 冲突', () => {
    expect(twMerge('p-2 p-4')).toBe('p-4');
    expect(twMerge('m-1 mt-3')).toBe('m-1 mt-3');
    expect(twMerge('flex-initial flex-1')).toBe('flex-1');
    expect(twMerge('shrink-0 shrink')).toBe('shrink');
  });

  it('合并圆角与 ring 冲突', () => {
    expect(twMerge('rounded-sm rounded-lg')).toBe('rounded-lg');
    expect(twMerge('ring-1 ring-2')).toBe('ring-2');
    expect(twMerge('ring-ring ring-primary')).toBe('ring-primary');
    expect(twMerge('inset-ring-1 inset-ring-2')).toBe('inset-ring-2');
  });

  it('合并自定义主题色与语义色', () => {
    expect(twMerge('bg-primary bg-secondary')).toBe('bg-secondary');
    expect(twMerge('text-muted-foreground text-foreground')).toBe('text-foreground');
    expect(twMerge('border-border border-input')).toBe('border-input');
    expect(twMerge('bg-success/20 bg-warning/40')).toBe('bg-warning/40');
  });

  it('保留断点与状态变体，不跨变体误合并', () => {
    expect(twMerge('p-2 md:p-4')).toBe('p-2 md:p-4');
    expect(twMerge('hover:p-2 hover:p-4')).toBe('hover:p-4');
    expect(twMerge('focus:ring-2 focus-visible:ring-2')).toBe(
      'focus:ring-2 focus-visible:ring-2',
    );
  });

  it('保留任意值与 important 修饰符', () => {
    expect(twMerge('w-[220px] w-[320px]')).toBe('w-[320px]');
    expect(twMerge('p-2! p-4!')).toBe('p-4!');
  });
});
