import { Router } from 'express';
import { triggerDeferredPaymentReminders, triggerRenewalDigest } from '../controllers/cronController.js';

const router = Router();

router.get('/cron/deferred-payment-reminders', triggerDeferredPaymentReminders);
router.get('/cron/renewal-digest', triggerRenewalDigest);

export default router;
