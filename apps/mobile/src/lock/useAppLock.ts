import { useSyncExternalStore } from 'react';
import type { AppLockController, AppLockState } from './appLock';

export function useAppLock(controller: AppLockController): AppLockState {
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}
