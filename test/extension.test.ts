import test from "node:test";
import assert from "node:assert/strict";
import memoryExtension, {
  buildRememberedMessage,
  parseRememberArgs,
  parseMemoryListArgs,
  parseMemoryForgetArgs,
  resolveStaleDays,
  tokenize,
} from "../index.ts";
import { MemoryStore } from "../src/storage.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

function temporaryDb(): { path: string; cleanupDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "memory-ext-test-"));
  return {
    path: join(dir, "memory.db"),
    cleanupDir: dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function extensionContext(
  cwd: string,
  hasUI: boolean,
  ui: Partial<Record<string, unknown>> = {},
): ExtensionContext {
  const base = {
    confirm: async () => true,
    notify: () => {},
    select: async () => undefined,
    input: async () => undefined,
  };
  return {
    hasUI,
    cwd,
    mode: hasUI ? "tui" : "print",
    ui: { ...base, ...ui },
    sessionManager: {} as never,
    modelRegistry: {} as never,
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    getSignal: () => undefined,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
    tools: [],
    executeTool: async () => ({ toolCall: {} as never, result: {} as never, isError: false }),
  } as unknown as ExtensionContext;
}

function makeStaleMemory(store: MemoryStore, projectId: number | null, timestamp: number) {
  return store.commitMemory({
    text: `stale memory ${timestamp}`,
    global: projectId === null,
    projectId,
  }, timestamp);
}

function makeMockPi(): {
  pi: ExtensionAPI;
  tools: Map<string, any>;
  commands: Map<string, any>;
  handlers: Map<string, Function[]>;
} {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Function[]>();
  const pi = {
    on: (event: string, handler: Function) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(handler);
      return () => {};
    },
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, options: any) => commands.set(name, options),
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    registerToolRenderer: () => {},
    sendMessage: () => {},
    sendUserMessage: () => {},
    appendEntry: () => {},
    appendUsage: () => {},
    setSessionName: () => {},
    getSessionName: () => undefined,
    setLabel: () => {},
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    getActiveTools: () => [],
    getAllTools: () => [],
    registerPendingNamespace: () => {},
    getPendingNamespaces: () => [],
    getSettings: () => ({}),
    setActiveTools: () => {},
    getCommands: () => [],
    setModel: async () => false,
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => {},
    registerProvider: () => {},
    unregisterProvider: () => {},
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
    getMcpServers: () => [],
    registerVirtualModel: () => {},
    unregisterVirtualModel: () => {},
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;

  return { pi, tools, commands, handlers };
}

test("extension entry point default-exports a factory function", () => {
  assert.equal(typeof memoryExtension, "function");
});

test("extension is discoverable through its default-exported factory", async () => {
  const loaded = await discoverAndLoadExtensions([resolve(import.meta.dirname, "..")], resolve(import.meta.dirname, ".."));
  const extension = loaded.extensions.find((candidate) => candidate.path === resolve(import.meta.dirname, "..", "index.ts"));

  assert.ok(extension, "extension manifest should discover index.ts");
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual([...extension.handlers.keys()], ["session_start", "context"]);
  assert.deepEqual([...extension.tools.keys()].sort(), ["memory_commit", "memory_recall"]);
  assert.deepEqual([...extension.commands.keys()].sort(), ["memory", "remember"]);
});

test("session_start registers the canonical project and resets context injection", () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  try {
    const { pi, handlers } = makeMockPi();
    memoryExtension(pi);
    const start = handlers.get("session_start")![0];
    const context = handlers.get("context")![0];
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;

    start({}, { cwd, hasUI: false });
    assert.ok(store.getProject(resolve(cwd)));

    const memory = store.commitMemory({ text: "Remembered project", projectId: store.getProject(cwd)!.id }, 1_000);
    const messages = [{ role: "user", content: "existing" } as any];
    const first = context({ type: "context", messages }, { cwd, hasUI: false });
    assert.equal(first.messages!.length, 2);
    assert.equal(first.messages![1].content, buildRememberedMessage([memory.memory!]));
    assert.equal(context({ type: "context", messages }, { cwd, hasUI: false }), undefined);

    start({}, { cwd, hasUI: false });
    const afterRestart = context({ type: "context", messages }, { cwd, hasUI: false });
    assert.equal(afterRestart.messages!.length, 2);

    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    temp.cleanup();
  }
});

