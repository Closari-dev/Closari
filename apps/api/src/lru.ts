/**
 * A Map with a hard size bound. `get` moves an entry to the back (most recent) and `set` evicts from the front
 * (least recent), one entry per insert: O(1) per call, never a scan of the whole map.
 */
export class Lru<K, V> {
  private readonly m = new Map<K, V>();
  constructor(readonly max: number) {
    if (!(max >= 1)) throw new RangeError("Lru max must be at least 1");
  }
  get size(): number {
    return this.m.size;
  }
  get(k: K): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.m.set(k, v);
    }
    return v;
  }
  /** Without touching recency. */
  peek(k: K): V | undefined {
    return this.m.get(k);
  }
  set(k: K, v: V): void {
    if (this.m.has(k)) this.m.delete(k);
    else if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value as K);
    this.m.set(k, v);
  }
  delete(k: K): boolean {
    return this.m.delete(k);
  }
  /** The least recently used entry. */
  oldest(): [K, V] | undefined {
    return this.m.entries().next().value;
  }
  entries(): IterableIterator<[K, V]> {
    return this.m.entries();
  }
}
