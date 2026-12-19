import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  DEFAULT_CONFIG_YAML,
  initConfigFile,
  loadConfig,
  normalizeSteps,
  resolveConfigPath,
} from "../src/config";
import { OnCompleteConfigSchema, TranscriberConfigSchema } from "../src/schemas";
import { parse as parseYaml } from "yaml";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cassette-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("resolveConfigPath", () => {
  test("uses XDG_CONFIG_HOME when set", () => {
    const result = resolveConfigPath({
      XDG_CONFIG_HOME: "/tmp/myxdg",
      HOME: "/Users/example",
    } as NodeJS.ProcessEnv);
    expect(result).toBe("/tmp/myxdg/cassette/config.yaml");
  });

  test("falls back to HOME/.config", () => {
    const result = resolveConfigPath({
      HOME: "/Users/example",
    } as NodeJS.ProcessEnv);
    expect(result).toBe("/Users/example/.config/cassette/config.yaml");
  });
});

describe("loadConfig", () => {
  test("applies defaults from schema", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      [
        "watch:",
        "  root_dir: /tmp/meetings",
        "transcript:",
        "  path: $.items[*]",
        "prompt: hello",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig(configPath);
    expect(config.watch.stable_window_ms).toBe(3000);
    expect(config.output.markdown_suffix).toBe(".md");
    expect(config.failure.failed_dir_name).toBe("_failed");
    expect(config.llm.retries).toBe(5);
    expect(config.llm.retry_delay_ms).toBe(5000);
  });

  test("throws on invalid schema", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    // watch.root_dir is required and has no default
    await writeFile(configPath, "watch: {}\nprompt: x\n", "utf8");
    await expect(loadConfig(configPath)).rejects.toThrow();
  });

  test("loads a config with only root_dir and prompt", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(configPath, "watch:\n  root_dir: /tmp\nprompt: x\n", "utf8");
    const config = await loadConfig(configPath);
    expect(config.transcript.path).toBe("$[*]");
    expect(config.steps[0]!.prompt).toBe("x");
  });

  test("supports loading from XDG default location", async () => {
    const dir = await makeTempDir();
    const configRoot = path.join(dir, "xdg");
    const configDir = path.join(configRoot, "cassette");
    await mkdir(configDir, { recursive: true });
    const defaultPath = path.join(configDir, "config.yaml");
    await writeFile(
      defaultPath,
      ["watch:", `  root_dir: ${dir}`, "transcript:", "  path: $.rows[*]", "prompt: hi"].join("\n"),
      "utf8",
    );

    const originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configRoot;
    try {
      const loaded = await loadConfig();
      expect(loaded.watch.root_dir).toBe(dir);
    } finally {
      if (originalXdg === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = originalXdg;
      }
    }
  });
});

describe("loadConfig tilde expansion", () => {
  test("expands tilde in root_dir", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      [
        "watch:",
        "  root_dir: ~/Documents/meetings",
        "transcript:",
        "  path: $.items[*]",
        "prompt: hello",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig(configPath);
    expect(config.watch.root_dir).not.toContain("~");
    expect(config.watch.root_dir).toBe(path.join(os.homedir(), "Documents/meetings"));
  });

  test("expands tilde in intake.source_dir", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      [
        "watch:",
        "  root_dir: /tmp/meetings",
        "intake:",
        "  source_dir: ~/Downloads",
        "prompt: hi",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig(configPath);
    expect(config.intake!.source_dir).toBe(path.join(os.homedir(), "Downloads"));
  });

  test("leaves absolute root_dir unchanged", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      [
        "watch:",
        "  root_dir: /tmp/meetings",
        "transcript:",
        "  path: $.items[*]",
        "prompt: hello",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig(configPath);
    expect(config.watch.root_dir).toBe("/tmp/meetings");
  });

  test("expands tilde-only root_dir passed as string", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    // Use quoted "~" to prevent YAML from parsing it as null
    await writeFile(
      configPath,
      ["watch:", '  root_dir: "~"', "transcript:", "  path: $.items[*]", "prompt: hello"].join(
        "\n",
      ),
      "utf8",
    );

    const config = await loadConfig(configPath);
    expect(config.watch.root_dir).toBe(os.homedir());
  });
});

