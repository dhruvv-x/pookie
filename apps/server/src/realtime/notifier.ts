import type { DeliveryStatus, WireMessage } from '@pookie/shared';

/** What the services need from the socket layer. Real impl: realtime/sockets.ts. Tests use a recorder. */
export interface Notifier {
  /** `message:new` to every device of `userId`, except (optionally) the device that sent it. */
  newMessage(userId: string, message: WireMessage, exceptDeviceDbId?: string): void;
  /** `message:status` to every device of the original SENDER. */
  status(userId: string, p: { messageId: string; clientId: string; status: DeliveryStatus; by: string }): void;
  typing(userId: string, p: { from: string; isTyping: boolean }): void;
  /** `session:revoked` to one device, then its sockets are closed. */
  sessionRevoked(deviceDbId: string, reason: 'logout' | 'logout_all' | 'token_reuse'): void;
}
