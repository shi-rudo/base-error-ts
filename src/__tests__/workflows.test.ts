import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  if?: unknown;
  "continue-on-error"?: unknown;
}

interface Job {
  needs?: unknown;
  if?: unknown;
  permissions?: unknown;
  "continue-on-error"?: unknown;
  steps: Step[];
}

interface Workflow {
  permissions?: unknown;
  jobs: Record<string, Job>;
}

const githubFolder = fileURLToPath(new URL("../../.github", import.meta.url));

/** Workflows and local actions. A source archive has no .github folder. */
const yamlFiles = existsSync(githubFolder)
  ? readdirSync(githubFolder, { recursive: true, encoding: "utf8" })
      .filter((path) => /^(workflows|actions)\/.*\.ya?ml$/.test(path))
      .map((path) => ({
        path,
        text: readFileSync(`${githubFolder}/${path}`, "utf8"),
      }))
  : [];

const workflows = yamlFiles
  .filter(({ path }) => path.startsWith("workflows/"))
  .map(({ path, text }) => ({ path, workflow: parse(text) as Workflow }));

const commandLines = yamlFiles.flatMap(({ path, text }) =>
  text
    .split("\n")
    .map((line, index) => ({ line, place: `${path}:${index + 1}` }))
    .filter(({ line }) => !/^\s*#/.test(line)),
);

/** The places of the lines that `select` finds and `accept` rejects. */
function offenders(select: RegExp, accept: RegExp): string[] {
  const selected = commandLines.filter(({ line }) => select.test(line));
  expect(selected.length).toBeGreaterThan(0);
  return selected
    .filter(({ line }) => !accept.test(line))
    .map(({ place }) => place);
}

function grantsWrite(permissions: unknown): boolean {
  return typeof permissions === "string"
    ? permissions !== "read-all"
    : Object.values(permissions ?? {}).includes("write");
}

describe.skipIf(yamlFiles.length === 0)("workflow versions", () => {
  it("installs with the frozen lockfile", () => {
    expect(
      offenders(/\bpnpm (install|i)\b/, / --frozen-lockfile(\s|$)/),
    ).toEqual([]);
  });

  it("installs a global npm package in an exact version only", () => {
    expect(
      offenders(
        /\bnpm (install|i|add) .*(-g|--global)\b/,
        /\bnpm install -g \S+@\d+\.\d+\.\d+$/,
      ),
    ).toEqual([]);
  });

  // jsr has one dependency with a range, so the command names both packages.
  it("runs npx with exact versions of all its packages only", () => {
    expect(
      offenders(
        /\bnpx\b/,
        /\bnpx --yes( --package [\w@/-]+@\d+\.\d+\.\d+)+ [\w-]+( |$)/,
      ),
    ).toEqual([]);
  });

  // The owner of an action can move a tag, but not a commit. The comment
  // names the version for the reader, and Dependabot updates both.
  it("pins every action to a commit and names its version", () => {
    expect(
      offenders(
        /\buses:(?!\s*\.\/)/,
        /\buses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/,
      ),
    ).toEqual([]);
  });
});

// A dev dependency runs its code during the install, the tests and the build.
// In a job with a write permission it could publish the package. So such a job
// uses only the actions and the commands below.
describe.skipIf(yamlFiles.length === 0)("jobs with a write permission", () => {
  const allowedActions = [
    "actions/checkout",
    "actions/setup-node",
    "actions/download-artifact",
  ];
  const allowedCommands = [
    /^node scripts\/(verify-tag-is-main-tip|changelog-section)\.mjs( "\$\{GITHUB_REF_NAME#v\}" > release-notes\.md)?$/,
    /^npm install -g npm@[\d.]+$/,
    /^npm publish --ignore-scripts$/,
    /^npx --yes --package jsr@[\d.]+ --package node-stream-zip@[\d.]+ jsr publish$/,
    /^gh release create "\$GITHUB_REF_NAME" [^;&|]*$/,
    /^VERSION="\$\{TAG#v\}"$/,
    /^JSR="\$\(node -p "require\('\.\/jsr\.json'\)\.version"\)"$/,
    /^if \[ "\$VERSION" != "\$JSR" \]; then$/,
    /^echo "[^`;&|]*"$/,
    /^(exit 1|fi)$/,
  ];

  const privilegedJobs = workflows.flatMap(({ path, workflow }) =>
    Object.entries(workflow.jobs)
      .filter(([, job]) => grantsWrite(job.permissions ?? workflow.permissions))
      .map(([name, job]) => ({ place: `${path}: ${name}`, job })),
  );

  it("exist only in the publish workflow", () => {
    expect(privilegedJobs.map(({ place }) => place)).toEqual([
      "workflows/npm-publish.yml: publish",
      "workflows/npm-publish.yml: github-release",
      "workflows/npm-publish.yml: jsr",
    ]);
  });

  it("get the permission in the job, and every workflow declares read", () => {
    for (const { workflow } of workflows) {
      expect(workflow.permissions).toEqual({ contents: "read" });
    }
  });

  it("use only the allowed actions, without a cache", () => {
    const uses = privilegedJobs.flatMap(({ job }) =>
      job.steps.filter((step) => step.uses !== undefined),
    );

    const actions = uses.map((step) => step.uses?.split("@")[0]);
    const inputs = uses.flatMap((step) => Object.keys(step.with ?? {}));

    expect(allowedActions).toEqual(expect.arrayContaining(actions));
    expect(inputs.filter((input) => input.includes("cache"))).toEqual([]);
  });

  it("run only the allowed commands", () => {
    const commands = privilegedJobs.flatMap(({ job }) =>
      job.steps.flatMap((step) =>
        (step.run ?? "")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== ""),
      ),
    );

    const rejected = commands.filter(
      (command) => !allowedCommands.some((allowed) => allowed.test(command)),
    );

    expect(commands.length).toBeGreaterThan(0);
    expect(rejected).toEqual([]);
  });
});

