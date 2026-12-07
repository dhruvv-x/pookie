import { Router } from 'express';
import { getAuth, requireAuth } from '../middleware/auth';
import { makeLimiter } from '../middleware/rateLimit';
import type { AuthDeps } from '../services/auth';
import {
addGroupMembers,
changeGroupMemberRole,
createGroup,
getGroupSummary,
listGroupDevices,
listMyGroups,
removeOrLeaveGroup,
transferGroupOwnership,
} from '../services/groups';
import type { GroupDeps } from '../services/groups';
export function createGroupsRouter(authDeps: AuthDeps, groupDeps: GroupDeps): Router {
const router = Router();
router.use(requireAuth(authDeps));
const mutateLimit = makeLimiter('groups-mutate', 60_000, 30, (req) => 'u:' + getAuth(req).userId);
const readLimit = makeLimiter('groups-read', 60_000, 120, (req) => 'u:' + getAuth(req).userId);
router.post('/', mutateLimit, async (req, res) => {
const summary = await createGroup(groupDeps, getAuth(req).userId, req.body);
res.status(201).json(summary);
});
router.get('/', readLimit, async (req, res) => {
const groups = await listMyGroups(groupDeps, getAuth(req).userId);
res.json({ groups });
});
router.get('/:id', readLimit, async (req, res) => {
const summary = await getGroupSummary(groupDeps, getAuth(req).userId, String(req.params.id));
res.json(summary);
});
router.get('/:id/devices', readLimit, async (req, res) => {
const devices = await listGroupDevices(groupDeps, getAuth(req).userId, String(req.params.id));
res.json({ devices });
});
router.post('/:id/members', mutateLimit, async (req, res) => {
const summary = await addGroupMembers(groupDeps, getAuth(req).userId, String(req.params.id), req.body);
res.json(summary);
});
router.delete('/:id/members/:userId', mutateLimit, async (req, res) => {
const result = await removeOrLeaveGroup(
groupDeps,
getAuth(req).userId,
String(req.params.id),
String(req.params.userId),
);
res.json(result);
});
router.patch('/:id/members/:userId', mutateLimit, async (req, res) => {
const summary = await changeGroupMemberRole(
groupDeps,
getAuth(req).userId,
String(req.params.id),
String(req.params.userId),
req.body,
);
res.json(summary);
});
router.post('/:id/transfer-owner', mutateLimit, async (req, res) => {
const summary = await transferGroupOwnership(groupDeps, getAuth(req).userId, String(req.params.id), req.body);
res.json(summary);
});
return router;
}