test("context injection is capped at five combined global and project memories", () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  try {
    const { pi, handlers } = makeMockPi();
    memoryExtension(pi);
    const start = handlers.get("session_start")![0];
    const context = handlers.get("context")![0];
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;

    start({}, { cwd, hasUI: false });
    const project = store.getProject(resolve(cwd))!;
    store.commitMemory({ text: "global 1", global: true }, 1_000);
    store.commitMemory({ text: "global 2", global: true }, 2_000);
    for (const [index, text] of ["project 1", "project 2", "project 3", "project 4", "project 5", "project 6"].entries()) {
      store.commitMemory({ text, projectId: project.id }, 3_000 + index);
    }

    const result = context({ type: "context", messages: [] }, { cwd, hasUI: false });
    const injected = result.messages!.at(-1)!.content as string;
    assert.equal(injected.split("\n").filter((line) => line.startsWith("- ")).length, 5);

    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    temp.cleanup();
  }
});

test("resolveStaleDays defaults to 90 and accepts positive overrides", () => {
  assert.equal(resolveStaleDays({}), 90);
  assert.equal(resolveStaleDays({ MEMORY_STALE_DAYS: " 14 " }), 14);
  assert.throws(() => resolveStaleDays({ MEMORY_STALE_DAYS: "0" }), /positive number/);
});

test("UI commit waits for stale Keep, Drop, and cancelled decisions", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  const previousStaleDays = process.env.MEMORY_STALE_DAYS;
  process.env.MEMORY_STALE_DAYS = "30";
  try {
    const { pi, tools } = makeMockPi();
    memoryExtension(pi);
    const commitTool = tools.get("memory_commit");
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;
    const project = store.registerProject(resolve(cwd));
    const keep = makeStaleMemory(store, project.id, 1_000);
    const drop = makeStaleMemory(store, project.id, 2_000);
    const cancelled = makeStaleMemory(store, null, 3_000);
    const choices = ["Keep", "Drop", undefined];
    const prompts: string[] = [];
    const ctx = extensionContext(cwd, true, {
      select: async (_title: string, options: string[]) => {
        prompts.push(options.join("|"));
        return choices.shift();
      },
    });

    const result = await commitTool.execute("call-stale", { text: "new memory" }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(result.isError, false);
    assert.deepEqual(prompts, [
      "Keep|Drop",
      "Keep|Drop",
      "Keep|Drop",
    ]);
    assert.ok(keep.memory);
    assert.ok(drop.memory);
    assert.ok(cancelled.memory);
    assert.ok((store.getMemory(keep.memory.id)?.reviewed_at ?? 0) >= 1);
    assert.equal(store.getMemory(drop.memory.id), null);
    assert.equal(store.getMemory(cancelled.memory.id)?.reviewed_at, null);
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    if (previousStaleDays === undefined) delete process.env.MEMORY_STALE_DAYS;
    else process.env.MEMORY_STALE_DAYS = previousStaleDays;
    temp.cleanup();
  }
});

test("headless commit never prompts for stale memories", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  const previousStaleDays = process.env.MEMORY_STALE_DAYS;
  process.env.MEMORY_STALE_DAYS = "30";
  try {
    const { pi, tools } = makeMockPi();
    memoryExtension(pi);
    const commitTool = tools.get("memory_commit");
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;
    const project = store.registerProject(resolve(cwd));
    makeStaleMemory(store, project.id, 1_000);
    let selections = 0;
    const ctx = extensionContext(cwd, false, {
      select: async () => {
        selections += 1;
        return undefined;
      },
    });

    const result = await commitTool.execute("call-headless", { text: "headless commit" }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(result.isError, false);
    assert.equal(selections, 0);
    assert.equal(store.staleMemories({ projectId: project.id, staleDays: 30, limit: 10 }).length, 1);
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    if (previousStaleDays === undefined) delete process.env.MEMORY_STALE_DAYS;
    else process.env.MEMORY_STALE_DAYS = previousStaleDays;
    temp.cleanup();
  }
});

test("tokenize splits on whitespace and respects quotes", () => {
  assert.deepEqual(tokenize("hello world"), ["hello", "world"]);
  assert.deepEqual(tokenize('"hello world" foo'), ["hello world", "foo"]);
  assert.deepEqual(tokenize("'single quoted' bar"), ["single quoted", "bar"]);
});

