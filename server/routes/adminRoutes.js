import { Router } from 'express';
import {
  getAllCases,
  getCaseById,
  downloadCaseFile,
  downloadCaseImagesZip,
  removeCaseClientImage,
  getAllUsers,
  confirmCaseCompleted,
  scheduleFutureRenewal,
  updateCaseStatus,
  updateCaseOwnerName,
  updateCaseFormText,
  updateCaseProcessing,
  updateCaseHraDetails,
  addCaseInterimNote,
  updateCaseInterimNote,
  deleteCaseInterimNote,
  deleteCasePermanent,
  patchUserDeferredPayment,
  patchUserStaffRole,
  getEmployeePayouts,
  settleEmployeePayout,
  getUnseenAdminNotices,
  ackAdminNotice,
} from '../controllers/adminController.js';
import {
  listEmployeeCases,
  createEmployeeCaseEntry,
  setEmployeeCasePaid,
  resetPaidEmployeeCases,
} from '../controllers/employeeCasesController.js';
import {
  listStaffAgreements,
  updateStaffAgreement,
} from '../controllers/staffAgreementsController.js';
import { authenticateToken, isAdmin } from '../middleware/auth.js';

const router = Router();

router.use(authenticateToken);
router.use(isAdmin);

router.get('/cases', getAllCases);
router.get('/cases/:id/media', downloadCaseFile);
router.delete('/cases/:id/media', removeCaseClientImage);
router.get('/cases/:id/images.zip', downloadCaseImagesZip);
router.get('/cases/:id', getCaseById);
router.get('/notices/unseen', getUnseenAdminNotices);
router.post('/notices/:id/ack', ackAdminNotice);
router.patch('/cases/:id', updateCaseStatus);
router.patch('/cases/:id/owner-name', updateCaseOwnerName);
router.patch('/cases/:id/form-text', updateCaseFormText);
router.patch('/cases/:id/processing', updateCaseProcessing);
router.patch('/cases/:id/hra', updateCaseHraDetails);
router.post('/cases/:id/notes', addCaseInterimNote);
router.patch('/cases/:id/notes/:noteId', updateCaseInterimNote);
router.delete('/cases/:id/notes/:noteId', deleteCaseInterimNote);
router.patch('/cases/:id/confirm-completed', confirmCaseCompleted);
router.patch('/cases/:id/future-renewal', scheduleFutureRenewal);
router.delete('/cases/:id', deleteCasePermanent);
router.get('/users', getAllUsers);
router.patch('/users/:id/staff-role', patchUserStaffRole);
router.patch('/users/:id/deferred-payment', patchUserDeferredPayment);
router.get('/payouts', getEmployeePayouts);
router.post('/payouts/settle', settleEmployeePayout);

/** מעקב כייסי מנהלים (ראיונות / הגשת טפסים) + תשלומים */
router.get('/employee-cases', listEmployeeCases);
router.post('/employee-cases', createEmployeeCaseEntry);
router.post('/employee-cases/reset-paid', resetPaidEmployeeCases);
router.patch('/employee-cases/:id/paid', setEmployeeCasePaid);

/** הסכם עבודה נפרד לכל עובד — עריכה עד חתימת שני הצדדים */
router.get('/staff-agreements', listStaffAgreements);
router.put('/staff-agreements/:email', updateStaffAgreement);

export default router;
