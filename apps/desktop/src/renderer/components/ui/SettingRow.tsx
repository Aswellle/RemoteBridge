/**
 * SettingRow —— 设置行原语
 *
 * 设计规范 (Spec §23):
 * - 左侧 icon（muted）+ title + description
 * - 右侧 control 固定
 * - 行高至少 56px
 * - title 14px / medium，description 12-13px
 * - 无厚边框
 *
 * 禁用语义：disabled 只作用于右侧控件（通过真实 disabled 属性 + 行级
 * aria-disabled 分组说明），不再对整行套 opacity-40，保证标题与禁用原因仍可读。
 */
import { cloneElement, isValidElement, useId, type ReactNode } from 'react';

export interface SettingRowProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  control: ReactNode;
  disabled?: boolean;
}

const NATIVE_FORM_CONTROLS = new Set(['button', 'input', 'select', 'textarea']);

/** 给可识别为表单控件（原生控件或组件）的 control 注入真实 disabled */
function withDisabled(control: ReactNode, disabled: boolean): ReactNode {
  if (!disabled || !isValidElement<{ disabled?: boolean }>(control)) return control;
  if (control.props.disabled) return control;
  const type = control.type;
  const isNative = typeof type === 'string' && NATIVE_FORM_CONTROLS.has(type);
  const isComponent = typeof type === 'function' || (typeof type === 'object' && type !== null);
  if (!isNative && !isComponent) return control;
  return cloneElement(control, { disabled: true });
}

export function SettingRow({
  icon,
  title,
  description,
  control,
  disabled = false,
}: SettingRowProps) {
  const id = useId();
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;

  return (
    <div
      className="flex min-h-[56px] items-center justify-between gap-4 py-3"
      role={disabled ? 'group' : undefined}
      aria-disabled={disabled || undefined}
      aria-labelledby={disabled ? titleId : undefined}
      aria-describedby={disabled && description ? descriptionId : undefined}
      data-disabled={disabled ? 'true' : undefined}
    >
      <div className="flex min-w-0 items-center gap-3">
        {icon && (
          <span className="shrink-0 text-muted-foreground/70 [&>svg]:size-[18px]" aria-hidden="true">
            {icon}
          </span>
        )}
        <div className="min-w-0">
          <p id={titleId} className="text-sm font-medium text-foreground">{title}</p>
          {description && (
            <p id={descriptionId} className="text-xs leading-relaxed text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      </div>
      <div className="shrink-0">{withDisabled(control, disabled)}</div>
    </div>
  );
}