test("parseRememberArgs parses text, kind, tags, and global", () => {
  const result = parseRememberArgs("My fact --kind fact --tag alpha --tag beta --global");
  assert.equal(result.text, "My fact");
  assert.equal(result.kind, "fact");
  assert.deepEqual(result.tags, ["alpha", "beta"]);
  assert.equal(result.global, true);

  const minimal = parseRememberArgs("simple memory");
  assert.equal(minimal.text, "simple memory");
  assert.equal(minimal.kind, undefined);
  assert.deepEqual(minimal.tags, []);
  assert.equal(minimal.global, false);

  assert.throws(() => parseRememberArgs(""), /must not be empty/);
  assert.throws(() => parseRememberArgs("--unknown"), /Unknown option/);
  assert.throws(() => parseRememberArgs("--kind invalid"), /Invalid --kind value/);
  assert.throws(() => parseRememberArgs("--tag"), /Missing --tag value/);
});

test("parseMemoryListArgs parses --all", () => {
  assert.deepEqual(parseMemoryListArgs(""), { all: false });
  assert.deepEqual(parseMemoryListArgs("list"), { all: false });
  assert.deepEqual(parseMemoryListArgs("list --all"), { all: true });
  assert.throws(() => parseMemoryListArgs("--unknown"), /Unknown option/);
  assert.throws(() => parseMemoryListArgs("unexpected"), /Unexpected argument/);
});

test("parseMemoryForgetArgs parses memory id", () => {
  assert.deepEqual(parseMemoryForgetArgs("42"), { id: 42 });
  assert.throws(() => parseMemoryForgetArgs(""), /Missing memory id/);
  assert.throws(() => parseMemoryForgetArgs("abc"), /Invalid memory id/);
  assert.throws(() => parseMemoryForgetArgs("-1"), /Invalid memory id/);
});

test("memory_commit and memory_recall are registered via pi.registerTool", () => {
  const { pi, tools, commands } = makeMockPi();
  memoryExtension(pi);

  assert.ok(tools.has("memory_commit"));
  assert.ok(tools.has("memory_recall"));

  const commitTool = tools.get("memory_commit");
  assert.equal(commitTool.name, "memory_commit");
  assert.ok(commitTool.description.includes("commit to memory"));

  const recallTool = tools.get("memory_recall");
  assert.equal(recallTool.name, "memory_recall");

  assert.ok(commands.has("remember"));
  assert.ok(commands.has("memory"));
});

test("memory_commit is confirmation-gated when UI is present", async () => {
  const { pi, tools } = makeMockPi();
  memoryExtension(pi);

  const commitTool = tools.get("memory_commit");
  let confirmed = false;
  const ctx: ExtensionToolContext = {
    hasUI: true,
    cwd: process.cwd(),
    ui: {
      confirm: async (_title: string, _message: string) => {
        confirmed = true;
        return true;
      },
      notify: () => {},
      select: async () => undefined,
      input: async () => undefined,
      onTerminalInput: () => () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: () => {},
      custom: async () => undefined as never,
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      editor: async () => undefined,
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      theme: {} as never,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    },
    mode: "tui",
    sessionManager: {} as never,
    modelRegistry: {} as never,
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
    tools: [],
    executeTool: async () => ({ toolCall: {} as never, result: {} as never, isError: false }),
  };

  const result = await commitTool.execute("call-1", { text: "Test fact" }, undefined, undefined, ctx);
  assert.equal(confirmed, true);
  assert.ok(result.content[0].text.includes("Committed") || result.content[0].text.includes("Already"));
});

