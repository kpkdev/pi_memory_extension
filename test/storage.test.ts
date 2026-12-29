import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, hashNormalizedText, normalizeMemoryText, resolveMemoryDbPath } from "../src/storage.ts";

function temporaryDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "memory-store-"));
  return {
    path: join(dir, "memory.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("database path defaults to ~/.pi/agent/memory.db and honors MEMORY_DB", () => {
  const temp = temporaryDb();
  try {
    assert.equal(resolveMemoryDbPath({}), join(process.env.HOME ?? "", ".pi", "agent", "memory.db"));
    assert.equal(resolveMemoryDbPath({ MEMORY_DB: temp.path }), temp.path);
    assert.equal(resolveMemoryDbPath({ MEMORY_DB: ":memory:" }), ":memory:");
  } finally {
    temp.cleanup();
  }
});

test("normalization uses NFKC, lowercase, and collapses punctuation and whitespace", () => {
  assert.equal(normalizeMemoryText("  Ｃａｆｅ -- USER  PREFERENCES!!  "), "cafe user preferences");
  assert.equal(hashNormalizedText("Ｃａｆｅ"), hashNormalizedText("CAFE"));
});

test("schema and memory operations persist project and global memories", () => {
  const temp = temporaryDb();
  try {
    const store = MemoryStore.forPath(temp.path);
    const project = store.registerProject(temp.path);
    assert.ok(project.id > 0);
    assert.equal(store.getProject(temp.path)?.path, temp.path);

    const globalCommit = store.commitMemory({ text: "Prefer concise answers.", global: true }, 1_000);
    assert.equal(globalCommit.duplicate, false);
    assert.equal(globalCommit.memory?.project_id, null);

    const projectCommit = store.commitMemory({ text: "Use TypeScript.", kind: "decision", tags: ["code"], projectId: project.id }, 2_000);
    assert.equal(projectCommit.duplicate, false);
    assert.equal(projectCommit.memory?.project_id, project.id);
    assert.deepEqual(JSON.parse(projectCommit.memory?.tags ?? "[]"), ["code"]);

    store.close();
  } finally {
    temp.cleanup();
  }
});

test("duplicate commits report duplicates without creating rows", () => {
  const temp = temporaryDb();
  try {
    const store = MemoryStore.forPath(temp.path);
    const first = store.commitMemory({ text: "  User prefers UTC!  " }, 1_000);
    const second = store.commitMemory({ text: "  User prefers UTC  " }, 2_000);

    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id);
    assert.equal(store.recall({}).memories.length, 1);
    store.close();
  } finally {
    temp.cleanup();
  }
});

test("memory age uses reviewed_at when present, otherwise created_at", () => {
  const temp = temporaryDb();
  try {
    const store = MemoryStore.forPath(temp.path);
    const commit = store.commitMemory({ text: "Memory age test" }, 1_000);
    const memory = commit.memory;
    assert.ok(memory);

    assert.equal(store.memoryAge(memory, 5_000), 4_000);
    store.markReviewed(memory.id, 3_000);
    const reviewed = store.getMemory(memory.id);
    assert.ok(reviewed);
    assert.equal(store.memoryAge(reviewed, 5_000), 2_000);
    store.close();
  } finally {
    temp.cleanup();
  }
});

test("recall filters project scope, kind, tags, and limit", () => {
  const temp = temporaryDb();
  try {
    const store = MemoryStore.forPath(temp.path);
    const project = store.registerProject(temp.path);
    store.commitMemory({ text: "Global fact", global: true, kind: "fact" }, 1_000);
    store.commitMemory({ text: "Project decision", kind: "decision", tags: ["project"], projectId: project.id }, 2_000);
    store.commitMemory({ text: "Project preference", kind: "preference", tags: ["ui"], projectId: project.id }, 3_000);

    assert.equal(store.recall({ projectId: project.id }).memories.length, 2);
    assert.equal(store.recall({ includeGlobal: true }).memories.length, 1);
    assert.equal(store.recall({ projectId: project.id, includeGlobal: true }).memories.length, 3);
    assert.equal(store.recall({ projectId: project.id, kind: "decision" }).memories.length, 1);
    assert.equal(store.recall({ tags: ["ui"] }).memories.length, 1);
    assert.equal(store.recall({ limit: 1 }).memories.length, 1);
    store.close();
  } finally {
    temp.cleanup();
  }
});

test("MEMORY_DB selects an isolated database", () => {
  const first = temporaryDb();
  const second = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  try {
    process.env.MEMORY_DB = first.path;
    const firstStore = MemoryStore.forDefault();
    firstStore.commitMemory({ text: "First database", global: true }, 1_000);
    firstStore.close();

    process.env.MEMORY_DB = second.path;
    const secondStore = MemoryStore.forDefault();
    assert.equal(secondStore.recall({}).memories.length, 0);
    secondStore.commitMemory({ text: "Second database", global: true }, 2_000);
    secondStore.close();

    process.env.MEMORY_DB = first.path;
    const reopened = MemoryStore.forDefault();
    assert.deepEqual(reopened.recall({}).memories.map((memory) => memory.text), ["First database"]);
    reopened.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    first.cleanup();
    second.cleanup();
  }
});

test("stale selection uses reviewed or created age and caps at ten", () => {
  const temp = temporaryDb();
  try {
    const store = MemoryStore.forPath(temp.path);
    const project = store.registerProject(temp.path);
    const now = 100 * 24 * 60 * 60 * 1000;
    for (let index = 0; index < 12; index++) {
      store.commitMemory({ text: `stale ${index}`, projectId: project.id }, 1_000 + index);
    }
    store.commitMemory({ text: "global stale", global: true }, 2_000);
    store.commitMemory({ text: "recent project", projectId: project.id }, now - 1_000);

    const stale = store.staleMemories({ projectId: project.id, staleDays: 90, limit: 10, now });
    assert.equal(stale.length, 10);
    assert.ok(stale.every((memory) => memory.text !== "recent project"));
    assert.equal(stale[0].text, "stale 0");

    store.markReviewed(stale[0].id, now - 1_000);
    const remaining = store.staleMemories({ projectId: project.id, staleDays: 90, limit: 10, now });
    assert.ok(!remaining.some((memory) => memory.id === stale[0].id));
    store.close();
  } finally {
    temp.cleanup();
  }
});