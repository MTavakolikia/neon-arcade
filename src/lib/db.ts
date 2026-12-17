import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '@/generated/prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient(): PrismaClient {
  const adapter = new PrismaBetterSqlite3(
    { url: process.env.DATABASE_URL ?? 'file:./db/custom.db' },
    // Existing databases created by Prisma 6's native SQLite driver store
    // DateTime values as Unix epoch milliseconds; keep reading/writing that
    // format until a deliberate migration switches to ISO 8601.
    { timestampFormat: 'unixepoch-ms' },
  );

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export const db = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db;
