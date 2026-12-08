import type { DeliveryStatus, ScheduleStatus, WireMessage } from '@pookie/shared';

/** What the services need from the socket layer. Real impl: realtime/sockets.ts. Tests use a recorder. */
export interface Notifier {
  /** `message:new` to every device of `userId`, except (optionally) the device that sent it. */
  newMessage(userId: string, message: WireMessage, exceptDeviceDbId?: string): void;
  /** `message:status` to every device of the original SENDER. */
  status(userId: string, p: { messageId: string; clientId: string; status: DeliveryStatus; by: string }): void;
  typing(userId: string, p: { from: string; isTyping: boolean }): void;
  /** `session:revoked` to one device, then its sockets are closed. */
  groupChanged(userId: string, p: { groupId: string; epoch: number; change: 'created' | 'member_added' | 'member_removed' | 'role_changed' | 'owner_transferred' }): void;
  /** `schedule:update` to every device of the owner of a scheduled message (optional: tests may skip it). */
  scheduleChanged?(userId: string, p: { clientId: string; status: ScheduleStatus; failureReason?: string }): void;
  sessionRevoked(deviceDbId: string, reason: 'logout' | 'logout_all' | 'token_reuse'): void;
}
