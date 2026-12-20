/**
 * Test/ops helper: enable or disable a user by username.
 *
 *   npm run user:status -- --username alice --status disabled
 *
 * Disabling takes effect on the user's very next request (their session is
 * rejected). Used by `verify` and useful for manual lockouts until the admin
 * UI arrives in Phase 9.
 */
import { resolve } from 'node:path';
import { loadConfig } from '../src/server/config.ts';
import { UserStore } from '../src/server/auth/users.ts';

function parseArgs(argv: string[]): { username?: string; status?: string } {
  const args: { username?: string; status?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--username') args.username = argv[++i];
    else if (a === '--status') args.status = argv[++i];
    else {
      process.stderr.write(`Unknown argument: ${a}\n`);
      process.exit(2);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const status =
    args.status === 'disabled' ? 'disabled' : args.status === 'active' ? 'active' : null;
  if (!args.username || !status) {
    process.stderr.write(
      'Usage: npm run user:status -- --username <name> --status <active|disabled>\n',
    );
    process.exit(2);
  }

  const config = loadConfig({ ...process.env });
  const users = new UserStore(resolve(config.DATA_DIR));
  const user = await users.findByUsername(args.username.toLowerCase());
  if (!user) {
    process.stderr.write(`No such user: ${args.username}\n`);
    process.exit(1);
  }

  user.status = status;
  await users.update(user);
  process.stdout.write(`User "${user.username}" is now ${status}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`user:status failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
