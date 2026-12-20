/**
 * First-admin / user creation CLI (contracts §6).
 *
 *   npm run user:create -- --username alice [--admin] [--adopt-local-data]
 *
 * The password is read from stdin (piped) or an interactive prompt — never
 * from argv. `--adopt-local-data` gives the new user LOCAL_USER_ID as its id,
 * so the existing `data/<LOCAL_USER_ID>/` becomes theirs with no file moves.
 */
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { loadConfig } from '../src/server/config.ts';
import { UserStore } from '../src/server/auth/users.ts';
import { hashPassword } from '../src/server/auth/passwords.ts';
import { USERNAME_RE } from '../src/server/auth/users.ts';

interface Args {
  username?: string;
  admin: boolean;
  adoptLocalData: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { admin: false, adoptLocalData: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--username') args.username = argv[++i];
    else if (a === '--admin') args.admin = true;
    else if (a === '--adopt-local-data') args.adoptLocalData = true;
    else {
      process.stderr.write(`Unknown argument: ${a}\n`);
      process.exit(2);
    }
  }
  return args;
}

async function readPassword(isTty: boolean): Promise<string> {
  if (isTty) {
    process.stdout.write('Password (input hidden where supported; prefer piping): ');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const line = await new Promise<string>((resolveLine) => {
      rl.once('line', (l) => resolveLine(l));
    });
    rl.close();
    process.stdout.write('\n');
    return line;
  }
  // Non-TTY: read the first line from stdin.
  const rl = createInterface({ input: process.stdin });
  const line = await new Promise<string>((resolveLine) => {
    rl.once('line', (l) => resolveLine(l));
    // EOF without a line (empty stdin) must not hang the process.
    rl.once('close', () => resolveLine(''));
  });
  rl.close();
  return line;
}

async function main(): Promise<void> {
  process.stderr.write(`DBG start argv=${JSON.stringify(process.argv)}\n`);
  const args = parseArgs(process.argv.slice(2));
  if (!args.username) {
    process.stderr.write(
      'Usage: npm run user:create -- --username <name> [--admin] [--adopt-local-data]\n',
    );
    process.exit(2);
  }
  const username = args.username.toLowerCase();
  process.stderr.write(`DBG username=${username} tty=${Boolean(process.stdin.isTTY)}\n`);
  if (!USERNAME_RE.test(username)) {
    process.stderr.write('Username must be 3-32 characters of a-z, 0-9, ".", "-", "_".\n');
    process.exit(2);
  }

  const password = (await readPassword(Boolean(process.stdin.isTTY))).trim();
  if (password.length < 8) {
    process.stderr.write('Password must be at least 8 characters.\n');
    process.exit(2);
  }

  const config = loadConfig({ ...process.env });
  const dataRoot = resolve(config.DATA_DIR);
  const users = new UserStore(dataRoot);

  const passwordHash = await hashPassword(password);
  const user = await users.create({
    username,
    passwordHash,
    role: args.admin ? 'admin' : 'user',
    adoptUserId: args.adoptLocalData ? config.LOCAL_USER_ID : undefined,
  });

  process.stdout.write(
    `Created ${user.role} "${user.username}" (${user.id})${args.adoptLocalData ? ' — adopted existing local data' : ''}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`user:create failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
