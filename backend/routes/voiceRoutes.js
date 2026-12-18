import { decide } from '../controllers/voiceActions.js';
import express from 'express';
import { processVoiceCommand } from '../controllers/voiceController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

// ISP-03 3.1: only signed-in users can reach the voice assistant
router.post('/process', protect, processVoiceCommand);

router.post('/:id/confirm', protect, decide(false));
router.post('/:id/cancel', protect, decide(true));

export default router;