test("memory_commit does not persist when confirmation is declined", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  try {
    const { pi, tools } = makeMockPi();
    memoryExtension(pi);
    const commitTool = tools.get("memory_commit");
    const ctx = {
      hasUI: true,
      cwd: process.cwd(),
      ui: {
        confirm: async () => false,
        notify: () => {},
        select: async () => undefined,
        input: async () => undefined,
        onTerminalInput: () => () => {},
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
        setWorkingIndicator: () => {},
        setHiddenThinkingLabel: () => {},
        setWidget: () => {},
        setFooter: () => {},
        setHeader: () => {},
        setTitle: () => {},
        custom: async () => undefined as never,
        pasteToEditor: () => {},
        setEditorText: () => {},
        getEditorText: () => "",
        editor: async () => undefined,
        addAutocompleteProvider: () => {},
        setEditorComponent: () => {},
        getEditorComponent: () => undefined,
        theme: {} as never,
        getAllThemes: () => [],
        getTheme: () => undefined,
        setTheme: () => ({ success: false }),
        getToolsExpanded: () => false,
        setToolsExpanded: () => {},
      },
      mode: "tui" as const,
      sessionManager: {} as never,
      modelRegistry: {} as never,
      model: undefined,
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => undefined,
      compact: () => {},
      getSystemPrompt: () => "",
      tools: [],
      executeTool: async () => ({ toolCall: {} as never, result: {} as never, isError: false }),
    } satisfies ExtensionToolContext;

    const result = await commitTool.execute("call-declined", { text: "Never persisted" }, undefined, undefined, ctx);
    assert.equal(result.details.cancelled, true);

    const store = MemoryStore.forPath(temp.path);
    assert.equal(store.recall({}).memories.length, 0);
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    temp.cleanup();
  }
});

test("memory_recall returns JSON with filtered results", async () => {
  const temp = temporaryDb();
  try {
    process.env.MEMORY_DB = temp.path;
    const { pi, tools } = makeMockPi();
    memoryExtension(pi);

    const recallTool = tools.get("memory_recall");
    const ctx: ExtensionToolContext = {
      hasUI: false,
      cwd: process.cwd(),
      ui: {
        confirm: async () => true,
        notify: () => {},
        select: async () => undefined,
        input: async () => undefined,
        onTerminalInput: () => () => {},
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
        setWorkingIndicator: () => {},
        setHiddenThinkingLabel: () => {},
        setWidget: () => {},
        setFooter: () => {},
        setHeader: () => {},
        setTitle: () => {},
        custom: async () => undefined as never,
        pasteToEditor: () => {},
        setEditorText: () => {},
        getEditorText: () => "",
        editor: async () => undefined,
        addAutocompleteProvider: () => {},
        setEditorComponent: () => {},
        getEditorComponent: () => undefined,
        theme: {} as never,
        getAllThemes: () => [],
        getTheme: () => undefined,
        setTheme: () => ({ success: false }),
        getToolsExpanded: () => false,
        setToolsExpanded: () => {},
      },
      mode: "print",
      sessionManager: {} as never,
      modelRegistry: {} as never,
      model: undefined,
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => undefined,
      compact: () => {},
      getSystemPrompt: () => "",
      tools: [],
      executeTool: async () => ({ toolCall: {} as never, result: {} as never, isError: false }),
    };

    // Seed a memory
    const store = MemoryStore.forPath(temp.path);
    const project = store.registerProject(ctx.cwd);
    store.commitMemory({ text: "Test recall", kind: "fact", tags: ["test"], projectId: project.id });

    const result = await recallTool.execute("call-2", { tags: ["test"] }, undefined, undefined, ctx);
    const parsed = JSON.parse(result.content[0].text);
    assert.ok(Array.isArray(parsed));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].text, "Test recall");

    store.close();
  } finally {
    delete process.env.MEMORY_DB;
    temp.cleanup();
  }
});

test("/remember command stores memory with kind, tags, and scope", async () => {
  const temp = temporaryDb();
  try {
    process.env.MEMORY_DB = temp.path;
    const { pi, commands } = makeMockPi();
    memoryExtension(pi);

    const rememberCmd = commands.get("remember");
    assert.ok(rememberCmd);

    const store = MemoryStore.forPath(temp.path);
    let notified = "";
    const ctx: ExtensionCommandContext = {
      hasUI: false,
      cwd: process.cwd(),
      ui: {
        confirm: async () => true,
        notify: (msg: string) => { notified = msg; },
        select: async () => undefined,
        input: async () => undefined,
        onTerminalInput: () => () => {},
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
        setWorkingIndicator: () => {},
        setHiddenThinkingLabel: () => {},
        setWidget: () => {},
        setFooter: () => {},
        setHeader: () => {},
        setTitle: () => {},
        custom: async () => undefined as never,
        pasteToEditor: () => {},
        setEditorText: () => {},
        getEditorText: () => "",
        editor: async () => undefined,
        addAutocompleteProvider: () => {},
        setEditorComponent: () => {},
        getEditorComponent: () => undefined,
        theme: {} as never,
        getAllThemes: () => [],
        getTheme: () => undefined,
        setTheme: () => ({ success: false }),
        getToolsExpanded: () => false,
        setToolsExpanded: () => {},
      },
      mode: "print",
      sessionManager: {} as never,
      modelRegistry: {} as never,
      model: undefined,
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => undefined,
      compact: () => {},
      getSystemPrompt: () => "",
      getSystemPromptOptions: () => ({ cwd: process.cwd() }),
      waitForIdle: async () => {},
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async () => ({ cancelled: true }),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {},
    };

    await rememberCmd.handler("My decision --kind decision --tag work --global", ctx);
    assert.ok(notified.includes("Committed") || notified.includes("Already"));

    const result = store.recall({ kind: "decision", tags: ["work"] });
    assert.equal(result.memories.length, 1);
    assert.equal(result.memories[0].text, "My decision");

    store.close();
  } finally {
    delete process.env.MEMORY_DB;
    temp.cleanup();
  }
});

