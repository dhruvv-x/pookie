import * as LocalAuthentication from 'expo-local-authentication';
import type { LockPlatform } from './appLock';

/** expo-local-authentication behind the small `LockPlatform` interface (not unit tested: native module). */
export const biometricPlatform: LockPlatform = {
  async availability() {
    try {
      if (!(await LocalAuthentication.hasHardwareAsync())) return 'no_hardware';
      // isEnrolledAsync covers fingerprint/face; securityLevelAsync also reports a plain PIN/passcode.
      const level = await LocalAuthentication.getEnrolledLevelAsync();
      return level === LocalAuthentication.SecurityLevel.NONE ? 'not_enrolled' : 'available';
    } catch {
      return 'no_hardware';
    }
  },
  async authenticate(promptMessage) {
    try {
      const res = await LocalAuthentication.authenticateAsync({
        promptMessage,
        cancelLabel: 'Cancel',
        // Allow the phone's PIN / pattern / passcode when the biometric fails or is not enrolled.
        disableDeviceFallback: false,
      });
      return res.success ? { success: true } : { success: false, reason: res.error };
    } catch {
      return { success: false, reason: 'error' };
    }
  },
  now: () => Date.now(),
};
