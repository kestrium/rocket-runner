// Where the connector keeps its state: a few small JSON documents by name. Node writes files, a Worker uses its
// Durable Object's storage, tests use memory.
export interface Docs {
  get<T>(name: string): Promise<T | undefined>;
  put(name: string, value: unknown): Promise<void>;
  delete(name: string): Promise<void>;
}

export class MemoryDocs implements Docs {
  private readonly map = new Map<string, string>();

  async get<T>(name: string): Promise<T | undefined> {
    const text = this.map.get(name);
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  async put(name: string, value: unknown): Promise<void> {
    this.map.set(name, JSON.stringify(value));
  }

  async delete(name: string): Promise<void> {
    this.map.delete(name);
  }
}
