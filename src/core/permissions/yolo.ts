/**
 * Projects where the user has switched YOLO mode on. Memory only: never written to the database,
 * so every app start begins with it off. Nothing an agent can reach reads or changes this.
 */
export class Yolo {
  private on = new Set<string>();
  has(projectId: string): boolean { return this.on.has(projectId); }
  list(): string[] { return [...this.on]; }
  /** Returns true if the state changed. */
  set(projectId: string, on: boolean): boolean {
    if (this.on.has(projectId) === on) return false;
    if (on) this.on.add(projectId); else this.on.delete(projectId);
    return true;
  }
  forget(projectId: string): boolean { return this.on.delete(projectId); }
}
