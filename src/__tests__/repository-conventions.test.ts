import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import * as serializerMarkers from "../errors/serializer-markers.js";
import { longSentenceBaseline } from "./long-sentences.fixture.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

/** Tracked files plus new files that git does not ignore. */
function repositoryFiles(): string[] {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: repositoryRoot, encoding: "utf8" },
  )
    .split("\n")
    .filter((path) => path !== "")
    .filter((path) => {
      try {
        readFileSync(`${repositoryRoot}/${path}`);
        return true;
      } catch {
        return false;
      }
    });
}

function readRepositoryFile(path: string): string {
  return readFileSync(`${repositoryRoot}/${path}`, "utf8");
}

/** A source archive has no .git, so the suites below skip there. */
const insideGitCheckout = (() => {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: repositoryRoot,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
})();

const files = insideGitCheckout ? repositoryFiles() : [];
const sourceFiles = files.filter(
  (path) =>
    path.startsWith("src/") &&
    !path.startsWith("src/__tests__/") &&
    path.endsWith(".ts"),
);
const sourceFolders = [
  ...new Set(
    files
      .filter((path) => path.startsWith("src/"))
      .map((path) => path.split("/").slice(0, -1).join("/")),
  ),
];

describe.skipIf(!insideGitCheckout)("repository layout", () => {
  it("keeps the top level to the defined areas", () => {
    const topLevelFolders = new Set(
      files
        .filter((path) => path.includes("/"))
        .map((path) => path.split("/")[0]),
    );

    expect([...topLevelFolders].sort()).toEqual([
      ".beads",
      ".github",
      "docs",
      "examples",
      "proposals",
      "scripts",
      "skills",
      "src",
    ]);
  });

  it("keeps every test, type test and fixture in src/__tests__", () => {
    const misplaced = files.filter(
      (path) =>
        /\.(test|types|fixture)\.ts$/.test(path) &&
        !path.startsWith("src/__tests__/") &&
        !path.startsWith("examples/"),
    );

    expect(misplaced).toEqual([]);
  });

  it("adds no file to src/utils", () => {
    const utilsFiles = files.filter((path) => path.startsWith("src/utils/"));

    expect(utilsFiles).toEqual(["src/utils/guard.ts", "src/utils/redact.ts"]);
  });

  it("names no source folder after a non-concept", () => {
    const nonConcepts = ["helpers", "misc", "shared", "common", "core", "lib"];

    const offenders = sourceFolders.filter((folder) =>
      folder.split("/").some((segment) => nonConcepts.includes(segment)),
    );

    expect(offenders).toEqual([]);
  });

  it("names no source folder after its parent", () => {
    const offenders = sourceFolders.filter((folder) => {
      const [parent = "", name = ""] = folder.split("/").slice(-2);
      const singularParent = parent.replace(/s$/, "");
      return parent !== "src" && name.startsWith(singularParent);
    });

    expect(offenders).toEqual([]);
  });
});

