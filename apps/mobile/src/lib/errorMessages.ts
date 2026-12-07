import { ApiError } from '../api/errors';

const BY_CODE: Record<string, string> = {
  invalid_credentials: 'Wrong email or password.',
  email_taken: 'This email is already registered. Try logging in instead.',
  device_limit: 'This account is already signed in on 5 devices. Log out one of them (Settings > Devices) and try again.',
  device_id_conflict: 'This phone could not be registered. Please try again.',
  invalid_device_keys: 'The security keys of this phone were rejected. Please try again.',
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  google_not_configured: 'Google login is not set up on the server yet.',
  google_conflict: 'This email is linked to a different Google account.',
  bad_request: 'Please check the details you entered.',
  network: 'Cannot reach the server. Check your Wi-Fi and the server address (EXPO_PUBLIC_API_URL).',
  too_large: 'That request was too large.',
};

/** User-facing text for any error. Never shows raw server or stack details. */
export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'unauthorized' || err.code === 'invalid_token') return 'Sign-in was rejected. Please try again.';
    return BY_CODE[err.code] ?? 'Something went wrong. Please try again.';
  }
  return 'Something went wrong. Please try again.';
}
