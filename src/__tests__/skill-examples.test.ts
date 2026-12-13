import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const gate = join(repositoryRoot, "scripts/typecheck-skill-examples.mjs");
const skill = join(repositoryRoot, "skills/base-error");
const copies: string[] = [];

afterAll(() => {
  for (const copy of copies) rmSync(copy, { recursive: true, force: true });
});

/** A copy of the skill in which `edit` changed one reference file. */
function skillWith(file: string, edit: (markdown: string) => string): string {
  const copy = mkdtempSync(join(tmpdir(), "skill-examples-"));
  copies.push(copy);
  cpSync(skill, copy, { recursive: true });
  const path = join(copy, file);
  writeFileSync(path, edit(readFileSync(path, "utf8")));
  return copy;
}

function runGate(skillDirectory: string): {
  status: number | null;
  output: string;
} {
  const result = spawnSync(process.execPath, [gate, skillDirectory], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const typeErrorBlock =
  '\n```ts\nconst probeValue: number = "not a number";\n```\n';

describe("the type check of the skill examples", () => {
  it("passes for the examples of the skill", () => {
    const { status, output } = runGate(skill);

    expect(output).toMatch(/25 ts blocks/);
    expect(status).toBe(0);
  });

  it("fails for a type error in a block and names the line in the Markdown file", () => {
    const copy = skillWith(
      "references/public-error.md",
      (markdown) => markdown + typeErrorBlock,
    );
    const lines = readFileSync(
      join(copy, "references/public-error.md"),
      "utf8",
    ).split("\n");
    const probeLine =
      lines.findIndex((line) => line.includes("probeValue")) + 1;

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toContain(
      `references/public-error.md:${probeLine} error TS`,
    );
  });

  it("fails for a renamed API of the library, a name that no block and no prelude declares", () => {
    const copy = skillWith("references/public-error.md", (markdown) =>
      markdown.replace("definePublicErrors({", "definePublicErrorz({"),
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toContain("definePublicErrorz");
  });

  it("fails for a wrong argument to an API of the library", () => {
    const copy = skillWith("references/catalogs-and-classes.md", (markdown) =>
      markdown.replace("retryable: false,", 'retryable: "no",'),
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(
      /references\/catalogs-and-classes\.md:\d+ error TS\d+/,
    );
  });

  it("fails for a type error in a block with a return at the top level", () => {
    const copy = skillWith("references/handling-caught-errors.md", (markdown) =>
      markdown.replace(
        /```ts\n/,
        '```ts\nconst probeValue: number = "not a number";\n',
      ),
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(
      /references\/handling-caught-errors\.md:\d+ error TS\d+/,
    );
  });

  it("fails for a type error in a block of SKILL.md", () => {
    const copy = skillWith("SKILL.md", (markdown) => markdown + typeErrorBlock);

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(/SKILL\.md:\d+ error TS\d+/);
  });
});
