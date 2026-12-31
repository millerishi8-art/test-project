import assert from 'node:assert/strict';
import {
  applyStaffAccessOverrides,
  isRevokedStaffEmail,
  isSecondaryAdminEmail,
  isAnyAdminPanelEmail,
  canAccessInsuranceCases,
  getSecondaryAdminEmails,
  accountHasStaffAccess,
  isSuperAdminEmail,
} from './utils/adminEmails.js';

applyStaffAccessOverrides({});

assert.equal(isSuperAdminEmail('millerbitoach@gmail.com'), true);
assert.equal(isSuperAdminEmail('millerbituach@gmail.com'), false);
assert.equal(isRevokedStaffEmail('millerbituach@gmail.com'), true);
assert.equal(isAnyAdminPanelEmail('millerbituach@gmail.com'), false);
assert.equal(canAccessInsuranceCases('millerbituach@gmail.com'), false);
assert.equal(accountHasStaffAccess('millerbituach@gmail.com', 'admin'), false);
assert.equal(isRevokedStaffEmail('yudigruenberg@gmail.com'), true);
assert.equal(isRevokedStaffEmail('lapidwoldenberg@gmail.com'), true);
assert.equal(isRevokedStaffEmail('chanakapwork@gmail.com'), true);
assert.equal(isSecondaryAdminEmail('yudigruenberg@gmail.com'), false);
assert.equal(isAnyAdminPanelEmail('lapidwoldenberg@gmail.com'), false);
assert.equal(canAccessInsuranceCases('chanakapwork@gmail.com'), false);
assert.equal(accountHasStaffAccess('lapidwoldenberg@gmail.com', 'admin'), false);
assert.equal(getSecondaryAdminEmails().includes('yudigruenberg@gmail.com'), false);
assert.equal(isSecondaryAdminEmail('lioranwork770@gmail.com'), true);
assert.equal(isAnyAdminPanelEmail('millerbitoach@gmail.com'), true);
assert.equal(canAccessInsuranceCases('abergelyuda7@gmail.com'), true);

applyStaffAccessOverrides({
  extraEmails: ['newstaff@example.com'],
  revokedEmails: ['devora5785@gmail.com'],
  restoredEmails: [],
});
assert.equal(isSecondaryAdminEmail('newstaff@example.com'), true);
assert.equal(isSecondaryAdminEmail('devora5785@gmail.com'), false);

applyStaffAccessOverrides({
  extraEmails: [],
  revokedEmails: [],
  restoredEmails: ['yudigruenberg@gmail.com', 'millerbituach@gmail.com'],
});
assert.equal(isRevokedStaffEmail('yudigruenberg@gmail.com'), false);
assert.equal(isRevokedStaffEmail('millerbituach@gmail.com'), true);
assert.equal(isSuperAdminEmail('millerbituach@gmail.com'), false);

console.log('adminEmails tests passed');
