import { resolve } from "node:path";
import { Type, type Static } from "typebox";
import type { ContextEvent, ContextEventResult, ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore, type MemoryKind } from "./src/storage.ts";

export type { MemoryKind } from "./src/storage.ts";

const CommitParams = Type.Object({
  text: Type.String({ minLength: 1 }),
  kind: Type.Optional(Type.Union([
    Type.Literal("fact"),
    Type.Literal("preference"),
    Type.Literal("decision"),
  ])),
  tags: Type.Optional(Type.Array(Type.String(), { default: [] })),
  global: Type.Optional(Type.Boolean({ default: false })),
});

const RecallParams = Type.Object({
  projectId: Type.Optional(Type.Integer({ minimum: 1 })),
  includeGlobal: Type.Optional(Type.Boolean({ default: false })),
  tags: Type.Optional(Type.Array(Type.String(), { default: [] })),
  kind: Type.Optional(Type.Union([
    Type.Literal("fact"),
    Type.Literal("preference"),
    Type.Literal("decision"),
  ])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export interface CommitMemoryArgs extends Static<typeof CommitParams> {}
export interface RecallMemoryArgs extends Static<typeof RecallParams> {}

export function resolveStaleDays(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.MEMORY_STALE_DAYS?.trim();
  if (!configured) return 90;

  const days = Number(configured);
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`MEMORY_STALE_DAYS must be a positive number: ${configured}`);
  }
  return days;
}

export function buildRememberedMessage(memories: Array<{
  id: number;
  project_id: number | null;
  kind: string;
  text: string;
  tags: string;
}>): string {
  if (memories.length === 0) return "";

  const lines = memories.map((memory) => {
    const tags = JSON.parse(memory.tags || "[]") as string[];
    const scope = memory.project_id === null ? "global" : "project";
    const tagText = tags.length > 0 ? ` tags=${tags.join(",")}` : "";
    return `- ${memory.text} (${memory.kind}, ${scope}${tagText})`;
  });

  return `Remembered:\n${lines.join("\n")}`;
}

async function runStalenessSweep(
  store: MemoryStore,
  ctx: ExtensionContext,
  staleDays: number,
  _committedId: number
): Promise<void> {
  if (!ctx.hasUI || staleDays <= 0) return;

  const project = ctx.cwd ? store.getProject(resolve(ctx.cwd)) : null;
  const stale = store.staleMemories({
    projectId: project?.id ?? null,
    staleDays,
    limit: 10,
  });

  for (const memory of stale) {
    const label = memory.text.length > 120 ? `${memory.text.slice(0, 120)}…` : memory.text;
    const choice = await ctx.ui.select(
      `Still relevant? "${label}"`,
      ["Keep", "Drop"],
      { timeout: 30000 }
    );

    if (choice === "Drop") {
      store.forgetMemory(memory.id);
    } else if (choice === "Keep") {
      store.markReviewed(memory.id);
    }
  }
}

export function parseRememberArgs(args: string): {
  text: string;
  kind?: MemoryKind;
  tags: string[];
  global: boolean;
} {
  const tokens = tokenize(args);
  const tags: string[] = [];
  let kind: MemoryKind | undefined;
  let global = false;
  const textParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--global") {
      global = true;
    } else if (token === "--kind") {
      const value = tokens[++i];
      if (value === "fact" || value === "preference" || value === "decision") {
        kind = value;
      } else {
        throw new Error(`Invalid --kind value: ${value ?? ""}`);
      }
    } else if (token === "--tag") {
      const value = tokens[++i];
      if (value) {
        tags.push(value);
      } else {
        throw new Error("Missing --tag value");
      }
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      textParts.push(token);
    }
  }

  const text = textParts.join(" ").trim();
  if (!text) {
    throw new Error("Memory text must not be empty");
  }

  return { text, kind, tags, global };
}

export function tokenize(args: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new Error("Unterminated quote in arguments");
  }
  if (current) {
    tokens.push(current);
  }

  return tokens;
}

export function parseMemoryListArgs(args: string): { all: boolean } {
  const tokens = tokenize(args);
  let all = false;
  for (const token of tokens) {
    if (token === "--all") {
      all = true;
    } else if (token === "list") {
      // ignore the subcommand
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      throw new Error(`Unexpected argument: ${token}`);
    }
  }
  return { all };
}

export function parseMemoryForgetArgs(args: string): { id: number } {
  const tokens = tokenize(args);
  if (tokens.length === 0) {
    throw new Error("Missing memory id");
  }
  const id = Number.parseInt(tokens[0], 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(`Invalid memory id: ${tokens[0]}`);
  }
  return { id };
}

function memoryToJson(memory: {
  id: number;
  project_id: number | null;
  kind: string;
  text: string;
  tags: string;
  created_at: number;
  reviewed_at: number | null;
}) {
  return {
    id: memory.id,
    project_id: memory.project_id,
    kind: memory.kind,
    text: memory.text,
    tags: JSON.parse(memory.tags || "[]"),
    created_at: memory.created_at,
    reviewed_at: memory.reviewed_at,
  };
}

