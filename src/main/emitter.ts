/** Minimal change notification: listeners never break each other or the emitter. */
export class ChangeEmitter {
  private listeners = new Set<() => void>();

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  protected changed(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch (err) {
        console.error('[change listener]', err);
      }
    }
  }
}
