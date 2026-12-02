#!/usr/bin/env node
/**
 * Zero-extra-dependency AST linter for AnyStl powered by the TypeScript Compiler API.
 * Replaces eslint + eslint-config-next (~340 transitive dev packages) with a small,
 * auditable rule set focused on real bugs, React hook safety, and security hygiene.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const IGNORED_DIRS = new Set([
  ".git",
  ".next",
  "build",
  "dist-release",
  "node_modules",
  "out",
  "playwright-report",
  "test-results",
]);

const IGNORED_PREFIXES = [
  "desktop/resources/",
];

const IGNORED_FILES = new Set([
  "next-env.d.ts",
]);

const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs"]);

function collectFiles(dir, relBase = "") {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (IGNORED_PREFIXES.some((prefix) => `${rel}/`.startsWith(prefix))) continue;
      results.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      if (IGNORED_FILES.has(rel)) continue;
      if (EXTENSIONS.has(path.extname(entry.name))) {
        results.push({ full, rel });
      }
    }
  }
  return results;
}

function scriptKindFor(filePath) {
  const ext = path.extname(filePath);
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".ts" || ext === ".mts") return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function hasInlineAllow(sourceText, sourceFile, node, rule) {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const lines = sourceText.split(/\r?\n/);
  const currentLine = lines[line] || "";
  const prevLine = line > 0 ? lines[line - 1] || "" : "";
  const marker = `lint-allow: ${rule}`;
  return currentLine.includes(marker) || prevLine.includes(marker);
}

function getPropertyKeyName(prop) {
  if (!prop.name) return null;
  if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)) {
    return prop.name.text;
  }
  return null;
}

function isHookCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const expr = node.expression;
  if (ts.isIdentifier(expr)) {
    return /^use[A-Z0-9]/.test(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "React") {
    return /^use[A-Z0-9]/.test(expr.name.text);
  }
  return false;
}

function isFunctionBoundary(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function isConditionalOrLoop(node) {
  return (
    ts.isIfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isConditionalExpression(node)
  );
}

function lintFile(fullPath, relPath) {
  const sourceText = fs.readFileSync(fullPath, "utf8");
  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(relPath),
  );

  const diagnostics = [];

  const report = (node, rule, message) => {
    if (hasInlineAllow(sourceText, sourceFile, node, rule)) return;
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    diagnostics.push({
      file: relPath,
      line: line + 1,
      col: character + 1,
      rule,
      message,
    });
  };

  // Syntax errors reported by TypeScript parser
  for (const diag of sourceFile.parseDiagnostics || []) {
    const start = diag.start ?? 0;
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
    diagnostics.push({
      file: relPath,
      line: line + 1,
      col: character + 1,
      rule: "syntax",
      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
    });
  }

  const isReactFile = relPath.startsWith("src/") && (relPath.endsWith(".tsx") || relPath.endsWith(".ts"));

  function visit(node, inConditionalDepth) {
    // 1. no-debugger
    if (ts.isDebuggerStatement(node)) {
      report(node, "no-debugger", "Unexpected debugger statement.");
    }

    // 2. no-var
    if (ts.isVariableDeclarationList(node)) {
      const isLetOrConst = (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0;
      if (!isLetOrConst) {
        report(node, "no-var", "Use const or let instead of var.");
      }
    }

    // 3. no-eval / no-new-func
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") {
      report(node, "no-eval", "eval() is forbidden.");
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      report(node, "no-eval", "new Function() is forbidden.");
    }

    // 4. no-duplicate-keys in object literals
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Map();
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) continue;
        const key = getPropertyKeyName(prop);
        if (key === null) continue;
        const kind = ts.isGetAccessorDeclaration(prop)
          ? "get"
          : ts.isSetAccessorDeclaration(prop)
            ? "set"
            : "value";
        const prev = seen.get(key);
        if (prev && (prev === "value" || kind === "value" || prev === kind)) {
          report(prop, "no-duplicate-keys", `Duplicate property key "${key}" in object literal.`);
        } else {
          seen.set(key, kind);
        }
      }
    }

    // 5. no-duplicate-case in switch statements
    if (ts.isSwitchStatement(node)) {
      const seenCases = new Set();
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const expr = clause.expression;
        let key = null;
        if (ts.isStringLiteral(expr)) key = `str:${expr.text}`;
        else if (ts.isNumericLiteral(expr)) key = `num:${Number(expr.text)}`;
        else if (expr.kind === ts.SyntaxKind.TrueKeyword) key = "bool:true";
        else if (expr.kind === ts.SyntaxKind.FalseKeyword) key = "bool:false";
        else if (expr.kind === ts.SyntaxKind.NullKeyword) key = "null";
        if (key !== null) {
          if (seenCases.has(key)) {
            report(clause, "no-duplicate-case", `Duplicate switch case ${expr.getText(sourceFile)}.`);
          } else {
            seenCases.add(key);
          }
        }
      }
    }

    // 6. JSX security rules
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      const attrName = node.name.text;
      if (attrName === "dangerouslySetInnerHTML") {
        report(
          node,
          "no-dangerously-set-inner-html",
          "Avoid dangerouslySetInnerHTML (or explicitly justify with // lint-allow: no-dangerously-set-inner-html).",
        );
      }
      if ((attrName === "href" || attrName === "src" || attrName === "action") && node.initializer) {
        let literal = null;
        if (ts.isStringLiteral(node.initializer)) {
          literal = node.initializer.text;
        } else if (
          ts.isJsxExpression(node.initializer) &&
          node.initializer.expression &&
          ts.isStringLiteral(node.initializer.expression)
        ) {
          literal = node.initializer.expression.text;
        }
        if (literal && /^\s*javascript:/i.test(literal)) {
          report(node, "no-javascript-url", `Unsafe javascript: URL in JSX "${attrName}" attribute.`);
        }
      }
    }

    // 7. React conditional hooks guard
    if (isReactFile && inConditionalDepth > 0 && isHookCall(node)) {
      report(
        node,
        "rules-of-hooks",
        `React hook "${node.expression.getText(sourceFile)}" must not be called conditionally or inside a loop.`,
      );
    }

    const nextDepth = isFunctionBoundary(node)
      ? 0
      : isConditionalOrLoop(node)
        ? inConditionalDepth + 1
        : inConditionalDepth;

    ts.forEachChild(node, (child) => visit(child, nextDepth));
  }

  visit(sourceFile, 0);
  return diagnostics;
}

const files = collectFiles(ROOT);
const allDiagnostics = [];

for (const { full, rel } of files) {
  allDiagnostics.push(...lintFile(full, rel));
}

if (allDiagnostics.length > 0) {
  for (const d of allDiagnostics) {
    console.error(`${d.file}:${d.line}:${d.col} [${d.rule}] ${d.message}`);
  }
  console.error(`\nLint FAILED: ${allDiagnostics.length} issue(s) across ${files.length} file(s).`);
  process.exit(1);
}

console.log(`Lint PASSED: 0 issues across ${files.length} file(s).`);