test("/remember does not persist when confirmation is declined", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  try {
    const { pi, commands } = makeMockPi();
    memoryExtension(pi);
    const rememberCmd = commands.get("remember");
    let notified = "";
    const ctx = {
      hasUI: true,
      cwd: process.cwd(),
      ui: {
        confirm: async () => false,
        notify: (msg: string) => { notified = msg; },
        select: async () => undefined,
        input: async () => undefined,
        onTerminalInput: () => () => {},
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
        setWorkingIndicator: () => {},
        setHiddenThinkingLabel: () => {},
        setWidget: () => {},
        setFooter: () => {},
        setHeader: () => {},
        setTitle: () => {},
        custom: async () => undefined as never,
        pasteToEditor: () => {},
        setEditorText: () => {},
        getEditorText: () => "",
        editor: async () => undefined,
        addAutocompleteProvider: () => {},
        setEditorComponent: () => {},
        getEditorComponent: () => undefined,
        theme: {} as never,
        getAllThemes: () => [],
        getTheme: () => undefined,
        setTheme: () => ({ success: false }),
        getToolsExpanded: () => false,
        setToolsExpanded: () => {},
      },
      mode: "tui" as const,
      sessionManager: {} as never,
      modelRegistry: {} as never,
      model: undefined,
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => undefined,
      compact: () => {},
      getSystemPrompt: () => "",
      getSystemPromptOptions: () => ({ cwd: process.cwd() }),
      waitForIdle: async () => {},
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async () => ({ cancelled: true }),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {},
    } satisfies ExtensionCommandContext;

    await rememberCmd.handler("Never persisted", ctx);
    assert.equal(notified, "Cancelled.");

    const store = MemoryStore.forPath(temp.path);
    assert.equal(store.recall({}).memories.length, 0);
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    temp.cleanup();
  }
});

