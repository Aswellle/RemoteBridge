import type { AppState } from '../app-store';

/** Zustand store 注入给各 slice 的最小读写接口 */
export interface StoreSliceContext {
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void;
  get: () => AppState;
}
