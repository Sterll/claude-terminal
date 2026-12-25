import { createServer } from './app';
import { loadConfig } from './config';

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createServer(config);
  const port = await server.listen();
  console.log(`Claude Terminal server on port ${port}, public address ${config.publicUrl}`);
  console.log(`New accounts: ${server.accounts.signupsOpen() ? 'open' : 'closed'}. Billing: ${config.stripe ? 'on' : 'off'}. Email: ${config.mail ? 'on' : 'off'}.`);
  if (server.accounts.empty() && !server.accounts.signupsOpen()) console.log('No account yet. Create yours: docker exec ct-cloud ct-server add you@example.com');
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { server.close().finally(() => process.exit(0)); });
}

main().catch(error => { console.error('Failed to start:', error.message); process.exit(1); });
