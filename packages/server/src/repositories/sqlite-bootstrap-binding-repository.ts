import type { Kysely } from 'kysely';
import type { Database, BootstrapBindingRow } from '../database/schema.js';
import type { BootstrapBinding, BootstrapBindingKind, BootstrapBindingRepository } from './bootstrap-binding-repository.js';

function toBinding(row: BootstrapBindingRow): BootstrapBinding {
  return { kind: row.kind, key: row.key, resourceId: row.resource_id, createdAt: row.created_at };
}

export class SqliteBootstrapBindingRepository implements BootstrapBindingRepository {
  constructor(private db: Kysely<Database>) {}

  async find(kind: BootstrapBindingKind, key: string): Promise<BootstrapBinding | null> {
    const row = await this.db
      .selectFrom('bootstrap_bindings')
      .selectAll()
      .where('kind', '=', kind)
      .where('key', '=', key)
      .executeTakeFirst();
    return row ? toBinding(row) : null;
  }

  async findByResource(kind: BootstrapBindingKind, resourceId: string): Promise<BootstrapBinding | null> {
    const row = await this.db
      .selectFrom('bootstrap_bindings')
      .selectAll()
      .where('kind', '=', kind)
      .where('resource_id', '=', resourceId)
      .executeTakeFirst();
    return row ? toBinding(row) : null;
  }

  async list(kind: BootstrapBindingKind): Promise<BootstrapBinding[]> {
    const rows = await this.db
      .selectFrom('bootstrap_bindings')
      .selectAll()
      .where('kind', '=', kind)
      .orderBy('key', 'asc')
      .execute();
    return rows.map(toBinding);
  }

  async create(params: {
    kind: BootstrapBindingKind;
    key: string;
    resourceId: string;
    now: string;
  }): Promise<BootstrapBinding> {
    const row = await this.db
      .insertInto('bootstrap_bindings')
      .values({ kind: params.kind, key: params.key, resource_id: params.resourceId, created_at: params.now })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toBinding(row);
  }

  async repoint(kind: BootstrapBindingKind, key: string, resourceId: string): Promise<boolean> {
    const result = await this.db
      .updateTable('bootstrap_bindings')
      .set({ resource_id: resourceId })
      .where('kind', '=', kind)
      .where('key', '=', key)
      .executeTakeFirst();
    return (result.numUpdatedRows ?? 0n) > 0n;
  }
}
