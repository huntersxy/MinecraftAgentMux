/**
 * Architecture boundary guard for `src/modules/**`.
 *
 * Rules are intentionally enforced on the TypeScript AST instead of relying on
 * code review discipline:
 *  1. Only the approved module names may exist under `src/modules/`.
 *  2. Every module directory must expose a public `index.ts`.
 *  3. Modules may import only:
 *       - files inside themselves,
 *       - `src/shared/**` or `src/ports/**`,
 *       - another module's public `index.ts` (never its internals),
 *       - npm packages (except Node built-ins, which must go through `src/ports`).
 *  4. Modules may not import Node built-ins, `McAgent`, or reference an `agent` identifier.
 *  5. Explicit `any` is forbidden inside modules.
 *  6. The inter-module dependency graph must be acyclic.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const MODULE_NAMES = [
  'knowledge',
  'memory',
  'inventory',
  'perception',
  'navigation',
  'building',
  'acquisition',
  'combat',
  'reflex',
  'idle',
  'companion',
  'automation',
] as const;

export interface ArchitectureViolation {
  file: string;
  rule: string;
  message: string;
}

const MODULE_NAME_SET: ReadonlySet<string> = new Set<string>(MODULE_NAMES);

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const output: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) output.push(...listFiles(full));
    else output.push(full);
  }
  return output;
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

interface ModuleInfo {
  name: string;
  dir: string;
  indexFile: string;
}

function analyzeFile(
  rootDir: string,
  filePath: string,
  modulesDir: string,
  modules: ReadonlyMap<string, ModuleInfo>,
  edges: Map<string, Set<string>>,
  violations: ArchitectureViolation[],
): void {
  const relFile = toPosix(path.relative(rootDir, filePath));
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const report = (rule: string, message: string, node: ts.Node): void => {
    violations.push({ file: `${relFile}:${String(lineOf(sourceFile, node))}`, rule, message });
  };

  const fromModule = modules.get(
    toPosix(path.relative(modulesDir, filePath)).split('/')[0] ?? '',
  );
  const fromName = fromModule?.name ?? '';

  const checkTarget = (node: ts.Node, specifier: string): void => {
    if (isBuiltin(specifier)) {
      report('no-node-builtin-in-module', `“${specifier}” must be accessed through src/ports instead`, node);
      return;
    }
    if (!isRelativeSpecifier(specifier)) return; // npm package: allowed

    if (specifier.endsWith('.js')) {
      report('ts-extension-required', `Use a .ts extension for “${specifier}”`, node);
    }
    const target = path.resolve(path.dirname(filePath), specifier);
    const targetPosix = toPosix(target);
    if (targetPosix.startsWith(toPosix(modulesDir) + '/')) {
      const segments = toPosix(path.relative(modulesDir, target)).split('/');
      const targetName = segments[0] ?? '';
      if (!MODULE_NAME_SET.has(targetName)) {
        report('unknown-module', `Import targets unregistered module “${targetName}”`, node);
        return;
      }
      if (targetName !== fromName) {
        const expectedIndex = toPosix(path.join(modulesDir, targetName, 'index.ts'));
        if (targetPosix !== expectedIndex) {
          report(
            'deep-cross-module-import',
            `Modules may only import another module’s public index.ts (got “${toPosix(path.relative(rootDir, target))}”)`,
            node,
          );
        }
        const fromEdges = edges.get(fromName) ?? new Set<string>();
        fromEdges.add(targetName);
        edges.set(fromName, fromEdges);
      }
      return;
    }
    const allowedPrefixes = [
      toPosix(path.join(rootDir, 'src', 'shared')) + '/',
      toPosix(path.join(rootDir, 'src', 'ports')) + '/',
    ];
    if (!allowedPrefixes.some((prefix) => targetPosix.startsWith(prefix))) {
      report(
        'module-dependency-boundary',
        `Module may only depend on shared/, ports/, or another module’s index.ts (got “${toPosix(path.relative(rootDir, target))}”)`,
        node,
      );
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkTarget(node, node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        report('no-dynamic-import', 'Dynamic import() is forbidden inside modules', node);
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        report('no-commonjs', 'require() is forbidden inside modules', node);
      }
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const importedName = node.propertyName ?? node.name;
      if (importedName.text === 'McAgent') {
        report('no-agent-reference', 'Modules may not reference McAgent', node);
      }
    }
    if (ts.isIdentifier(node)) {
      if (node.text === 'McAgent') {
        report('no-agent-reference', 'Modules may not reference McAgent', node);
      } else if (node.text === 'agent') {
        report('no-agent-reference', 'Modules may not reference an agent identifier', node);
      }
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      report('no-explicit-any', 'Explicit any is forbidden; use unknown + narrowing', node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

export function checkArchitecture(rootDir: string = process.cwd()): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  const modulesDir = path.resolve(rootDir, 'src', 'modules');
  if (!existsSync(modulesDir)) return violations;

  const entries = readdirSync(modulesDir);
  for (const entry of entries) {
    const full = path.join(modulesDir, entry);
    if (!statSync(full).isDirectory()) {
      violations.push({ file: toPosix(path.relative(rootDir, full)), rule: 'module-file', message: 'Files are not allowed directly under src/modules; create a module directory instead' });
      continue;
    }
    if (!MODULE_NAME_SET.has(entry)) {
      violations.push({ file: toPosix(path.relative(rootDir, full)), rule: 'unknown-module', message: `Unregistered module directory “${entry}”; approved: ${MODULE_NAMES.join(', ')}` });
    }
  }

  const modules = new Map<string, ModuleInfo>();
  for (const entry of MODULE_NAMES) {
    const dir = path.join(modulesDir, entry);
    if (!existsSync(dir)) continue;
    const indexFile = path.join(dir, 'index.ts');
    if (!existsSync(indexFile)) {
      violations.push({ file: toPosix(path.relative(rootDir, dir)), rule: 'missing-public-index', message: 'Module must expose src/modules/<name>/index.ts' });
    }
    modules.set(entry, { name: entry, dir, indexFile });
  }

  const edges = new Map<string, Set<string>>();
  for (const file of listFiles(modulesDir)) {
    const rel = toPosix(path.relative(rootDir, file));
    if (!file.endsWith('.ts')) {
      violations.push({ file: rel, rule: 'typescript-only', message: 'Modules must be authored in TypeScript (.ts)' });
      continue;
    }
    analyzeFile(rootDir, file, modulesDir, modules, edges, violations);
  }

  // Cycle detection over module dependency edges.
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visitModule = (name: string): void => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') {
      const start = stack.indexOf(name);
      const cycle = [...stack.slice(start), name].join(' → ');
      violations.push({ file: toPosix(path.relative(rootDir, modulesDir)), rule: 'module-cycle', message: `Circular module dependency: ${cycle}` });
      return;
    }
    state.set(name, 'visiting');
    stack.push(name);
    for (const next of edges.get(name) ?? []) visitModule(next);
    stack.pop();
    state.set(name, 'done');
  };
  for (const name of modules.keys()) visitModule(name);

  return violations.sort((a, b) =>
    a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) || a.message.localeCompare(b.message),
  );
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const rootDir = process.argv[2] ?? process.cwd();
  const violations = checkArchitecture(rootDir);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`${violation.file}: [${violation.rule}] ${violation.message}`);
    }
    console.error(`\nArchitecture check failed with ${String(violations.length)} violation(s).`);
    process.exitCode = 1;
  } else {
    const modulesPresent = MODULE_NAMES.filter((name) =>
      existsSync(path.resolve(rootDir, 'src', 'modules', name, 'index.ts')),
    );
    console.log(`Architecture check passed (${String(modulesPresent.length)}/${String(MODULE_NAMES.length)} modules present).`);
  }
}
