/**
 * Typechecks the TypeScript examples of the README and the guides against
 * the source, so an example cannot keep a name the API no longer has.
 *
 * Each `ts` code block is compiled as a module of its own. Examples are
 * fragments, so names they do not declare are not errors: one that ekto
 * exports is imported for the block, `repo` is declared as a Repo, and the
 * rest (the application's `Post`, `params`…) are left unchecked. A block
 * that cannot be compiled is skipped with `<!-- no-check -->` on the line
 * before it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const top = join(root, ".doc-examples");
// Deep enough that an example's `../src/repo.ts` finds no file of ours.
const work = join(top, "a", "b", "c");

const ENTRIES = {
  ekto: "src/index.ts",
  "ekto/migrate": "src/migrate/index.ts",
  "ekto/postgres": "src/postgres/index.ts",
  "ekto/sqlite": "src/sqlite/index.ts",
  "ekto/testing": "src/testing/index.ts",
} as const;

/**
 * The names an entry point exports, read from its source, and whether each
 * is only a type.
 */
function exportedNames(file: string): Map<string, "type" | "value"> {
  const text = readFileSync(join(root, file), "utf8");
  const names = new Map<string, "type" | "value">();
  for (const [, all, list = ""] of text.matchAll(/export (type )?\{([^}]*)\}/g))
    for (const part of list.split(",")) {
      const [, one, name] =
        /^\s*(type\s+)?(?:\w+\s+as\s+)?(\w+)\s*$/.exec(part) ?? [];
      if (name) names.set(name, all || one ? "type" : "value");
    }
  for (const [, kind = "", name = ""] of text.matchAll(
    /^export (?:async )?(function|const|class|interface|type) (\w+)/gm,
  ))
    names.set(name, kind === "interface" || kind === "type" ? "type" : "value");
  for (const [, name = ""] of text.matchAll(/^export \* as (\w+) from/gm))
    names.set(name, "value");
  return names;
}

interface Block {
  /** The Markdown file, relative to the repository. */
  readonly doc: string;
  /** The line of the block's opening fence, from 1. */
  readonly line: number;
  readonly code: string;
  /** The file it is compiled as, relative to the work folder. */
  readonly file: string;
}

function blocks(doc: string): Block[] {
  const lines = readFileSync(join(root, doc), "utf8").split("\n");
  const found: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^```(ts|typescript)\s*$/.test(lines[i] ?? "")) continue;
    const start = i;
    const code: string[] = [];
    for (i++; i < lines.length && !/^```\s*$/.test(lines[i] ?? ""); i++)
      code.push(lines[i] ?? "");
    if (/<!--\s*no-check\s*-->/.test(lines[start - 1] ?? "")) continue;
    found.push({
      doc,
      line: start + 1,
      code: code.join("\n"),
      file: `${doc.replace(/[^A-Za-z0-9]+/g, "-")}-${start + 1}.ts`,
    });
  }
  return found;
}

interface Problem {
  readonly file: string;
  readonly line: number;
  readonly code: number;
  readonly message: string;
}

/**
 * Errors that only say the block is a fragment: names and modules it does
 * not declare (2304, 2307, 2552, 2503, 2580, 2582, 2591, 2593, 18004),
 * parameters whose type would come from them (7006, 7031, 7034, 7005,
 * 7053), `unknown` values the surrounding code would have narrowed (18046),
 * returns and awaits outside the function they belong to (1108, 1308, 1375,
 * 1378), and two files shown in one block (2528, 2323).
 */
const FRAGMENT = new Set([
  2304, 2307, 2552, 2503, 2580, 2582, 2591, 2593, 18004, 7006, 7031, 7034, 7005,
  7053, 18046, 1108, 1308, 1375, 1378, 2528, 2323,
]);

function compile(sources: ReadonlyMap<string, string>): Problem[] {
  for (const [file, source] of sources) writeFileSync(join(work, file), source);
  const tsc = join(root, "node_modules/.bin/tsc");
  const result = spawnSync(tsc, ["-p", work, "--pretty", "false"], {
    cwd: root,
    encoding: "utf8",
  });
  const problems: Problem[] = [];
  for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
    const match = /^(.+?)\((\d+),\d+\): error TS(\d+): (.*)$/.exec(line);
    if (!match) {
      assert.ok(!/error TS\d+/.test(line), `tsc failed: ${line}`);
      continue;
    }
    const file = relative(work, join(root, match[1] ?? ""));
    if (!sources.has(file)) assert.fail(`tsc: ${line}`);
    problems.push({
      file,
      line: Number(match[2]),
      code: Number(match[3]),
      message: match[4] ?? "",
    });
  }
  return problems;
}

test("the examples of the README and the guides typecheck", () => {
  const docs = ["README.md", ...globSync("guides/**/*.md", { cwd: root })];
  const all = docs.sort().flatMap(blocks);
  assert.ok(all.length > 100, `found only ${all.length} examples`);

  const exported = Object.entries(ENTRIES).map(
    ([entry, file]) => [entry, exportedNames(file)] as const,
  );
  rmSync(top, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    writeFileSync(
      join(work, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, "tsconfig.json"),
        compilerOptions: {
          noEmit: true,
          rootDir: root,
          moduleDetection: "force",
          // The examples are checked as a project with `strict` alone.
          noUncheckedIndexedAccess: false,
          declaration: false,
          declarationMap: false,
          sourceMap: false,
          noUnusedLocals: false,
          paths: Object.fromEntries(
            Object.entries(ENTRIES).map(([entry, file]) => [
              entry,
              [join(root, file)],
            ]),
          ),
        },
        include: ["*.ts"],
      }),
    );
    // The block keeps its lines: line 1 holds what is declared for it, and
    // its code starts on the line after its fence.
    const source = (block: Block, preamble: string) =>
      `${preamble}${"\n".repeat(block.line)}${block.code}\n`;
    const first = compile(new Map(all.map((b) => [b.file, source(b, "")])));

    // Declare what each block uses of ekto without importing it.
    const preambles = new Map<string, string>();
    for (const block of all) {
      const missing = new Set(
        first
          .filter(
            (p) =>
              p.file === block.file && (p.code === 2304 || p.code === 18004),
          )
          .map((p) => /(?:name|property) '(\w+)'/.exec(p.message)?.[1] ?? ""),
      );
      const parts: string[] = [];
      for (const name of missing) {
        const [entry, names] =
          exported.find(([, names]) => names.has(name)) ?? [];
        if (entry)
          parts.push(
            `import { ${names?.get(name) === "type" ? "type " : ""}${name} } from "${entry}";`,
          );
        else if (name === "repo")
          parts.push('declare const repo: import("ekto").Repo;');
      }
      preambles.set(block.file, parts.join(" "));
    }
    const second = compile(
      new Map(all.map((b) => [b.file, source(b, preambles.get(b.file) ?? "")])),
    );

    const byFile = new Map(all.map((b) => [b.file, b]));
    const failures = second
      .filter((p) => !FRAGMENT.has(p.code))
      .map((p) => {
        const block = byFile.get(p.file) as Block;
        return `${block.doc}:${p.line} TS${p.code}: ${p.message}`;
      });
    assert.deepEqual(failures, []);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
