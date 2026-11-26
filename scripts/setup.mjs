// Cross-platform first-run setup:  npm run setup -- you@example.com
// Creates .env (local development settings) without needing cp/copy.
import fs from 'node:fs';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';

const target = '.env';
let email = (process.argv[2] || '').trim();
if (fs.existsSync(target) && !process.argv.includes('--force')) {
  console.log('.env already exists. Open it and check ADMIN_EMAILS, or run: npm run setup -- you@example.com --force');
  process.exit(0);
}
if (!email) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  email = (await rl.question('Your admin email address: ')).trim(); rl.close();
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { console.error('That does not look like an email address. Run again: npm run setup -- you@example.com'); process.exit(1); }
fs.writeFileSync(target, [
  `ADMIN_EMAILS=${email.toLowerCase()}`,
  `SESSION_SECRET=${crypto.randomBytes(32).toString('hex')}`,
  'PAYMENT_MODE=mock',
  'APP_URL=http://localhost:5173',
  '',
].join('\n'));
console.log(`\nCreated .env — "${email.toLowerCase()}" will sign in as admin.\nNow run:  npm run dev   then open http://localhost:5173`);
