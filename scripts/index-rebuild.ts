/**
 * Manual conversation index rebuild (Phase 3): rebuilds the derived
 * `index/chats.json` for every user from canonical Markdown. The index is
 * never the source of truth (INV-11).
 */
import { resolve } from 'node:path';
import { ConversationStore } from '../src/server/storage/conversations.ts';

const dataDir = resolve(process.env.DATA_DIR ?? './data');
const store = new ConversationStore(dataDir);
const total = await store.rebuildAllIndexes();
process.stdout.write(`Rebuilt conversation indexes under ${dataDir} (${total} entries).\n`);
