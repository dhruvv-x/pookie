import type {
  AuthResponse,
  DeviceInfo,
  Platform,
  PublicUser,
  RegisterDevice,
} from "@pookie/shared";
import type { ApiClient } from "../api/client";
import { ApiError, SessionEndedError } from "../api/errors";
import type { HttpFn } from "../api/http";
import { toRegisterDevice } from "./deviceCrypto";
import type { DeviceIdentityStore } from "./deviceIdentityStore";
import type { SessionManager } from "./session";

export interface AuthServiceDeps {
  http: HttpFn;
  api: ApiClient;
  session: SessionManager;
  identity: DeviceIdentityStore;
  deviceInfo: () => { name: string; platform: Platform };
}

export interface LogoutResult {
  /** false when the server could not be reached: the session may stay valid on the server until it expires. */
  serverConfirmed: boolean;
}

/**
 * Orchestrates login / register / logout. Rules (docs/PROTOCOL.md section 15):
 *  - first login creates the device keys; private keys only in SecureStore;
 *  - logout and session end delete tokens AND the device uuid + keys;
 *  - device_id_conflict -> fresh uuid + keys, retry ONCE.
 */
export class AuthService {
  private readonly d: AuthServiceDeps;
  private readonly signedOutListeners = new Set<() => void>();

  constructor(deps: AuthServiceDeps) {
    this.d = deps;
    // The server (or a dead refresh token) ended the session: wipe the device identity too.
    this.d.session.onEnded(() => {
      void this.endLocal();
    });
  }

  /** Called whenever tokens + device identity were wiped (explicit logout or session ended). */
  onSignedOut(listener: () => void): () => void {
    this.signedOutListeners.add(listener);
    return () => {
      this.signedOutListeners.delete(listener);
    };
  }

  private async endLocal(): Promise<void> {
    await this.d.session.clear();
    await this.d.identity.reset();
    for (const fn of [...this.signedOutListeners]) fn();
  }

  private async withDevice(
    call: (device: RegisterDevice) => Promise<AuthResponse>,
  ): Promise<AuthResponse> {
    const payload = async () => {
      const identity = await this.d.identity.getOrCreate();
      const signedPrekey = await this.d.identity.prekeys.getOrCreateCurrent(identity);
      return toRegisterDevice(identity, this.d.deviceInfo(), signedPrekey);
    };
    try {
      return await call(await payload());
    } catch (err) {
      if (err instanceof ApiError && err.code === "device_id_conflict") {
        await this.d.identity.reset();
        return call(await payload()); // fresh uuid + keys, one retry only
      }
      throw err;
    }
  }

  private async establish(auth: AuthResponse): Promise<AuthResponse> {
    await this.d.session.set({
      accessToken: auth.tokens.accessToken,
      refreshToken: auth.tokens.refreshToken,
      accessExpiresAt: Date.now() + auth.tokens.expiresIn * 1000,
      serverDeviceId: auth.device.id,
      user: auth.user,
    });
    return auth;
  }

  register(input: {
    email: string;
    password: string;
    displayName: string;
  }): Promise<AuthResponse> {
    return this.withDevice(async (device) =>
      this.establish(
        await this.d.http<AuthResponse>({
          method: "POST",
          path: "/api/auth/register",
          body: { ...input, device },
        }),
      ),
    );
  }

  login(input: { email: string; password: string }): Promise<AuthResponse> {
    return this.withDevice(async (device) =>
      this.establish(
        await this.d.http<AuthResponse>({
          method: "POST",
          path: "/api/auth/login",
          body: { ...input, device },
        }),
      ),
    );
  }

  loginWithGoogle(idToken: string): Promise<AuthResponse> {
    return this.withDevice(async (device) =>
      this.establish(
        await this.d.http<AuthResponse>({
          method: "POST",
          path: "/api/auth/google",
          body: { idToken, device },
        }),
      ),
    );
  }

  /** The user stored on this phone (works offline). */
  async cachedUser(): Promise<PublicUser | null> {
    return (await this.d.session.get())?.user ?? null;
  }

  /** Ask the server who we are (also proves the session is still alive). */
  async refreshMe(): Promise<PublicUser> {
    const res = await this.d.api.request<{
      user: PublicUser;
      deviceId: string;
    }>("GET", "/api/auth/me");
    await this.d.session.patchUser(res.user);
    return res.user;
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const res = await this.d.api.request<{ devices: DeviceInfo[] }>(
      "GET",
      "/api/devices",
    );
    return res.devices;
  }

  async revokeDevice(serverDeviceId: string): Promise<void> {
    await this.d.api.request<void>(
      "DELETE",
      `/api/devices/${encodeURIComponent(serverDeviceId)}`,
    );
  }

  async logout(): Promise<LogoutResult> {
    return this.endRemote("/api/auth/logout");
  }

  async logoutAll(): Promise<LogoutResult> {
    return this.endRemote("/api/auth/logout-all");
  }

  private async endRemote(path: string): Promise<LogoutResult> {
    let serverConfirmed = true;
    try {
      await this.d.api.request<void>("POST", path);
    } catch (err) {
      // SessionEndedError = the server already considers us logged out: that is fine.
      if (!(err instanceof SessionEndedError)) serverConfirmed = false;
    }
    await this.endLocal();
    return { serverConfirmed };
  }
}
