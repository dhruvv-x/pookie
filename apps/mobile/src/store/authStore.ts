import { create } from 'zustand';
import type { PublicUser } from '@pookie/shared';
import { googleSignOut } from '../auth/google';
import type { LogoutResult } from '../auth/authService';
import { authService } from '../services';

type Status = 'loading' | 'signedOut' | 'signedIn';

interface AuthState {
  status: Status;
  user: PublicUser | null;
  /** Load the saved session (works offline), then verify it with the server in the background. */
  bootstrap: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, displayName: string) => Promise<void>;
  /** Resolves true when this Google login took over an existing password account. */
  loginWithGoogle: (idToken: string) => Promise<boolean>;
  logout: () => Promise<LogoutResult>;
  logoutAll: () => Promise<LogoutResult>;
}

export const useAuthStore = create<AuthState>()((set) => ({
  status: 'loading',
  user: null,

  bootstrap: async () => {
    const user = await authService.cachedUser();
    if (!user) {
      set({ status: 'signedOut', user: null });
      return;
    }
    set({ status: 'signedIn', user });
    try {
      set({ user: await authService.refreshMe() });
    } catch {
      // Session ended: the signed-out listener below switches the UI. Network error: stay signed in (offline start).
    }
  },

  login: async (email, password) => {
    const res = await authService.login({ email, password });
    set({ status: 'signedIn', user: res.user });
  },

  register: async (email, password, displayName) => {
    const res = await authService.register({ email, password, displayName });
    set({ status: 'signedIn', user: res.user });
  },

  loginWithGoogle: async (idToken) => {
    const res = await authService.loginWithGoogle(idToken);
    set({ status: 'signedIn', user: res.user });
    return res.passwordAccountMerged === true;
  },

  logout: async () => {
    const result = await authService.logout();
    void googleSignOut();
    return result;
  },

  logoutAll: async () => {
    const result = await authService.logoutAll();
    void googleSignOut();
    return result;
  },
}));

// Single place that flips the UI to "signed out": explicit logout, logout-all, session_revoked, dead refresh token.
authService.onSignedOut(() => {
  useAuthStore.setState({ status: 'signedOut', user: null });
});
