/**
 * Uses the package as a user gets it: packs it, installs the tarball in an
 * empty project with npm, imports every entry point, runs the `ekto`
 * command and typechecks a file that imports the types.
 *
 * It needs a build and the npm registry, so it only runs with
 * `EKTO_PACKAGE_TEST=1`; `pnpm pack:check` builds and sets it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const run = (command: string, args: readonly string[], cwd: string): string =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

test("the packed package installs and works in an empty project", {
  skip: !process.env.EKTO_PACKAGE_TEST,
}, () => {
  const temp = mkdtempSync(join(tmpdir(), "ekto-package-"));
  try {
    const packed = join(temp, "packed");
    const app = join(temp, "app");
    mkdirSync(packed);
    mkdirSync(app);
    run("pnpm", ["pack", "--pack-destination", packed], root);
    const [tarball = "", ...others] = readdirSync(packed);
    assert.match(tarball, /\.tgz$/);
    assert.deepEqual(others, []);

    writeFileSync(
      join(app, "package.json"),
      JSON.stringify({ name: "app", private: true, type: "module" }),
    );
    // The drivers are optional peers: pg is installed because
    // ekto/postgres imports it, sqlite3 is not because ekto/sqlite only
    // loads it when a Repo is made.
    run(
      "npm",
      [
        "install",
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
        join(packed, tarball),
        `kysely@${manifest.devDependencies.kysely}`,
        `pg@${manifest.devDependencies.pg}`,
        `@types/pg@${manifest.devDependencies["@types/pg"]}`,
        `@types/node@${manifest.devDependencies["@types/node"]}`,
      ],
      app,
    );

    // No test and no source file is in the package.
    const files = readdirSync(join(app, "node_modules/ekto"), {
      recursive: true,
      encoding: "utf8",
    });
    assert.deepEqual(
      files.filter((f) => /\.test(-helper)?\.|^src\//.test(f)),
      [],
    );

    // Every entry point of package.json loads.
    const entries = Object.keys(manifest.exports).map((key) =>
      join("ekto", key),
    );
    assert.equal(entries.length, 5);
    writeFileSync(
      join(app, "load.js"),
      `${entries
        .map((entry, i) => `import * as m${i} from "${entry}";`)
        .join("\n")}
const sizes = [${entries.map((_, i) => `Object.keys(m${i}).length`).join(", ")}];
if (sizes.some((size) => size === 0)) throw new Error("an empty entry");
console.log(typeof m0.cast, typeof m0.schema);
`,
    );
    assert.equal(run("node", ["load.js"], app).trim(), "function function");

    // The command runs through its bin link.
    const help = run(join(app, "node_modules/.bin/ekto"), ["--help"], app);
    assert.match(help, /^usage: ekto <command>/);

    // The types resolve for a TypeScript user.
    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          strict: true,
          noEmit: true,
          types: ["node"],
        },
        include: ["use.ts"],
      }),
    );
    writeFileSync(
      join(app, "use.ts"),
      `import { type Changeset, cast, queries, type Repo, schema } from "ekto";
import { type EktoConfig, migration } from "ekto/migrate";
import { postgres } from "ekto/postgres";
import { sqlite } from "ekto/sqlite";
import * as testing from "ekto/testing";

// A name the package does not have must be an error, so the types are real.
// @ts-expect-error
import { notInEkto } from "ekto";

export type { Changeset, EktoConfig, Repo };
export { cast, migration, notInEkto, postgres, queries, schema, sqlite, testing };
`,
    );
    run(join(root, "node_modules/.bin/tsc"), ["-p", app], app);
  } catch (error) {
    const { stdout = "", stderr = "" } = error as {
      stdout?: string;
      stderr?: string;
    };
    if (stdout || stderr) console.error(`${stdout}\n${stderr}`);
    throw error;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
