import { migrate } from '../platform/db/migrate.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set; copy .env.example to .env');
  process.exit(1);
}

const { applied } = await migrate(url);
console.log(applied.length === 0 ? 'No new migrations' : `Applied: ${applied.join(', ')}`);
