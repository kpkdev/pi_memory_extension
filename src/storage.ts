import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MEMORY_KINDS = ["fact", "preference", "decision"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface ProjectRow {
  id: number;
  path: string;
  slug: string;
  last_seen: string;
}

export interface MemoryRow {
  id: number;
  project_id: number | null;
  kind: MemoryKind;
  text: string;
  tags: string;
  norm_hash: string;
  created_at: number;
  reviewed_at: number | null;
}

export interface CommitMemoryInput {
  text: string;
  kind?: MemoryKind;
  tags?: string[];
  projectId?: number | null;
  global?: boolean;
}

export interface CommitMemoryResult {
  duplicate: boolean;
  memory?: MemoryRow;
  id?: number;
}

export interface RecallInput {
  projectId?: number | null;
  includeGlobal?: boolean;
  tags?: string[];
  kind?: MemoryKind;
  limit?: number;
}

export interface RecallResult {
  memories: MemoryRow[];
}

export function resolveMemoryDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.MEMORY_DB?.trim();
  if (configured) {
    return configured === ":memory:" ? configured : resolve(configured);
  }

  return join(homedir(), ".pi", "agent", "memory.db");
}

export function normalizeMemoryText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function hashNormalizedText(text: string): string {
  return createHash("sha256").update(normalizeMemoryText(text)).digest("hex");
}

export function projectSlug(projectPath: string): string {
  const normalized = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const name = normalized.split("/").filter(Boolean).pop() ?? "project";
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
}

export class MemoryStore {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL,
        last_seen TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'decision')),
        text TEXT NOT NULL,
        tags TEXT NOT NULL,
        norm_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        reviewed_at INTEGER NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_project_id ON memories(project_id);
      CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);
    `);
  }

  static forPath(dbPath: string): MemoryStore {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    return new MemoryStore(new DatabaseSync(dbPath));
  }

  static forDefault(): MemoryStore {
    return MemoryStore.forPath(resolveMemoryDbPath());
  }

  close(): void {
    this.db.close();
  }

  registerProject(projectPath: string, now: number = Date.now()): ProjectRow {
    const canonicalPath = resolve(projectPath);
    const lastSeen = new Date(now).toISOString();
    const slug = projectSlug(canonicalPath);

    this.db.prepare(`
      INSERT INTO projects (path, slug, last_seen)
      VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        slug = excluded.slug,
        last_seen = excluded.last_seen
    `).run(canonicalPath, slug, lastSeen);

    const row = this.db.prepare(`
      SELECT id, path, slug, last_seen
      FROM projects
      WHERE path = ?
    `).get(canonicalPath) as unknown as ProjectRow;

    return row;
  }

  getProject(projectPath: string): ProjectRow | null {
    const canonicalPath = resolve(projectPath);
    const row = this.db.prepare(`
      SELECT id, path, slug, last_seen
      FROM projects
      WHERE path = ?
    `).get(canonicalPath) as unknown as ProjectRow | undefined;

    return row ?? null;
  }

  commitMemory(input: CommitMemoryInput, now: number = Date.now()): CommitMemoryResult {
    const text = input.text.trim();
    if (!text) {
      throw new Error("Memory text must not be empty");
    }

    const kind = input.kind ?? "fact";
    if (!MEMORY_KINDS.includes(kind)) {
      throw new Error(`Unsupported memory kind: ${kind}`);
    }

    const tags = JSON.stringify(input.tags ?? []);
    const normHash = hashNormalizedText(text);
    const projectId = input.global ? null : input.projectId ?? null;
    const existing = this.findMemoryByHash(normHash);
    if (existing) {
      return { duplicate: true, memory: existing, id: existing.id };
    }

    const result = this.db.prepare(`
      INSERT OR IGNORE INTO memories (project_id, kind, text, tags, norm_hash, created_at, reviewed_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
    `).run(projectId, kind, text, tags, normHash, now);

    if (Number(result.changes) === 0) {
      const duplicate = this.findMemoryByHash(normHash);
      if (!duplicate) {
        throw new Error("Memory commit did not create or find a row");
      }
      return { duplicate: true, memory: duplicate, id: duplicate.id };
    }

    const id = Number(result.lastInsertRowid);
    const memory = this.getMemory(id);
    if (!memory) {
      throw new Error("Committed memory could not be loaded");
    }

    return { duplicate: false, memory, id };
  }

  getMemory(id: number): MemoryRow | null {
    const row = this.db.prepare(`
      SELECT id, project_id, kind, text, tags, norm_hash, created_at, reviewed_at
      FROM memories
      WHERE id = ?
    `).get(id) as unknown as MemoryRow | undefined;

    return row ?? null;
  }

  forgetMemory(id: number): boolean {
    const result = this.db.prepare(`
      DELETE FROM memories
      WHERE id = ?
    `).run(id);

    return Number(result.changes) > 0;
  }

  recall(input: RecallInput = {}): RecallResult {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];

    if (input.includeGlobal && input.projectId !== undefined) {
      conditions.push("(project_id = ? OR project_id IS NULL)");
      params.push(input.projectId);
    } else if (input.projectId !== undefined) {
      conditions.push("project_id = ?");
      params.push(input.projectId);
    } else if (input.includeGlobal) {
      conditions.push("project_id IS NULL");
    }

    if (input.kind) {
      conditions.push("kind = ?");
      params.push(input.kind);
    }

    if (input.tags && input.tags.length > 0) {
      const placeholders = input.tags.map(() => "?").join(", ");
      conditions.push(`EXISTS (
        SELECT 1
        FROM json_each(memories.tags) AS memory_tag
        WHERE memory_tag.value IN (${placeholders})
      )`);
      params.push(...input.tags);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));

    const rows = this.db.prepare(`
      SELECT id, project_id, kind, text, tags, norm_hash, created_at, reviewed_at
      FROM memories
      ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...params, limit) as unknown as MemoryRow[];

    return { memories: rows };
  }

  memoryAge(memory: MemoryRow, now: number = Date.now()): number {
    const reference = memory.reviewed_at ?? memory.created_at;
    return now - reference;
  }

  staleMemories(options: { projectId?: number | null; staleDays: number; limit?: number; now?: number }): MemoryRow[] {
    const now = options.now ?? Date.now();
    const limit = Math.max(1, Math.min(options.limit ?? 10, 100));
    const staleBefore = now - (options.staleDays * 24 * 60 * 60 * 1000);
    const conditions = ["(COALESCE(reviewed_at, created_at) < ?)"];
    const params: Array<number> = [staleBefore];

    if (options.projectId !== undefined) {
      conditions.push("(project_id = ? OR project_id IS NULL)");
      params.push(options.projectId ?? 0);
    }

    const rows = this.db.prepare(`
      SELECT id, project_id, kind, text, tags, norm_hash, created_at, reviewed_at
      FROM memories
      WHERE ${conditions.join(" AND ")}
      ORDER BY COALESCE(reviewed_at, created_at) ASC, id ASC
      LIMIT ?
    `).all(...params, limit) as unknown as MemoryRow[];

    return rows;
  }

  markReviewed(id: number, now: number = Date.now()): boolean {
    const result = this.db.prepare(`
      UPDATE memories
      SET reviewed_at = ?
      WHERE id = ?
    `).run(now, id);

    return Number(result.changes) > 0;
  }

  private findMemoryByHash(normHash: string): MemoryRow | null {
    const row = this.db.prepare(`
      SELECT id, project_id, kind, text, tags, norm_hash, created_at, reviewed_at
      FROM memories
      WHERE norm_hash = ?
    `).get(normHash) as unknown as MemoryRow | undefined;

    return row ?? null;
  }
}

