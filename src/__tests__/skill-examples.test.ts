import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

/** A copy of the skill in which `edit` changed one Markdown file. */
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

/** The line of the first line that holds `text`, counted from 1. */
function lineOf(directory: string, file: string, text: string): number {
  const lines = readFileSync(join(directory, file), "utf8").split("\n");
  return lines.findIndex((line) => line.includes(text)) + 1;
}

/** The number of ts blocks of the skill, from its opening fences. */
function tsBlocksOfTheSkill(): number {
  return [
    "SKILL.md",
    ...readdirSync(join(skill, "references")).map(
      (name) => `references/${name}`,
    ),
  ]
    .map((file) => readFileSync(join(skill, file), "utf8"))
    .join("\n")
    .split("\n")
    .filter((line) => /^```ts\s*$/.test(line)).length;
}

const typeErrorBlock =
  '\n```ts\nconst probeValue: number = "not a number";\n```\n';

// Each run of the gate builds two TypeScript programs.
describe("the type check of the skill examples", { timeout: 60_000 }, () => {
  it("passes for the examples of the skill", () => {
    const { status, output } = runGate(skill);

    expect(output).toContain(`checked ${tsBlocksOfTheSkill()} ts blocks`);
    expect(status).toBe(0);
  });

  it("fails for a type error in a block and names the line in the Markdown file", () => {
    const copy = skillWith(
      "references/public-error.md",
      (markdown) => markdown + typeErrorBlock,
    );
    const probeLine = lineOf(copy, "references/public-error.md", "probeValue");

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toContain(
      `references/public-error.md:${probeLine} error TS`,
    );
  });

  it("fails for a renamed API of the library, a name that no block and no application context declares", () => {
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

    const probeLine = lineOf(
      copy,
      "references/handling-caught-errors.md",
      "probeValue",
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toContain(
      `references/handling-caught-errors.md:${probeLine} error TS`,
    );
  });

  it("fails for a type error in a block of SKILL.md", () => {
    const copy = skillWith("SKILL.md", (markdown) => markdown + typeErrorBlock);

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(/SKILL\.md:\d+ error TS\d+/);
  });

  it.each([
    ["a ts fence with an info string", "```ts title=example.ts"],
    ["a typescript fence", "```typescript"],
    ["an indented ts fence", "   ```ts"],
  ])("fails for %s, which it would not check", (_name, fence) => {
    const copy = skillWith(
      "references/public-error.md",
      (markdown) => `${markdown}\n${fence}\nconst probeValue = 1;\n\`\`\`\n`,
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toContain("references/public-error.md");
    expect(output).toMatch(/fence/);
  });

  it("fails for a ts block without a closing fence", () => {
    const copy = skillWith(
      "references/public-error.md",
      (markdown) => `${markdown}\n\`\`\`ts\nconst probeValue = 1;\n`,
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(/references\/public-error\.md:\d+ .*closing fence/);
  });

  it("fails when two blocks of one file export the name that a third block uses", () => {
    const copy = skillWith(
      "references/catalogs-and-classes.md",
      (markdown) =>
        `${markdown}\n\`\`\`ts\nexport const OrderErrors = 1;\n\`\`\`\n`,
    );

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(/OrderErrors: more than one block of .* exports it/);
  });

  it("fails for a skill without a ts block", () => {
    const copy = mkdtempSync(join(tmpdir(), "skill-examples-"));
    copies.push(copy);
    writeFileSync(join(copy, "SKILL.md"), "# A skill\n\nNo code.\n");

    const { status, output } = runGate(copy);

    expect(status).toBe(1);
    expect(output).toMatch(/no ts block/);
  });
});
