import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    // Prisma CLI commands that connect to the database fail clearly when this
    // is empty; keeping the fallback lets `prisma generate` run without a DB
    // connection in CI/build environments.
    url: process.env.DATABASE_URL ?? '',
  },
});
