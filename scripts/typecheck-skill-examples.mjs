/**
 * Type-checks the fenced ts blocks of the agent skill against the source of
 * the library, with the compiler options of tsconfig.examples.json.
 *
 * Usage: node scripts/typecheck-skill-examples.mjs [skill directory]
 *
 * Each block is its own module. A name that a block uses without a
 * declaration resolves in this order:
 *
 * 1. a block of the same Markdown file that exports it;
 * 2. an export of an entry point of the package (the block left the import
 *    out), so a renamed export of the library fails here;
 * 3. a block of another Markdown file that exports it;
 * 4. an export of skill-examples/context.ts, the application context, which
 *    gives each name a real type, so a call on it is checked.
 *
 * A block with a return statement at the top level is a function body: its
 * imports stay at the top, and the rest runs inside an async function.
 *
 * The blocks see the globals of Node, the main runtime of the package, and no
 * globals of a test runner. A ts fence must read exactly ```ts at the start of
 * a line; any other fence of TypeScript fails, because the gate would not
 * check its block.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const ts = createRequire(join(repositoryRoot, "package.json"))("typescript");
const skillDirectory = resolve(
  process.argv[2] ?? join(repositoryRoot, "skills/base-error"),
);
const contextPath = fileURLToPath(
  new URL("./skill-examples/context.ts", import.meta.url),
);
const PACKAGE_NAME = "@shirudo/base-error";
/** TypeScript names files with forward slashes on every platform. */
function toPosix(path) {
  return path.replace(/\\/g, "/");
}
/** Errors that come before the compiler: fences, and names of two blocks. */
const problems = [];
/** The blocks exist only in memory, in this directory of the repository. */
const virtualDirectory = toPosix(join(repositoryRoot, ".skill-examples"));
/** Cannot find name, the same with a suggestion, and a shorthand property without a value. */
const CANNOT_FIND_NAME = new Set([2304, 2552, 18004]);

function markdownFiles(directory) {
  return readdirSync(directory)
    .sort()
    .flatMap((name) => {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) return markdownFiles(path);
      return name.endsWith(".md") ? [path] : [];
    });
}

