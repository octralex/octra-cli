import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as espree from 'espree';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LINES = 400;
const MAX_TOTAL_SOURCE_LINES = 30150;
const ALLOWED_MJS = new Set(['cli/cloud.mjs']);
const EXPECTED_WASM_SHA256 = 'b9a40c865741e13373b56b8e043d2a00462557fbadb07715dea46123c0e13fdf';
const EXPECTED_PVAC_WASM_SHA256 = 'c78f73b34f775385d6b63ba49833d3fb3f1ef951ef4b631df2ebf3acb68bbee2';

const FORBIDDEN_PURE_BUILTINS = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'child_process',
  'node:child_process',
  'readline',
  'node:readline',
  'readline/promises',
  'node:readline/promises',
  'tty',
  'node:tty',
  'os',
  'node:os',
  'module',
  'node:module'
]);

const PURE_BASENAME_PATTERNS = [
  /^crypto(-.*)?\.js$/,
  /^chains(-.*)?\.js$/,
  /^ssrf\.js$/,
  /^rpc-(core|signer|tx)\.js$/,
  /^client(-.*)?\.js$/,
  /^chat-sync-merge\.js$/,
  /^compute(-.*)?\.js$/,
  /^intents(-.*)?\.js$/,
  /^wallets(-.*)?\.js$/,
  /^octra-privacy(-.*)?\.js$/,
  /^wire-protocol\.js$/,
  /^errors\.js$/,
  /^networks\.js$/,
  /^playbook\.js$/,
  /^ring\.js$/,
  /^octra-docs\.js$/,
  /^bridge-abi\.js$/,
  /^agent-names\.js$/,
  /^handoff-markdown\.js$/,
  /^local-store-format\.js$/,
  /^settings-schema\.js$/,
  /^chat-format\.js$/,
  /^octra-price\.js$/
];

function isPureModule(rel) {
  return rel.startsWith('lib/') && PURE_BASENAME_PATTERNS.some(re => re.test(path.basename(rel)));
}

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'program' || ent.name === 'dist') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
  }
  return out;
}

function walkAst(node, visit, parent = null) {
  if (!node || typeof node !== 'object') return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) if (item && typeof item.type === 'string') walkAst(item, visit, node);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visit, node);
    }
  }
}

function bindingNames(param, out = []) {
  if (!param || typeof param !== 'object') return out;
  if (param.type === 'Identifier') out.push(param.name);
  else if (param.type === 'AssignmentPattern') bindingNames(param.left, out);
  else if (param.type === 'RestElement') bindingNames(param.argument, out);
  else if (param.type === 'ArrayPattern') for (const el of param.elements || []) bindingNames(el, out);
  else if (param.type === 'ObjectPattern')
    for (const prop of param.properties || []) bindingNames(prop.value ?? prop.argument, out);
  return out;
}

function paramUsedMeaningfully(bodyNode, name) {
  let used = false;
  function scan(node, parent) {
    if (!node || typeof node !== 'object' || used) return;
    if (
      node.type === 'UnaryExpression' &&
      node.operator === 'void' &&
      node.argument?.type === 'Identifier' &&
      node.argument.name === name
    )
      return;
    if (node.type === 'ExpressionStatement' && node.expression?.type === 'Identifier' && node.expression.name === name) return;
    if (node.type === 'Identifier' && node.name === name) {
      const isProp = parent?.type === 'MemberExpression' && parent.property === node && !parent.computed;
      const isObjKey = parent?.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand;
      if (!isProp && !isObjKey) {
        used = true;
        return;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) if (item && typeof item.type === 'string') scan(item, node);
      } else if (val && typeof val.type === 'string') {
        scan(val, node);
      }
    }
  }
  scan(bodyNode, null);
  return used;
}

function hasVoidParam(bodyNode, name) {
  let found = false;
  walkAst(bodyNode, n => {
    if (n.type === 'UnaryExpression' && n.operator === 'void' && n.argument?.type === 'Identifier' && n.argument.name === name) {
      found = true;
    }
  });
  return found;
}

function checkHandler(rel, line, label, paramNode, bodyNode, errors) {
  const names = bindingNames(paramNode);
  if (!paramNode || !names.length) {
    errors.push(`${label} without error binding forbidden: ${rel}:${line}`);
    return;
  }
  if (bodyNode.type === 'BlockStatement' && !bodyNode.body.length) {
    errors.push(`empty ${label} forbidden: ${rel}:${line}`);
    return;
  }
  for (const name of names) {
    if (hasVoidParam(bodyNode, name)) errors.push(`fake void ${label} forbidden: ${rel}:${line}`);
    else if (!paramUsedMeaningfully(bodyNode, name)) errors.push(`unused ${label} error binding forbidden: ${rel}:${line}`);
  }
}

