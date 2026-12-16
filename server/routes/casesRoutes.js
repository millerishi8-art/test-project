import { Router } from 'express';
import {
  submitCase,
  submitCardOrder,
  submitCreditAgreement,
  uploadCaseAttachment,
  getMyCases,
  getMyCaseById,
  updateMyCase,
  updateMyCaseOwnerName,
  renewCase,
  requestDeferredPayment,
  submitDeferredPaymentProposedDeadline,
} from '../controllers/casesController.js';
import { authenticateToken } from '../middleware/auth.js';

const router = Router();

router.use(authenticateToken);

router.post('/upload-attachment', uploadCaseAttachment);
router.post('/card-order', submitCardOrder);
router.post('/credit-agreement', submitCreditAgreement);
router.post('/', submitCase);
router.post('/defer-payment-request', requestDeferredPayment);
router.post('/defer-payment-proposed-deadline', submitDeferredPaymentProposedDeadline);
router.get('/', getMyCases);
router.get('/:caseId', getMyCaseById);
router.put('/:caseId', updateMyCase);
router.patch('/:caseId/owner-name', updateMyCaseOwnerName);
router.put('/:caseId/renew', renewCase);

export default router;
