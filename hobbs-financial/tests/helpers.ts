// Must be imported first: pins the test environment before config loads.
process.env.APP_ENV = 'test';
process.env.REQUIRE_MFA = 'true';
process.env.SETUP_TOKEN = 'test-setup-code-123';
delete process.env.STARLING_SANDBOX_TOKEN;

import { initDb } from '../src/db/db.ts';
import { setBusinessDate } from '../src/lib/dates.ts';
import { createUser, addLinkedAccount, approveLinkedAccount, addCard } from '../src/modules/members/members.ts';
import { createBankAccount, ensureDefaultRules, recordOwnerCapital } from '../src/modules/banking/banking.ts';

export const ADMIN = { id: 1, label: 'admin' };

export function freshDb(date = '2026-01-01') {
  initDb(':memory:');
  setBusinessDate(date);
  ensureDefaultRules();
  const adminId = createUser({ email: 'admin@test.example', fullName: 'Admin', role: 'admin', password: 'Password-1234' });
  const memberId = createUser({ email: 'm@test.example', fullName: 'Member One', role: 'member', password: 'Password-1234' }, { id: adminId });
  const bank = createBankAccount({ name: 'Operating', institution: 'Sim Bank', provider: 'simulated' }, { id: adminId });
  const la = addLinkedAccount({ userId: memberId, label: 'Current', accountName: 'Member One', sortCode: '000001', accountNumber: '00000001', isSimulated: true }, { id: adminId });
  approveLinkedAccount(la, 'simulated', { id: adminId });
  const card = addCard({ userId: memberId, nickname: 'Credit', issuer: 'Sim Card', cardType: 'credit', last4: '1234', feed: 'simulated', isSimulated: true }, { id: adminId });
  return { adminId, memberId, bank, la, card, admin: { id: adminId, label: 'Admin' } };
}

export { recordOwnerCapital };