export default function memoryExtension(pi: ExtensionAPI): void {
  const store = MemoryStore.forDefault();
  let injected = false;
  let staleDays = 90;
  try {
    staleDays = resolveStaleDays();
  } catch (err) {
    // Fail loudly at startup, but keep the extension usable: sweep disabled.
    staleDays = 0;
    const message = err instanceof Error ? err.message : String(err);
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(`Invalid MEMORY_STALE_DAYS — staleness sweep disabled: ${message}`, "error");
    });
  }

  pi.on("session_start", (_event, ctx) => {
    injected = false;
    if (ctx.cwd) {
      store.registerProject(resolve(ctx.cwd));
    }
  });

  const injectRememberedContext: (event: ContextEvent, ctx: ExtensionContext) => ContextEventResult | undefined = (event, ctx) => {
    if (injected) return;
    injected = true;

    const project = ctx.cwd ? store.registerProject(resolve(ctx.cwd)) : null;
    const result = store.recall({
      projectId: project?.id ?? null,
      includeGlobal: true,
      limit: 5,
    });

    const message = buildRememberedMessage(result.memories);
    if (message) {
      return {
        messages: [
          ...event.messages,
          {
            role: "user",
            content: message,
            timestamp: Date.now(),
          },
        ],
      };
    }
  };

  pi.on("context", injectRememberedContext);

  pi.registerTool({
    name: "memory_commit",
    label: "Commit to Memory",
    description: "Explicitly commit to memory a fact, preference, or decision for later recall.",
    parameters: CommitParams,
    async execute(_toolCallId: string, params: CommitMemoryArgs, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext): Promise<{ content: Array<{ type: "text"; text: string }>; details: { duplicate: boolean; id: number; cancelled?: boolean }; isError: boolean }> {
      if (ctx.hasUI) {
        const ok = await ctx.ui.confirm("Commit to memory?", params.text);
        if (!ok) {
          return {
            content: [{ type: "text", text: "Cancelled." }],
            details: { duplicate: false, id: 0, cancelled: true },
            isError: false,
          };
        }
      }

      const project = ctx.cwd ? store.registerProject(ctx.cwd) : null;
      const result = store.commitMemory({
        text: params.text,
        kind: params.kind,
        tags: params.tags,
        projectId: project?.id ?? null,
        global: params.global ?? false,
      });

      if (result.duplicate) {
        return {
          content: [{ type: "text", text: `Already in memory as ${result.id}` }],
          details: { duplicate: true, id: result.id ?? 0 },
          isError: false,
        };
      }

      if (ctx.hasUI && result.id) {
        void runStalenessSweep(store, ctx, staleDays, result.id).catch(() => {});
      }

      return {
        content: [{ type: "text", text: `Committed memory ${result.id}` }],
        details: { duplicate: false, id: result.id ?? 0 },
        isError: false,
      };
    },
  });

  pi.registerTool({
    name: "memory_recall",
    label: "Recall Memory",
    description: "Recall stored memories filtered by project, tags, kind, and limit.",
    parameters: RecallParams,
    async execute(_toolCallId: string, params: RecallMemoryArgs, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      // Default to the current project plus globals so a bare recall never
      // leaks memories from unrelated projects.
      const project = ctx.cwd ? store.registerProject(resolve(ctx.cwd)) : null;
      const result = store.recall({
        projectId: params.projectId ?? project?.id,
        includeGlobal: params.includeGlobal ?? true,
        tags: params.tags,
        kind: params.kind,
        limit: params.limit ?? 20,
      });

      const memories = result.memories.map(memoryToJson);
      return {
        content: [{ type: "text", text: JSON.stringify(memories) }],
        details: { count: memories.length },
        isError: false,
      };
    },
  });

  pi.registerCommand("remember", {
    description: "Store a memory: /remember <text> [--kind K] [--tag T]... [--global]",
    async handler(args: string, ctx: ExtensionCommandContext) {
      try {
        const parsed = parseRememberArgs(args);
        if (ctx.hasUI) {
          const ok = await ctx.ui.confirm("Commit to memory?", parsed.text);
          if (!ok) {
            ctx.ui.notify("Cancelled.", "info");
            return;
          }
        }

        const project = ctx.cwd ? store.registerProject(ctx.cwd) : null;
        const result = store.commitMemory({
          text: parsed.text,
          kind: parsed.kind,
          tags: parsed.tags,
          projectId: project?.id ?? null,
          global: parsed.global,
        });

        if (result.duplicate) {
          ctx.ui.notify(`Already in memory as ${result.id}`, "info");
          return;
        }

        if (ctx.hasUI && result.id) {
          void runStalenessSweep(store, ctx, staleDays, result.id).catch(() => {});
        }

        ctx.ui.notify(`Committed memory ${result.id}`, "info");
      } catch (err) {
        ctx.ui.notify(`Error: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });

  pi.registerCommand("memory", {
    description: "Manage memories: /memory list [--all] or /memory forget <id>",
    async handler(args: string, ctx: ExtensionCommandContext) {
      const tokens = tokenize(args);
      const subcommand = tokens[0];
      const rest = tokens.slice(1).join(" ");

      try {
        if (subcommand === "list") {
          const parsed = parseMemoryListArgs(rest);
          const project = ctx.cwd ? store.registerProject(ctx.cwd) : null;
          const result = store.recall({
            projectId: project?.id ?? null,
            includeGlobal: parsed.all,
            limit: 100,
          });

          if (result.memories.length === 0) {
            ctx.ui.notify("No memories found.", "info");
            return;
          }

          const lines = result.memories.map(m => `${m.id} [${m.kind}] ${m.text}${m.project_id === null ? " (global)" : ""}`);
          ctx.ui.notify(lines.join("\n"), "info");
        } else if (subcommand === "forget") {
          const parsed = parseMemoryForgetArgs(rest);
          const removed = store.forgetMemory(parsed.id);
          ctx.ui.notify(removed ? `Forgot memory ${parsed.id}` : `Memory ${parsed.id} not found`, removed ? "info" : "error");
        } else {
          ctx.ui.notify("Usage: /memory list [--all] or /memory forget <id>", "error");
        }
      } catch (err) {
        ctx.ui.notify(`Error: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });
}