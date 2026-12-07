import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import * as serializerMarkers from "../errors/serializer-markers.js";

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

const files = repositoryFiles();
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

describe("repository layout", () => {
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

describe("one owner for the marker strings of the serializer", () => {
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
});

describe("package manifests", () => {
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

describe("prose", () => {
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
