import express, { Router } from 'express';
import { upload, download } from '../controllers/media.controller';
import { auth } from '../middleware/auth';

const router = Router();
router.use(auth);
router.post('/', express.json({ limit: '8mb' }), upload);
router.get('/:id', download);

export default router;