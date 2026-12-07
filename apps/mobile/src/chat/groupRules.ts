import { canSetGroupInfo, canSetGroupTimer, type ControlPayload, type GroupInfoPayload, type GroupRole, type SkdPayload } from '@pookie/shared';
import { decideControl, type ControlContext, type ControlDecision } from './controlRules';
export function canAcceptGroupInfo(params: { senderRole: GroupRole | null; incoming: GroupInfoPayload; currentVersion: number }): boolean {
  if (!params.senderRole || !canSetGroupInfo(params.senderRole)) return false;
  return params.incoming.version > params.currentVersion;
}
export function canAcceptSkd(params: { senderRole: GroupRole | null; skd: SkdPayload; knownEpoch: number }): boolean {
  if (!params.senderRole) return false;
  return params.skd.epoch >= params.knownEpoch;
}
export function decideGroupControl(control: ControlPayload, ctx: ControlContext & { senderRole: GroupRole | null }): ControlDecision {
  if (!ctx.senderRole) return { action: 'ignore', reason: 'not_group_member' };
  if (control.type === 'timer' && !canSetGroupTimer(ctx.senderRole)) return { action: 'ignore', reason: 'not_group_admin' };
  return decideControl(control, ctx);
}