/** Every ```ts block, with the Markdown line of its first code line. */
function tsBlocks(path) {
  const markdown = toPosix(relative(skillDirectory, path));
  const lines = readFileSync(path, "utf8").split("\n");
  const blocks = [];
  let start = -1;
  lines.forEach((line, index) => {
    if (start < 0 && /^```ts\s*$/.test(line)) {
      start = index + 1;
    } else if (start < 0 && /^\s*```\s*(ts|tsx|typescript)\b/.test(line)) {
      problems.push(
        `${markdown}:${index + 1} error: the fence "${line.trim()}" is not checked; write \`\`\`ts at the start of the line`,
      );
    } else if (start >= 0 && /^```\s*$/.test(line)) {
      blocks.push({
        markdown,
        firstLine: start + 1,
        lines: lines.slice(start, index),
      });
      start = -1;
    }
  });
  if (start >= 0) {
    problems.push(
      `${markdown}:${start} error: a ts block without a closing fence`,
    );
  }
  return blocks;
}

function topLevelStatements(lines) {
  return ts.createSourceFile(
    "block.ts",
    lines.join("\n"),
    ts.ScriptTarget.Latest,
    true,
  ).statements;
}

function lineRange(statement) {
  const source = statement.getSourceFile();
  return [
    source.getLineAndCharacterOfPosition(statement.getStart(source)).line,
    source.getLineAndCharacterOfPosition(statement.getEnd()).line,
  ];
}

/** The names that a block exports at its top level, with their kind. */
function blockExports(lines) {
  const exports = new Map();
  for (const statement of topLevelStatements(lines)) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        const typeOnly = statement.isTypeOnly || element.isTypeOnly;
        exports.set(element.name.text, typeOnly ? "type" : "value");
      }
      continue;
    }
    const exported = ts
      .getModifiers?.(statement)
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name))
          exports.set(declaration.name.text, "value");
      }
    } else if (
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    ) {
      exports.set(statement.name.text, "type");
    } else if (statement.name && ts.isIdentifier(statement.name)) {
      exports.set(statement.name.text, "value");
    }
  }
  return exports;
}

/** Whether a return statement stands outside every function of the block. */
function returnsAtTheTopLevel(statements) {
  const visit = (node) =>
    ts.isReturnStatement(node) ||
    (!ts.isFunctionLike(node) &&
      !ts.isClassLike(node) &&
      ts.forEachChild(node, visit) === true);
  return statements.some(visit);
}

/** The text of the module for a block, and the Markdown line of each line. */
function moduleOf(block, imports) {
  const statements = topLevelStatements(block.lines);
  const isFunctionBody = returnsAtTheTopLevel(statements);
  const importLines = new Set();
  if (isFunctionBody) {
    for (const statement of statements.filter(ts.isImportDeclaration)) {
      const [from, to] = lineRange(statement);
      for (let line = from; line <= to; line += 1) importLines.add(line);
    }
  }
  const text = [];
  const markdownLine = [];
  const add = (line, origin) => {
    text.push(line);
    markdownLine.push(origin);
  };
  for (const line of imports) add(line, undefined);
  const own = block.lines.map((line, index) => [line, block.firstLine + index]);
  for (const [line, origin] of own.filter((_, index) => importLines.has(index)))
    add(line, origin);
  if (isFunctionBody) add("async function example() {", undefined);
  for (const [line, origin] of own.filter(
    (_, index) => !importLines.has(index),
  ))
    add(line, origin);
  if (isFunctionBody) add("}", undefined);
  add("export {};", undefined);
  return { text: text.join("\n"), markdownLine };
}

function compilerOptions() {
  const configPath = join(repositoryRoot, "tsconfig.examples.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    repositoryRoot,
  );
  const jsr = JSON.parse(
    readFileSync(join(repositoryRoot, "jsr.json"), "utf8"),
  );
  const paths = {};
  for (const [subpath, file] of Object.entries(jsr.exports)) {
    paths[PACKAGE_NAME + subpath.slice(1)] = [resolve(repositoryRoot, file)];
  }
  return {
    ...options,
    types: ["node"],
    noEmit: true,
    paths,
    pathsBasePath: repositoryRoot,
  };
}

function compile(modules, options) {
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (name, language) =>
    modules.has(toPosix(name))
      ? ts.createSourceFile(name, modules.get(toPosix(name)).text, language)
      : readSource(name, language);
  host.fileExists = (name) => modules.has(toPosix(name)) || fileExists(name);
  host.readFile = (name) => modules.get(toPosix(name))?.text ?? readFile(name);
  const directoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (name) =>
    toPosix(resolve(name)) === virtualDirectory ||
    (directoryExists?.(name) ?? true);
  return ts.createProgram([...modules.keys(), contextPath], options, host);
}

/** The exports of each entry point of the package, with their kind. */
function packageExports(program, options) {
  const checker = program.getTypeChecker();
  const exports = new Map();
  for (const [specifier, [file]] of Object.entries(options.paths)) {
    const source = program.getSourceFile(file);
    const moduleSymbol = source && checker.getSymbolAtLocation(source);
    if (!moduleSymbol) continue;
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      if (exports.has(symbol.name)) continue;
      const target =
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      const typeOnly = symbol.declarations?.some((declaration) =>
        ts.isTypeOnlyImportOrExportDeclaration(declaration),
      );
      const kind =
        !typeOnly && target.flags & ts.SymbolFlags.Value ? "value" : "type";
      exports.set(symbol.name, { specifier, kind });
    }
  }
  return exports;
}

function importLine(name, kind, specifier) {
  return kind === "type"
    ? `import type { ${name} } from "${specifier}";`
    : `import { ${name} } from "${specifier}";`;
}

const blocks = markdownFiles(skillDirectory).flatMap(tsBlocks);
if (blocks.length === 0) {
  problems.push(`${toPosix(skillDirectory)} error: no ts block found`);
}
const modulePath = (index) => `${virtualDirectory}/block-${index}.ts`;
const exportsOfBlocks = blocks.map((block) => blockExports(block.lines));
const exportsOfContext = blockExports(
  readFileSync(contextPath, "utf8").split("\n"),
);
const contextSpecifier = relative(virtualDirectory, contextPath)
  .replace(/\\/g, "/")
  .replace(/\.ts$/, ".js");
const options = compilerOptions();

const firstModules = new Map(
  blocks.map((block, index) => [modulePath(index), moduleOf(block, [])]),
);
const firstProgram = compile(firstModules, options);
const library = packageExports(firstProgram, options);

const freeNames = blocks.map(() => new Set());
for (const diagnostic of ts.getPreEmitDiagnostics(firstProgram)) {
  if (!CANNOT_FIND_NAME.has(diagnostic.code) || !diagnostic.file) continue;
  const index = blocks.findIndex(
    (_, i) => modulePath(i) === diagnostic.file.fileName,
  );
  if (index < 0) continue;
  const start = diagnostic.start ?? 0;
  freeNames[index].add(
    diagnostic.file.text.slice(start, start + (diagnostic.length ?? 0)),
  );
}

function resolveName(name, index) {
  const exporters = (sameFile) =>
    blocks
      .map((block, i) => ({ block, i }))
      .filter(
        ({ block, i }) =>
          i !== index &&
          exportsOfBlocks[i].has(name) &&
          (block.markdown === blocks[index].markdown) === sameFile,
      );
  const local = exporters(true);
  if (local.length > 1) {
    const { markdown, firstLine } = blocks[index];
    problems.push(
      `${markdown}:${firstLine} error: ${name}: more than one block of ${markdown} exports it`,
    );
    return undefined;
  }
  if (local.length === 1) {
    const { i } = local[0];
    return importLine(name, exportsOfBlocks[i].get(name), `./block-${i}.js`);
  }
  const fromLibrary = library.get(name);
  if (fromLibrary)
    return importLine(name, fromLibrary.kind, fromLibrary.specifier);
  const foreign = exporters(false);
  if (foreign.length === 1) {
    const { i } = foreign[0];
    return importLine(name, exportsOfBlocks[i].get(name), `./block-${i}.js`);
  }
  const fromContext = exportsOfContext.get(name);
  if (fromContext) return importLine(name, fromContext, contextSpecifier);
  return undefined;
}

const modules = new Map(
  blocks.map((block, index) => {
    const imports = [...freeNames[index]]
      .map((name) => resolveName(name, index))
      .filter((line) => line !== undefined);
    return [modulePath(index), moduleOf(block, imports)];
  }),
);
const program = compile(modules, options);

const errors = [...problems];
for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
  const module = diagnostic.file && modules.get(diagnostic.file.fileName);
  if (module) {
    const index = blocks.findIndex(
      (_, i) => modulePath(i) === diagnostic.file.fileName,
    );
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(
      diagnostic.start ?? 0,
    );
    const markdownLine = module.markdownLine[line] ?? blocks[index].firstLine;
    errors.push(
      `${blocks[index].markdown}:${markdownLine} error TS${diagnostic.code}: ${message}`,
    );
  } else {
    const where = diagnostic.file
      ? relative(repositoryRoot, diagnostic.file.fileName)
      : "options";
    errors.push(`${where} error TS${diagnostic.code}: ${message}`);
  }
}

const files = new Set(blocks.map((block) => block.markdown)).size;
console.log(
  `skill examples: checked ${blocks.length} ts blocks in ${files} files`,
);
if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