describe.skipIf(yamlFiles.length === 0)("the publish workflow", () => {
  const jobs =
    workflows.find(({ path }) => path === "workflows/npm-publish.yml")?.workflow
      .jobs ?? {};
  const steps = (job: string): Step[] => jobs[job]?.steps ?? [];
  const position = (job: string, text: string): number =>
    steps(job).findIndex(
      ({ run, uses }) => run === text || uses?.startsWith(`${text}@`),
    );
  const tipCheck = "node scripts/verify-tag-is-main-tip.mjs";

  it("publishes only after the build job, and nothing skips a failure", () => {
    expect(jobs.publish?.needs).toBe("build");
    expect(jobs.publish?.if).toBeUndefined();
    expect(jobs["github-release"]?.needs).toBe("publish");
    expect(jobs["github-release"]?.if).toBeUndefined();
    expect(jobs.jsr?.needs).toBe("publish");
    for (const job of Object.values(jobs)) {
      expect(job["continue-on-error"]).toBeUndefined();
      for (const step of job.steps) {
        expect(step["continue-on-error"]).toBeUndefined();
        expect(step.if).toBeUndefined();
      }
    }
  });

  // `npm publish --ignore-scripts` skips prepublishOnly, so this step is the
  // only gate with the type check, the tests and the lint.
  it("runs the check of the tag and the full build before it hands over dist", () => {
    const order = [
      tipCheck,
      "pnpm install --frozen-lockfile",
      "pnpm build",
      "actions/upload-artifact",
    ].map((text) => position("build", text));

    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  // "Re-run failed jobs" starts the publish job alone, maybe after main moved.
  it("checks the tag again before the artifact arrives", () => {
    const order = [
      tipCheck,
      "actions/download-artifact",
      "npm publish --ignore-scripts",
    ].map((text) => position("publish", text));

    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[order.length - 1]).toBe(steps("publish").length - 1);
  });

  // npm reads its own settings from the publishConfig of a manifest. So the
  // manifest comes from git, and the build job hands over dist only.
  it("takes nothing but dist from the build job", () => {
    const inputsOf = (job: string, action: string) =>
      steps(job)
        .filter(({ uses }) => uses?.startsWith(`${action}@`))
        .map((step) => step.with);

    expect(inputsOf("build", "actions/upload-artifact")).toEqual([
      { name: "dist", path: "dist", "if-no-files-found": "error" },
    ]);
    expect(inputsOf("publish", "actions/download-artifact")).toEqual([
      { name: "dist", path: "dist" },
    ]);
  });

  it("keeps the manual JSR run of an existing tag free of the check", () => {
    expect(steps("jsr").length).toBeGreaterThan(0);
    expect(position("jsr", tipCheck)).toBe(-1);
  });
});
