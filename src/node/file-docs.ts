import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Docs } from "../connector/docs.ts";
import { errorText, sleep } from "../util.ts";

/** One JSON file per document, only readable by the owner. Each write replaces the file whole. */
export class FileDocs implements Docs {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    for (const d of ["events", "jobs"]) mkdirSync(join(dir, d), { recursive: true, mode: 0o700 });
  }

  private file(name: string): string {
    return join(this.dir, `${name}.json`);
  }

  async get<T>(name: string): Promise<T | undefined> {
    let text: string;
    try {
      text = readFileSync(this.file(name), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    try {
      return JSON.parse(text) as T;
    } catch (e) {
      throw new Error(`${this.file(name)} is damaged: ${errorText(e)}`);
    }
  }

  async put(name: string, value: unknown): Promise<void> {
    const file = this.file(name);
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
    for (let attempt = 1; ; attempt++) {
      try {
        return renameSync(`${file}.tmp`, file);
      } catch (e) {
        // On Windows a virus scanner or a backup can hold the old file for a moment.
        if (attempt === 5 || !["EPERM", "EBUSY", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        await sleep(50 * attempt);
      }
    }
  }

  async delete(name: string): Promise<void> {
    rmSync(this.file(name), { force: true });
  }
}
