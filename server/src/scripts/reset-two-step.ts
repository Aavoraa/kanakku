import { config } from '../config';
import { openDb, maybeOne } from '../db/client';
import { clearTwoStep, twoStepAccounts } from '../auth/two-step';

// Turns two-step sign-in off for an account whose phone and backup codes are both lost, and signs it out everywhere.
// Only someone at this computer can run it. Stop the server first: only one process may open the database at a time.
// Usage: npm run reset-two-step -- <email>   (no arguments lists the accounts and whether each has it on)
const [emailRaw] = process.argv.slice(2);
const db = await openDb(config.dbDir);
try {
  if (!emailRaw) {
    const users = await twoStepAccounts(db);
    console.log(users.length ? users.map((u) => `${u.email}  (two-step ${u.on ? 'on' : 'off'})`).join('\n') : 'No accounts yet.');
    console.log('\nUsage: npm run reset-two-step -- <email>');
  } else {
    const email = emailRaw.trim().toLowerCase();
    const user = await maybeOne<{ id: string }>(db, `SELECT id FROM users WHERE email = $1`, [email]);
    if (!user) throw new Error(`No account for ${email}. Run without arguments to list accounts.`);
    await clearTwoStep(db, user.id);
    await db.query(`DELETE FROM user_sessions WHERE user_id = $1`, [user.id]);
    console.log(`Two-step sign-in is off for ${email}. They sign in with the password alone, and can turn it on again in My profile.`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}