test("/memory list and /memory forget commands work", async () => {
  const temp = temporaryDb();
  try {
    process.env.MEMORY_DB = temp.path;
    const { pi, commands } = makeMockPi();
    memoryExtension(pi);

    const memoryCmd = commands.get("memory");
    assert.ok(memoryCmd);

    const store = MemoryStore.forPath(temp.path);
    const project = store.registerProject(process.cwd());
    const commit = store.commitMemory({ text: "To forget", projectId: project.id });

    let notified = "";
    const ctx: ExtensionCommandContext = {
      hasUI: false,
      cwd: process.cwd(),
      ui: {
        confirm: async () => true,
        notify: (msg: string) => { notified = msg; },
        select: async () => undefined,
        input: async () => undefined,
        onTerminalInput: () => () => {},
        setStatus: () => {},
        setWorkingMessage: () => {},
        setWorkingVisible: () => {},
        setWorkingIndicator: () => {},
        setHiddenThinkingLabel: () => {},
        setWidget: () => {},
        setFooter: () => {},
        setHeader: () => {},
        setTitle: () => {},
        custom: async () => undefined as never,
        pasteToEditor: () => {},
        setEditorText: () => {},
        getEditorText: () => "",
        editor: async () => undefined,
        addAutocompleteProvider: () => {},
        setEditorComponent: () => {},
        getEditorComponent: () => undefined,
        theme: {} as never,
        getAllThemes: () => [],
        getTheme: () => undefined,
        setTheme: () => ({ success: false }),
        getToolsExpanded: () => false,
        setToolsExpanded: () => {},
      },
      mode: "print",
      sessionManager: {} as never,
      modelRegistry: {} as never,
      model: undefined,
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => undefined,
      compact: () => {},
      getSystemPrompt: () => "",
      getSystemPromptOptions: () => ({ cwd: process.cwd() }),
      waitForIdle: async () => {},
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async () => ({ cancelled: true }),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {},
    };

    await memoryCmd.handler("list", ctx);
    assert.ok(notified.includes("To forget"));

    await memoryCmd.handler(`forget ${commit.id}`, ctx);
    assert.ok(notified.includes("Forgot"));

    const after = store.recall({ projectId: project.id });
    assert.equal(after.memories.length, 0);

    store.close();
  } finally {
    delete process.env.MEMORY_DB;
    temp.cleanup();
  }
});
test("staleness sweep prompt names the memory being reviewed", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  const previousStaleDays = process.env.MEMORY_STALE_DAYS;
  process.env.MEMORY_STALE_DAYS = "30";
  try {
    const { pi, tools } = makeMockPi();
    memoryExtension(pi);
    const commitTool = tools.get("memory_commit");
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;
    const project = store.registerProject(resolve(cwd));
    const stale = makeStaleMemory(store, project.id, 1_000);
    const titles: string[] = [];
    const ctx = extensionContext(cwd, true, {
      select: async (title: string) => {
        titles.push(title);
        return "Keep";
      },
    });

    await commitTool.execute("call-sweep-title", { text: "new memory" }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(titles.length, 1);
    assert.ok(titles[0].includes(stale.memory!.text), `title should name the memory, got: ${titles[0]}`);
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    if (previousStaleDays === undefined) delete process.env.MEMORY_STALE_DAYS;
    else process.env.MEMORY_STALE_DAYS = previousStaleDays;
    temp.cleanup();
  }
});

test("memory_recall without args returns only current project and global memories", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  try {
    const { pi, tools } = makeMockPi();
    memoryExtension(pi);
    const recallTool = tools.get("memory_recall");
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;
    const project = store.registerProject(resolve(cwd));
    const other = store.registerProject(resolve(cwd, "other-project"));
    store.commitMemory({ text: "project memory", projectId: project.id });
    store.commitMemory({ text: "global memory", global: true });
    store.commitMemory({ text: "other project memory", projectId: other.id });

    const ctx = extensionContext(cwd, false);
    const result = await recallTool.execute("call-recall", {}, undefined, undefined, ctx);
    const texts = JSON.parse(result.content[0].text as string).map((m: { text: string }) => m.text).sort();
    assert.deepEqual(texts, ["global memory", "project memory"]);
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    temp.cleanup();
  }
});

test("invalid MEMORY_STALE_DAYS notifies at session start and disables the sweep", async () => {
  const temp = temporaryDb();
  const previousDb = process.env.MEMORY_DB;
  process.env.MEMORY_DB = temp.path;
  const previousStaleDays = process.env.MEMORY_STALE_DAYS;
  process.env.MEMORY_STALE_DAYS = "bogus";
  try {
    const { pi, tools, handlers } = makeMockPi();
    memoryExtension(pi);
    const commitTool = tools.get("memory_commit");
    const store = MemoryStore.forPath(temp.path);
    const cwd = temp.cleanupDir;
    const project = store.registerProject(resolve(cwd));
    makeStaleMemory(store, project.id, 1_000);
    const notifications: string[] = [];
    const ctx = extensionContext(cwd, true, {
      notify: (message: string) => notifications.push(message),
      select: async () => {
        throw new Error("sweep must be disabled");
      },
    });

    const start = handlers.get("session_start")![0];
    start({}, ctx);
    await commitTool.execute("call-no-sweep", { text: "new memory" }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));

    assert.ok(notifications.some((n) => n.includes("MEMORY_STALE_DAYS")));
    store.close();
  } finally {
    if (previousDb === undefined) delete process.env.MEMORY_DB;
    else process.env.MEMORY_DB = previousDb;
    if (previousStaleDays === undefined) delete process.env.MEMORY_STALE_DAYS;
    else process.env.MEMORY_STALE_DAYS = previousStaleDays;
    temp.cleanup();
  }
});
