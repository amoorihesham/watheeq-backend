import { loadMigrationConfig } from '../platform/config/config.ts';
import { migrate } from '../platform/db/migrate.ts';

// Migrations run as the owner of the tables; the app's own DATABASE_URL is never read here.
const { applied } = await migrate(loadMigrationConfig().MIGRATION_DATABASE_URL);
console.log(applied.length === 0 ? 'No new migrations' : `Applied: ${applied.join(', ')}`);