describe.skipIf(!insideGitCheckout)(
  "one owner for the marker strings of the serializer",
  () => {
    const owner = "src/errors/serializer-markers.ts";

    /** The fixed text of every marker, with the variable parts cut out. */
    function markerFragments(): string[] {
      const fragments: string[] = [];
      for (const value of Object.values(serializerMarkers)) {
        if (typeof value === "string") {
          fragments.push(value);
        } else if (typeof value === "function") {
          const marker = value as (...sentinels: unknown[]) => unknown;
          const sample = marker("\u0000", ["\u0000"]);
          if (typeof sample !== "string") continue;
          fragments.push(
            ...sample.split("\u0000").filter((part) => /[a-z]{4}/i.test(part)),
          );
        }
      }
      return fragments;
    }

    function stringLiterals(path: string): string[] {
      const source = ts.createSourceFile(
        path,
        readRepositoryFile(path),
        ts.ScriptTarget.Latest,
      );
      const literals: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
          literals.push(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return literals;
    }

    it("spells a marker only in serializer-markers.ts", () => {
      const fragments = markerFragments();

      const offenders = sourceFiles
        .filter((path) => path !== owner)
        .flatMap((path) =>
          stringLiterals(path)
            .filter((literal) =>
              fragments.some((fragment) => literal.includes(fragment)),
            )
            .map((literal) => `${path}: ${JSON.stringify(literal)}`),
        );

      expect(fragments.length).toBeGreaterThan(10);
      expect(offenders).toEqual([]);
    });
  },
);

describe.skipIf(!insideGitCheckout)("package manifests", () => {
  const packageJson = JSON.parse(readRepositoryFile("package.json"));
  const jsrJson = JSON.parse(readRepositoryFile("jsr.json"));

  it("states one version in package.json, jsr.json and the agent skill", () => {
    const skillVersion = /^ {2}library_version: "([^"]+)"$/m.exec(
      readRepositoryFile("skills/base-error/SKILL.md"),
    )?.[1];

    expect({ jsr: jsrJson.version, skill: skillVersion }).toEqual({
      jsr: packageJson.version,
      skill: packageJson.version,
    });
  });

  it("names the same entry points in package.json and jsr.json", () => {
    expect(Object.keys(jsrJson.exports)).toEqual(
      Object.keys(packageJson.exports),
    );
  });

  it("declares no runtime dependency", () => {
    expect(packageJson.dependencies ?? {}).toEqual({});
    expect(packageJson.peerDependencies ?? {}).toEqual({});
  });
});

const workflowFiles = files.filter((path) =>
  /^\.github\/workflows\/.*\.ya?ml$/.test(path),
);

