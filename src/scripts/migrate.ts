import { loadConfig } from '../platform/config/config.ts';
import { migrate } from '../platform/db/migrate.ts';

// An operator script builds what it needs itself; the database URL comes from checked config.
const { applied } = await migrate(loadConfig().DATABASE_URL);
console.log(applied.length === 0 ? 'No new migrations' : `Applied: ${applied.join(', ')}`);
