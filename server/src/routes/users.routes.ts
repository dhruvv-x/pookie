import { Router } from 'express';
import { listUsers, getUser } from '../controllers/users.controller';
import { auth } from '../middleware/auth';

const router = Router();
router.get('/', auth, listUsers);
router.get('/:id', auth, getUser);

export default router;