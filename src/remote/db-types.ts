/**
 * Anything that can run a parameterised query: the pool-backed `query` helper wrapped in an
 * object, or the client handed to a `withTransaction` callback. Repository methods that may run
 * inside a caller's transaction take a Queryable as their FIRST parameter and never open their
 * own transaction (withTransaction does not nest).
 */
export type Queryable = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};