describe("normalizeSteps", () => {
  test("step overrides retain the configured provider and budget unless explicitly changed", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      llm: {
        base_url: "https://example.org/v1",
        model: "custom",
        max_tokens: 8000,
        reasoning_effort: "low",
      },
      steps: [
        { name: "clean", prompt: "clean", chunk_chars: 12000, llm: { reasoning_effort: "none" } },
        {
          name: "summary",
          prompt: "summarize",
          llm: { temperature: null, reasoning_effort: null },
        },
      ],
    });
    expect(config.llm.reasoning_effort).toBe("low");
    expect(config.steps![0]!.chunk_chars).toBe(12000);
    expect(config.steps![0]!.llm).toEqual({ reasoning_effort: "none" });
    expect(config.steps![1]!.llm).toEqual({ temperature: null, reasoning_effort: null });
  });

  test("rejects invalid reasoning levels, chunk sizes and chunking downstream steps", () => {
    const step = { name: "clean", prompt: "clean" };
    const config = { watch: { root_dir: "/tmp" }, steps: [step] };
    expect(() =>
      TranscriberConfigSchema.parse({ ...config, llm: { reasoning_effort: "off" } }),
    ).toThrow();
    for (const chunk_chars of [0, -1, 1000.5]) {
      expect(() =>
        TranscriberConfigSchema.parse({ ...config, steps: [{ ...step, chunk_chars }] }),
      ).toThrow();
    }
    expect(() =>
      TranscriberConfigSchema.parse({ ...config, steps: [step, { ...step, chunk_chars: 12000 }] }),
    ).toThrow("chunk_chars");
  });

  function makeBase() {
    return TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      prompt: "clean this",
    });
  }

  test("bare prompt converts to single-step array with name 'default'", () => {
    const config = makeBase();
    const resolved = normalizeSteps(config);
    expect(resolved.steps).toHaveLength(1);
    expect(resolved.steps[0]!.name).toBe("default");
    expect(resolved.steps[0]!.prompt).toBe("clean this");
    expect("prompt" in resolved).toBe(false);
  });

  test("steps array passes through unchanged", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [
        { name: "clean", prompt: "clean it", suffix: ".cleaned.md" },
        { name: "summarize", prompt: "summarize it", suffix: ".summary.md" },
      ],
    });
    const resolved = normalizeSteps(config);
    expect(resolved.steps).toHaveLength(2);
    expect(resolved.steps[0]!.name).toBe("clean");
    expect(resolved.steps[1]!.name).toBe("summarize");
  });

  test("duplicate suffix across steps throws", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [
        { name: "first", prompt: "do first", suffix: ".cleaned.md" },
        { name: "second", prompt: "do second", suffix: ".cleaned.md" },
      ],
    });
    expect(() => normalizeSteps(config)).toThrow("Duplicate step suffix");
  });

  test("a step whose suffix equals output.markdown_suffix collides with the default step", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [
        { name: "clean", prompt: "do first" },
        { name: "summary", prompt: "do second", suffix: ".md" },
      ],
    });
    expect(() => normalizeSteps(config)).toThrow("Duplicate step suffix");
  });

  test("two steps both omitting suffix (using default) throws", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [
        { name: "first", prompt: "do first" },
        { name: "second", prompt: "do second" },
      ],
    });
    expect(() => normalizeSteps(config)).toThrow("Duplicate step suffix");
  });

  test("per-step llm overrides are preserved", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [{ name: "clean", prompt: "clean it", llm: { model: "gpt-4o", temperature: 0.5 } }],
    });
    const resolved = normalizeSteps(config);
    expect(resolved.steps[0]!.llm?.model).toBe("gpt-4o");
    expect(resolved.steps[0]!.llm?.temperature).toBe(0.5);
  });

  test("null temperature can omit the request parameter globally or per step", () => {
    const config = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      llm: { temperature: 0.5 },
      steps: [
        { name: "clean", prompt: "clean it" },
        {
          name: "summarize",
          prompt: "summarize it",
          suffix: ".summary.md",
          llm: { temperature: null },
        },
      ],
    });
    const resolved = normalizeSteps(config);
    expect(resolved.llm.temperature).toBe(0.5);
    expect(resolved.steps[1]!.llm?.temperature).toBeNull();
    expect(
      TranscriberConfigSchema.parse({
        watch: { root_dir: "/tmp/meetings" },
        prompt: "clean it",
        llm: { temperature: null },
      }).llm.temperature,
    ).toBeNull();
    expect(
      TranscriberConfigSchema.parse({
        watch: { root_dir: "/tmp/meetings" },
        prompt: "clean it",
      }).llm.temperature,
    ).toBe(0.1);
  });
});

describe("schema validation - prompt/steps mutual exclusion", () => {
  const base = {
    watch: { root_dir: "/tmp/meetings" },
    transcript: { path: "$.segments[*]" },
  };

  test("both prompt and steps present throws", () => {
    expect(() =>
      TranscriberConfigSchema.parse({
        ...base,
        prompt: "a prompt",
        steps: [{ name: "s", prompt: "step prompt" }],
      }),
    ).toThrow();
  });

  test("neither prompt nor steps present throws", () => {
    expect(() => TranscriberConfigSchema.parse(base)).toThrow();
  });

  test("only prompt is valid", () => {
    expect(() => TranscriberConfigSchema.parse({ ...base, prompt: "just a prompt" })).not.toThrow();
  });

  test("only steps is valid", () => {
    expect(() =>
      TranscriberConfigSchema.parse({
        ...base,
        steps: [{ name: "s", prompt: "step prompt" }],
      }),
    ).not.toThrow();
  });
});

