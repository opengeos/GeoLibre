/** Bytes read from remote stores, up to a total size. What was used longest ago leaves first. */
export class ByteCache {
  /** Oldest first. */
  private readonly entries = new Map<string, Uint8Array>();
  private size = 0;

  /**
   * Args:
   *   limit: The most bytes to keep.
   */
  constructor(private readonly limit: number) {}

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): Uint8Array | undefined {
    const bytes = this.entries.get(key);
    if (bytes) {
      this.entries.delete(key);
      this.entries.set(key, bytes);
    }
    return bytes;
  }

  /** Keep the bytes of a key. A key the store does not have is not remembered. */
  set(key: string, bytes: Uint8Array | undefined): void {
    this.drop(key);
    if (!bytes) return;
    this.entries.set(key, bytes);
    this.size += bytes.byteLength;
    for (const oldest of this.entries.keys()) {
      if (this.size <= this.limit) break;
      this.drop(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
    this.size = 0;
  }

  private drop(key: string): void {
    this.size -= this.entries.get(key)?.byteLength ?? 0;
    this.entries.delete(key);
  }
}