function hasProseSemicolon(text) {
  const clean = String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  if (!clean.includes(';')) return false;
  const withoutCharset = clean.replace(/;\s*charset=[^\s;]+/gi, '');
  return /(?:^|[a-zA-Z0-9)])(?:;[ \t]+[a-zA-Z]|; $)/.test(withoutCharset);
}

function checkReadme(errors) {
  const readmePath = path.join(ROOT, 'README.md');
  if (!fs.existsSync(readmePath)) return;
  const lines = fs.readFileSync(readmePath, 'utf8').split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const prose = line.replace(/`[^`]*`/g, '');
    if (prose.includes('\u2014')) errors.push(`em-dash forbidden in README.md:${i + 1}`);
    if (prose.includes('\u2013')) errors.push(`en-dash forbidden in README.md:${i + 1}`);
    if (prose.includes(';')) errors.push(`prose semicolon forbidden in README.md:${i + 1}`);
  }
}

function parseFile(rel) {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const src = raw.startsWith('#!') ? '\n' + raw.slice(raw.indexOf('\n') + 1) : raw;
  return { raw, ast: espree.parse(src, { ecmaVersion: 2024, sourceType: 'module', loc: true, comment: true }) };
}

function main() {
  const errors = [];
  const allFiles = walkFiles(ROOT);
  for (const rel of allFiles)
    if (rel.endsWith('.mjs') && !ALLOWED_MJS.has(rel)) errors.push(`forbidden .mjs file remains: ${rel}`);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (pkg.type !== 'module') errors.push('package.json must set "type": "module"');
  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    errors.push(`package.json must have 0 runtime dependencies, found: ${Object.keys(pkg.dependencies).join(', ')}`);
  }
  const exportsList = Object.entries(pkg.exports || {});
  if (exportsList.length !== 11) errors.push(`expected 11 package.json exports, found ${exportsList.length}`);
  for (const [k, target] of exportsList) {
    if (typeof target !== 'string' || !target.endsWith('.js') || !fs.existsSync(path.join(ROOT, target))) {
      errors.push(`invalid export "${k}" -> "${target}"`);
    }
  }
  const bins = Object.entries(pkg.bin || {});
  if (bins.length !== 3) errors.push(`expected 3 CLI bins, found ${bins.length}`);
  for (const [k, target] of bins) {
    if (typeof target !== 'string' || !target.endsWith('.js') || !fs.existsSync(path.join(ROOT, target))) {
      errors.push(`invalid bin "${k}" -> "${target}"`);
    }
  }

  const wasmSha = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(ROOT, 'dist/agent-cloud.wasm')))
    .digest('hex');
  if (wasmSha !== EXPECTED_WASM_SHA256) errors.push(`dist/agent-cloud.wasm SHA-256 drift: ${wasmSha}`);
  const pvacSha = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(ROOT, 'dist/pvac.wasm')))
    .digest('hex');
  if (pvacSha !== EXPECTED_PVAC_WASM_SHA256) errors.push(`dist/pvac.wasm SHA-256 drift: ${pvacSha}`);

  const sourceFiles = allFiles.filter(
    f => f === 'index.js' || (f.startsWith('lib/') && f.endsWith('.js')) || (f.startsWith('cli/') && f.endsWith('.js'))
  );
  const scriptFiles = allFiles.filter(f => f.startsWith('scripts/') && f.endsWith('.js'));
  const graph = new Map();
  const parsedCache = new Map();

  for (const rel of [...sourceFiles, ...scriptFiles]) {
    let parsed;
    try {
      parsed = parseFile(rel);
    } catch (err) {
      errors.push(`parse error in ${rel}: ${err.message}`);
      continue;
    }
    parsedCache.set(rel, parsed);
    const { raw, ast } = parsed;
    const isSource = sourceFiles.includes(rel);

    if (isSource) {
      const lineCount = raw.split('\n').length - (raw.endsWith('\n') ? 1 : 0);
      if (lineCount > MAX_LINES) errors.push(`line cap exceeded: ${rel} has ${lineCount} lines (max ${MAX_LINES})`);
      for (const c of ast.comments || [])
        if (c.type === 'Line') errors.push(`line comment forbidden in source: ${rel}:${c.loc.start.line}`);
      if (raw.includes('\u2014')) errors.push(`em-dash forbidden in source: ${rel}`);
      if (raw.includes('\u2013')) errors.push(`en-dash forbidden in source: ${rel}`);
    }

    const deps = [];
    walkAst(ast, node => {
      if (isSource) {
        const strVal =
          node.type === 'Literal' && typeof node.value === 'string'
            ? node.value
            : node.type === 'TemplateElement'
              ? (node.value?.cooked ?? node.value?.raw ?? '')
              : null;
        if (strVal !== null && hasProseSemicolon(strVal)) {
          errors.push(`prose semicolon forbidden in source string: ${rel}:${node.loc.start.line}`);
        }
      }
      if (
        (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
        node.source?.type === 'Literal' &&
        typeof node.source.value === 'string'
      ) {
        deps.push({ spec: node.source.value, line: node.loc.start.line });
      }
      if (node.type === 'ImportExpression') {
        if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
          deps.push({ spec: node.source.value, line: node.loc.start.line });
        } else if (isSource && isPureModule(rel)) {
          errors.push(`non-literal dynamic import forbidden in pure module: ${rel}:${node.loc.start.line}`);
        }
      }
      if (node.type === 'CatchClause') {
        checkHandler(rel, node.loc.start.line, 'catch', node.param, node.body, errors);
      }
      if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && !node.callee.computed) {
        const prop = node.callee.property?.name;
        if (prop === 'catch' && node.arguments.length >= 1) {
          const fn = node.arguments[0];
          if (fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression') {
            checkHandler(rel, fn.loc.start.line, 'promise .catch', fn.params[0] || null, fn.body, errors);
          }
        }
        if (prop === 'then' && node.arguments.length >= 2) {
          const fn = node.arguments[1];
          if (fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression') {
            checkHandler(rel, fn.loc.start.line, 'promise .then reject', fn.params[0] || null, fn.body, errors);
          }
        }
        if (
          isSource &&
          rel !== 'lib/fs-safe.js' &&
          (prop === 'unlinkSync' || prop === 'rmSync' || prop === 'unlink' || prop === 'rm') &&
          ((node.callee.object?.type === 'Identifier' && node.callee.object.name === 'fs') ||
            (node.callee.object?.type === 'MemberExpression' && node.callee.object.property?.name === 'promises'))
        ) {
          errors.push(`use lib/fs-safe.js removeIfExists instead of fs.${prop}: ${rel}:${node.loc.start.line}`);
        }
      }
      if (
        isSource &&
        rel !== 'lib/fs-safe.js' &&
        node.type === 'CallExpression' &&
        node.callee?.type === 'Identifier' &&
        (node.callee.name === 'unlinkSync' || node.callee.name === 'rmSync')
      ) {
        errors.push(`use lib/fs-safe.js removeIfExists instead of ${node.callee.name}: ${rel}:${node.loc.start.line}`);
      }
      if (
        isSource &&
        node.type === 'ThrowStatement' &&
        node.argument?.type === 'NewExpression' &&
        node.argument.callee?.type === 'Identifier' &&
        node.argument.callee.name === 'Error'
      ) {
        errors.push(`use typed OctraError subclass instead of raw throw new Error: ${rel}:${node.loc.start.line}`);
      }
    });

    const localEdges = [];
    for (const d of deps) {
      if (isSource && isPureModule(rel) && FORBIDDEN_PURE_BUILTINS.has(d.spec)) {
        errors.push(`forbidden I/O import "${d.spec}" in pure module ${rel}:${d.line}`);
      }
      if (d.spec.startsWith('.')) {
        const resolved = path.normalize(path.join(path.dirname(rel), d.spec)).replace(/\\/g, '/');
        if (isSource) localEdges.push(resolved);
        if (!fs.existsSync(path.join(ROOT, resolved))) errors.push(`broken relative import "${d.spec}" in ${rel}:${d.line}`);
      }
    }
    if (isSource) graph.set(rel, localEdges);
  }

  for (const rel of sourceFiles) {
    if (!isPureModule(rel)) continue;
    const seen = new Set();
    const stack = [...(graph.get(rel) || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      const p = parsedCache.get(cur);
      if (p) {
        walkAst(p.ast, node => {
          if (node.type === 'ImportExpression' && (node.source?.type !== 'Literal' || typeof node.source.value !== 'string')) {
            errors.push(`pure module ${rel} transitively uses non-literal dynamic import via ${cur}:${node.loc.start.line}`);
          }
          const spec =
            (node.type === 'ImportDeclaration' ||
              node.type === 'ExportNamedDeclaration' ||
              node.type === 'ExportAllDeclaration' ||
              node.type === 'ImportExpression') &&
            node.source?.type === 'Literal'
              ? node.source.value
              : null;
          if (spec && FORBIDDEN_PURE_BUILTINS.has(spec)) {
            errors.push(`pure module ${rel} transitively imports "${spec}" via ${cur}`);
          }
        });
      }
      for (const nxt of graph.get(cur) || []) stack.push(nxt);
    }
  }

  const state = new Map();
  const trail = [];
  function dfs(node) {
    state.set(node, 1);
    trail.push(node);
    for (const nxt of graph.get(node) || []) {
      if (!graph.has(nxt)) continue;
      if (state.get(nxt) === 1) {
        const idx = trail.indexOf(nxt);
        errors.push(`circular import: ${[...trail.slice(idx), nxt].join(' -> ')}`);
      } else if (!state.get(nxt)) {
        dfs(nxt);
      }
    }
    trail.pop();
    state.set(node, 2);
  }
  for (const rel of sourceFiles) if (!state.get(rel)) dfs(rel);

  const directExports = new Map();
  const starReexports = new Map();
  const collectExports = rel => {
    const ast = parsedCache.get(rel)?.ast;
    if (!ast) return;
    const exps = new Set();
    const stars = [];
    for (const n of ast.body) {
      if (n.type === 'ExportNamedDeclaration') {
        if (n.declaration?.id?.name) exps.add(n.declaration.id.name);
        if (n.declaration?.declarations) {
          for (const d of n.declaration.declarations) for (const name of bindingNames(d.id)) exps.add(name);
        }
        for (const sp of n.specifiers || []) exps.add(sp.exported.name);
      } else if (n.type === 'ExportDefaultDeclaration') {
        exps.add('default');
      } else if (n.type === 'ExportAllDeclaration' && n.source?.value?.startsWith('.')) {
        stars.push(path.normalize(path.join(path.dirname(rel), n.source.value)).replace(/\\/g, '/'));
      }
    }
    directExports.set(rel, exps);
    starReexports.set(rel, stars);
  };
  for (const rel of sourceFiles) collectExports(rel);
  const resolvedExports = (rel, seen = new Set()) => {
    if (seen.has(rel)) return new Set();
    seen.add(rel);
    const out = new Set(directExports.get(rel) || []);
    for (const target of starReexports.get(rel) || []) {
      for (const name of resolvedExports(target, seen)) out.add(name);
    }
    return out;
  };
  for (const rel of sourceFiles) {
    const ast = parsedCache.get(rel)?.ast;
    if (!ast) continue;
    for (const n of ast.body) {
      const isNamed = (n.type === 'ImportDeclaration' || n.type === 'ExportNamedDeclaration') && n.source?.value?.startsWith('.');
      if (!isNamed) continue;
      const target = path.normalize(path.join(path.dirname(rel), n.source.value)).replace(/\\/g, '/');
      if (!directExports.has(target)) continue;
      const avail = resolvedExports(target);
      for (const sp of n.specifiers || []) {
        if (sp.type === 'ImportNamespaceSpecifier') continue;
        const need = sp.type === 'ImportDefaultSpecifier' ? 'default' : sp.imported?.name || sp.local?.name;
        if (need && !avail.has(need)) {
          errors.push(`unresolved named import "${need}" from "${n.source.value}" in ${rel}:${n.loc.start.line}`);
        }
      }
    }
  }

  checkReadme(errors);
  const totalSourceLines = sourceFiles.reduce((acc, rel) => {
    const raw = parsedCache.get(rel)?.raw || '';
    return acc + raw.split('\n').length - (raw.endsWith('\n') ? 1 : 0);
  }, 0);
  if (totalSourceLines > MAX_TOTAL_SOURCE_LINES) {
    errors.push(`total source LOC cap exceeded: ${totalSourceLines} lines (max ${MAX_TOTAL_SOURCE_LINES})`);
  }

  if (errors.length > 0) {
    console.error(
      `lint-arch FAILED (${errors.length} violation(s), ${sourceFiles.length} source files, ${totalSourceLines} LOC):`
    );
    for (const e of errors.slice(0, 80)) console.error(`  - ${e}`);
    if (errors.length > 80) console.error(`  ... and ${errors.length - 80} more`);
    process.exit(1);
  }
  console.log(`lint-arch OK (${sourceFiles.length} source files, ${totalSourceLines} LOC, 0 violations)`);
}

main();
