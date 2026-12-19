/** Kinds of resource a bootstrap-config key can be bound to. */
export const BOOTSTRAP_BINDING_KINDS = ['repository', 'session', 'timer'] as const;
export type BootstrapBindingKind = (typeof BOOTSTRAP_BINDING_KINDS)[number];

/** A tie between a bootstrap-config key and the id of the resource created or adopted for it. */
export interface BootstrapBinding {
  kind: BootstrapBindingKind;
  key: string;
  resourceId: string;
  createdAt: string;
}

/**
 * Persistence of `bootstrap_bindings`. There is no foreign key (`resource_id` points at three
 * tables), so a binding may outlive its resource; the caller decides what that means.
 */
export interface BootstrapBindingRepository {
  find(kind: BootstrapBindingKind, key: string): Promise<BootstrapBinding | null>;

  /** The binding that points at a resource, or null when none does. */
  findByResource(kind: BootstrapBindingKind, resourceId: string): Promise<BootstrapBinding | null>;

  /** Every binding of one kind, ordered by key. */
  list(kind: BootstrapBindingKind): Promise<BootstrapBinding[]>;

  /** Insert a binding. A repeated `(kind, key)` or `(kind, resourceId)` makes the database throw. */
  create(params: { kind: BootstrapBindingKind; key: string; resourceId: string; now: string }): Promise<BootstrapBinding>;

  /** Point an existing binding at another resource; `createdAt` is kept. @returns false when no such binding exists. */
  repoint(kind: BootstrapBindingKind, key: string, resourceId: string): Promise<boolean>;
}
