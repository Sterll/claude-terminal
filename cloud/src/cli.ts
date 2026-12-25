#!/usr/bin/env node
import crypto from 'crypto';
import { Accounts } from './accounts';
import { loadConfig } from './config';
import { openDb } from './db';

const USAGE = `ct-server accounts                 List the accounts
ct-server add <email>              Create an account, even when sign-up is closed
ct-server reset-password <email>   Give an account a new password
ct-server delete <email> --yes     Delete an account and everything it synced`;

async function main([command, email, flag]: string[]): Promise<void> {
  const config = loadConfig();
  const accounts = new Accounts(openDb(config.dataDir), config);
  if (command === 'accounts') {
    for (const account of accounts.list()) console.log(`${account.email}  ${accounts.devices(account.id).length} device(s)  since ${new Date(account.created_at).toISOString().slice(0, 10)}`);
    return;
  }
  if (!['add', 'reset-password', 'delete'].includes(command) || !email) { console.log(USAGE); process.exitCode = command ? 1 : 0; return; }
  const password = crypto.randomBytes(12).toString('base64url');
  if (command === 'add') { await accounts.signUp(email, password, { force: true }); console.log(`Created ${email}. Password: ${password}`); return; }
  const account = accounts.byEmail(email.trim().toLowerCase());
  if (!account) throw new Error(`No account for ${email}`);
  if (command === 'reset-password') { await accounts.setPassword(account.id, password); console.log(`New password for ${email}: ${password}`); return; }
  if (flag !== '--yes') throw new Error('This deletes everything the account synced. Add --yes to confirm.');
  accounts.delete(account.id);
  console.log(`Deleted ${email}`);
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
