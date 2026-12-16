import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

export type Db = NodePgDatabase & { $client: Pool };
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Queryable = Db | Tx;

export function createDb(url: string, max = 5): Db {
  const pool = new Pool({ connectionString: url, max });
  return drizzle(pool);
}
