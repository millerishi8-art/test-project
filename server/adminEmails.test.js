import assert from 'node:assert/strict';
import {
  applyStaffAccessOverrides,
  isRevokedStaffEmail,
  isSecondaryAdminEmail,
  isAnyAdminPanelEmail,
  canAccessInsuranceCases,
  getSecondaryAdminEmails,
  accountHasStaffAccess,
} from './utils/adminEmails.js';

applyStaffAccessOverrides({});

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
  restoredEmails: ['yudigruenberg@gmail.com'],
});
assert.equal(isRevokedStaffEmail('yudigruenberg@gmail.com'), false);

console.log('adminEmails tests passed');
