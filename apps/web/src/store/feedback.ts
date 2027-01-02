// ===== Toast helper (lazy import to avoid SSR issues) =====
let toastRef: { error: (msg: string, opts?: { description?: string }) => void } | null = null;

export function showErrorToast(message: string, description?: string): void {
  if (typeof window === 'undefined') return;
  if (!toastRef) {
    import('sonner').then((mod) => {
      toastRef = mod.toast;
      mod.toast.error(message, description ? { description } : undefined);
    }).catch(() => {});
  } else {
    toastRef.error(message, description ? { description } : undefined);
  }
}