describe("loadConfig normalization", () => {
  test("bare prompt config normalizes to steps array", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      [
        "watch:",
        "  root_dir: /tmp/meetings",
        "transcript:",
        "  path: $.items[*]",
        "prompt: hello",
      ].join("\n"),
      "utf8",
    );
    const config = await loadConfig(configPath);
    expect(config.steps).toHaveLength(1);
    expect(config.steps[0]!.name).toBe("default");
    expect(config.steps[0]!.prompt).toBe("hello");
    expect("prompt" in config).toBe(false);
  });

  test("steps config loads correctly", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      [
        "watch:",
        "  root_dir: /tmp/meetings",
        "transcript:",
        "  path: $.items[*]",
        "steps:",
        "  - name: clean",
        "    prompt: clean the transcript",
        "    suffix: .cleaned.md",
        "  - name: summarize",
        "    prompt: summarize it",
        "    suffix: .summary.md",
      ].join("\n"),
      "utf8",
    );
    const config = await loadConfig(configPath);
    expect(config.steps).toHaveLength(2);
    expect(config.steps[0]!.suffix).toBe(".cleaned.md");
    expect(config.steps[1]!.suffix).toBe(".summary.md");
  });
});

describe("on_complete schema", () => {
  test("validates and applies timeout_ms default", () => {
    const result = OnCompleteConfigSchema.parse({ command: "echo done" });
    expect(result.command).toBe("echo done");
    expect(result.timeout_ms).toBe(10000);
  });

  test("accepts explicit timeout_ms", () => {
    const result = OnCompleteConfigSchema.parse({ command: "echo done", timeout_ms: 5000 });
    expect(result.timeout_ms).toBe(5000);
  });

  test("rejects empty command", () => {
    expect(() => OnCompleteConfigSchema.parse({ command: "" })).toThrow();
  });

  test("on_complete is optional in TranscriberConfigSchema", () => {
    expect(() =>
      TranscriberConfigSchema.parse({
        watch: { root_dir: "/tmp/meetings" },
        transcript: { path: "$.segments[*]" },
        prompt: "clean this",
      }),
    ).not.toThrow();
  });

  test("on_complete is accepted in TranscriberConfigSchema", () => {
    const result = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      prompt: "clean this",
      on_complete: { command: "echo done" },
    });
    expect(result.on_complete?.command).toBe("echo done");
    expect(result.on_complete?.timeout_ms).toBe(10000);
  });
});

describe("step notify field", () => {
  test("notify is absent when omitted", () => {
    const result = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [{ name: "clean", prompt: "clean it" }],
    });
    expect(result.steps?.[0]?.notify).toBeUndefined();
  });

  test("notify: true is preserved", () => {
    const result = TranscriberConfigSchema.parse({
      watch: { root_dir: "/tmp/meetings" },
      transcript: { path: "$.segments[*]" },
      steps: [{ name: "clean", prompt: "clean it", notify: true }],
    });
    expect(result.steps?.[0]?.notify).toBe(true);
  });
});

describe("initConfigFile", () => {
  test("creates a new config file", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "cassette", "config.yaml");
    const result = await initConfigFile(configPath);
    expect(result).toBe("created");
    const content = await readFile(configPath, "utf8");
    expect(content).toContain("watch:");
    expect(content).toContain("prompt:");
  });

  test("does not overwrite existing config unless forced", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    await writeFile(
      configPath,
      "prompt: custom\nwatch:\n  root_dir: /tmp\ntranscript:\n  path: $.x\n",
      "utf8",
    );

    const first = await initConfigFile(configPath);
    expect(first).toBe("exists");
    const untouched = await readFile(configPath, "utf8");
    expect(untouched).toContain("custom");

    const second = await initConfigFile(configPath, { force: true });
    expect(second).toBe("overwritten");
    const overwritten = await readFile(configPath, "utf8");
    expect(overwritten).toBe(DEFAULT_CONFIG_YAML);
  });
});

describe("shipped config templates", () => {
  test("DEFAULT_CONFIG_YAML parses against the schema", () => {
    expect(TranscriberConfigSchema.safeParse(parseYaml(DEFAULT_CONFIG_YAML)).success).toBe(true);
  });

  test("config.example.yaml parses against the schema", async () => {
    const text = await readFile(path.join(import.meta.dir, "..", "config.example.yaml"), "utf8");
    expect(TranscriberConfigSchema.safeParse(parseYaml(text)).success).toBe(true);
  });
});
