import { Router } from 'express';
import { history, conversations } from '../controllers/messages.controller';
import { auth } from '../middleware/auth';

const router = Router();
router.get('/conversations', auth, conversations);
router.get('/:userId', auth, history);

export default router;