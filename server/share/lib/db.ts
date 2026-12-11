/** The little of a database the handlers need, and the Postgres one. Tests pass their own. */
export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export interface Db {
  query: Query;
  /** All or nothing. */
  transaction<T>(fn: (query: Query) => Promise<T>): Promise<T>;
}

let pool: Promise<any> | undefined;

async function connect(): Promise<any> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  // Named through a string so the repository's own typecheck doesn't need this package installed.
  const { default: pg } = await import("pg" as string);
  return new pg.Pool({ connectionString: url, max: 3 });
}

const getPool = (): Promise<any> =>
  (pool ??= connect().catch((e) => {
    pool = undefined;
    throw e;
  }));

export const pgDb: Db = {
  query: async (sql, params) => (await getPool()).query(sql, params),
  async transaction(fn) {
    const client = await (await getPool()).connect();
    try {
      await client.query("begin");
      const out = await fn((sql, params) => client.query(sql, params));
      await client.query("commit");
      return out;
    } catch (e) {
      await client.query("rollback").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  },
};