describe.skipIf(!insideGitCheckout)("workflow installs", () => {
  const workflowCommands = workflowFiles
    .flatMap((path) =>
      readRepositoryFile(path)
        .split("\n")
        .map((line, index) => ({ line, place: `${path}:${index + 1}` })),
    )
    .filter(({ line }) => !/^\s*#/.test(line));

  it("installs with the frozen lockfile in every workflow", () => {
    const installs = workflowCommands.filter(({ line }) =>
      /\bpnpm (install|i)\b/.test(line),
    );

    const offenders = installs
      .filter(({ line }) => !/ --frozen-lockfile(\s|$)/.test(line))
      .map(({ place }) => place);

    expect(installs.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it("pins npm to an exact version in every workflow", () => {
    const npmInstalls = workflowCommands.filter(({ line }) =>
      /\bnpm (install|i) .*\bnpm(@|\s|$)/.test(line),
    );

    const offenders = npmInstalls
      .filter(({ line }) => !/ npm@\d+\.\d+\.\d+(\s|$)/.test(line))
      .map(({ place }) => place);

    expect(npmInstalls.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it("runs a package through npx in an exact version only", () => {
    const npxRuns = workflowCommands.filter(({ line }) => /\bnpx /.test(line));

    const offenders = npxRuns
      .filter(({ line }) => !/\bnpx (--?\S+ )*\S+@\d+\.\d+\.\d+\s/.test(line))
      .map(({ place }) => place);

    expect(npxRuns.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  // The owner of an action can move a tag, but not a commit. The comment
  // names the version for the reader, and Dependabot updates both.
  it("pins every action to a commit and names its version", () => {
    const actions = workflowCommands.filter(({ line }) =>
      /\buses:\s*(?!\.\/)/.test(line),
    );

    const offenders = actions
      .filter(
        ({ line }) =>
          !/\buses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(
            line,
          ),
      )
      .map(({ place }) => place);

    expect(actions.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

describe.skipIf(!insideGitCheckout)("prose", () => {
  const proseFiles = files.filter(
    (path) =>
      ["README.md", "MIGRATION.md", "CHANGELOG.md"].includes(path) ||
      (/^(docs|skills|proposals|examples)\//.test(path) &&
        /\.(md|ts)$/.test(path)) ||
      sourceFiles.includes(path),
  );

  it("writes no em dash and no en dash in the docs, the examples or the library source", () => {
    const offenders = proseFiles.flatMap((path) =>
      readRepositoryFile(path)
        .split("\n")
        .flatMap((line, index) =>
          /[–—]/.test(line) ? [`${path}:${index + 1}`] : [],
        ),
    );

    expect(offenders).toEqual([]);
  });

  it("labels no test phase with an arrange, act or assert comment", () => {
    const offenders = files
      .filter((path) => path.startsWith("src/__tests__/"))
      .flatMap((path) =>
        readRepositoryFile(path)
          .split("\n")
          .flatMap((line, index) =>
            /^\s*\/\/\s*(arrange|act|assert)\b/i.test(line)
              ? [`${path}:${index + 1}`]
              : [],
          ),
      );

    expect(offenders).toEqual([]);
  });
});

describe.skipIf(!insideGitCheckout)(
  "long sentences in the documentation",
  () => {
    const maxWords = 25;
    const markdownFiles = files.filter(
      (path) =>
        ["README.md", "MIGRATION.md", "CHANGELOG.md"].includes(path) ||
        /^(docs|skills|proposals)\/.*\.md$/.test(path),
    );

    /** The prose of a Markdown file, one entry per paragraph or list item. */
    function proseUnits(markdown: string): string[] {
      return markdown
        .replace(/```[\s\S]*?```/g, "")
        .replace(/`[^`\n]*`/g, "code")
        .replace(/\]\([^)]*\)/g, "]")
        .split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/)
        .filter((unit) => !/^\s*(#|\||<|>|:::|---)/.test(unit))
        .map((unit) => unit.replace(/\s+/g, " ").trim());
    }

    function longSentenceCount(path: string): number {
      return proseUnits(readRepositoryFile(path))
        .flatMap((unit) => unit.split(/(?<=[.!?]\**)\s+/))
        .filter((sentence) => sentence.split(" ").length > maxWords).length;
    }

    it(`adds no sentence of more than ${maxWords} words`, () => {
      const counts = Object.fromEntries(
        markdownFiles
          .map((path) => [path, longSentenceCount(path)] as const)
          .filter(([, count]) => count > 0),
      );

      expect(counts).toEqual(longSentenceBaseline);
    });
  },
);

describe.skipIf(!insideGitCheckout)("scripts", () => {
  it("gives every script in scripts/ a test that names its path, except the scripts that predate the rule", () => {
    const tests = files
      .filter(
        (path) =>
          path.startsWith("src/__tests__/") &&
          path !== "src/__tests__/repository-conventions.test.ts",
      )
      .map(readRepositoryFile)
      .join("\n");

    const untested = files
      .filter((path) => /^scripts\/[^/]+\.(mjs|cjs|js|ts)$/.test(path))
      .map((path) => path.slice("scripts/".length))
      .filter((name) => !tests.includes(`scripts/${name}`));

    expect(untested).toEqual([
      "benchmark-log-serialization.mjs",
      "changelog-section.mjs",
      "runtime-smoke.mjs",
      "verify-dist.mjs",
      "verify-doc-links.mjs",
      "verify-doc-snippets.mjs",
      "verify-packed-consumer.mjs",
    ]);
  });
});

describe.skipIf(!insideGitCheckout)("pure annotations", () => {
  it("puts a pure annotation only in front of a call or a construction", () => {
    const offenders = sourceFiles.flatMap((path) => {
      const text = readRepositoryFile(path);
      const source = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
      );
      const annotated = new Map<number, ts.SyntaxKind[]>();
      for (const match of text.matchAll(/\/\*\s*[#@]__PURE__\s*\*\//g)) {
        const end = (match.index ?? 0) + match[0].length;
        annotated.set(
          end + (/^\s*/.exec(text.slice(end))?.[0].length ?? 0),
          [],
        );
      }
      const visit = (node: ts.Node): void => {
        annotated.get(node.getStart(source))?.push(node.kind);
        ts.forEachChild(node, visit);
      };
      visit(source);
      return [...annotated]
        .filter(
          ([, kinds]) =>
            !kinds.includes(ts.SyntaxKind.CallExpression) &&
            !kinds.includes(ts.SyntaxKind.NewExpression),
        )
        .map(
          ([position]) =>
            `${path}:${source.getLineAndCharacterOfPosition(position).line + 1}`,
        );
    });

    expect(offenders).toEqual([]);
  });
});
