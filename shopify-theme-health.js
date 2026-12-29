
#!/usr/bin/env node
/**
 * shopify-theme-health.js
 *
 * Static health check for a local Shopify Online Store 2.0 theme folder
 * (for example one downloaded with `shopify theme pull`). No dependencies.
 *
 * Checks:
 *   - required files and folders, core templates
 *   - invalid JSON (settings, templates, locales, {% schema %} blocks)
 *   - unbalanced Liquid tags and {{ }} / {% %} delimiters
 *   - render / include / section / asset references to files that do not exist
 *   - translation keys used in the theme but missing from locales/en.default.json
 *   - section and block schema problems (missing name, duplicate ids, unknown setting types)
 *   - unused snippets and sections
 *   - quick wins: img without alt, missing viewport or lang, console.log,
 *     document.write, eval, http:// URLs, oversized assets, stray files
 *
 * This is a heuristic complement to `shopify theme check`, not a replacement for it.
 *
 * Usage:
 *   node shopify-theme-health.js [themePath] [--json] [--strict] [--no-color]
 *
 * Exit codes: 0 = healthy, 1 = problems found, 2 = bad input.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node shopify-theme-health.js [themePath] [--json] [--strict] [--no-color]

  themePath    Theme folder to check (default: current directory)
  --json       Print the report as JSON
  --strict     Treat warnings as failures
  --no-color   Plain-text output`;

const argv = process.argv.slice(2);

if (argv.includes('-h') || argv.includes('--help')) {
  console.log(USAGE);
  process.exit(0);
}

const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
const positional = argv.filter((arg) => !arg.startsWith('-'));
const themeRoot = path.resolve(positional[0] || '.');
const JSON_OUTPUT = flags.has('--json');
const STRICT = flags.has('--strict');
const COLOR = Boolean(process.stdout.isTTY) && !JSON_OUTPUT && !flags.has('--no-color');

if (!fs.existsSync(themeRoot) || !fs.statSync(themeRoot).isDirectory()) {
  console.error(`Not a directory: ${themeRoot}\n\n${USAGE}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Reference data. Adjust when Shopify changes its conventions.
// ---------------------------------------------------------------------------

const REQUIRED_FILES = [
  'layout/theme.liquid',
  'config/settings_schema.json',
  'config/settings_data.json',
  'locales/en.default.json',
];
const REQUIRED_FOLDERS = ['layout', 'config', 'locales', 'templates'];
const RECOMMENDED_FOLDERS = ['sections', 'snippets', 'assets'];
const CORE_TEMPLATES = ['index', 'product', 'collection', 'cart', 'page', 'search', '404', 'blog', 'article'];
const LARGE_ASSET_BYTES = 500 * 1024;

const SETTING_TYPES = new Set([
  'text', 'textarea', 'richtext', 'inline_richtext', 'html', 'liquid', 'url', 'link', 'link_list',
  'image_picker', 'video', 'video_url', 'product', 'product_list', 'collection', 'collection_list',
  'blog', 'page', 'article', 'metaobject', 'metaobject_list', 'variant', 'icon',
  'color', 'color_background', 'color_scheme', 'color_scheme_group', 'font', 'font_picker',
  'checkbox', 'radio', 'select', 'number', 'range', 'text_alignment', 'header', 'paragraph',
]);

const BLOCK_CLOSERS = {
  if: 'endif', unless: 'endunless', ifchanged: 'endifchanged', case: 'endcase',
  for: 'endfor', tablerow: 'endtablerow', capture: 'endcapture', form: 'endform',
  paginate: 'endpaginate', javascript: 'endjavascript', stylesheet: 'endstylesheet', style: 'endstyle',
};
const BLOCK_OPENERS = new Set(Object.keys(BLOCK_CLOSERS));
const CLOSER_TO_OPENER = new Map(Object.entries(BLOCK_CLOSERS).map(([open, close]) => [close, open]));

// Regions that are not checked as Liquid: comments, raw output, and schema JSON.
const OPAQUE_REGIONS = [
  /\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g,
  /\{%-?\s*raw\s*-?%\}[\s\S]*?\{%-?\s*endraw\s*-?%\}/g,
  /\{%-?\s*schema\s*-?%\}[\s\S]*?\{%-?\s*endschema\s*-?%\}/g,
];
const SCHEMA_RE = /\{%-?\s*schema\s*-?%\}([\s\S]*?)\{%-?\s*endschema\s*-?%\}/g;

const PATTERN_CHECKS = [
  { re: /\bdocument\.write\s*\(/g, severity: 'warning', message: 'document.write() blocks page rendering' },
  { re: /\beval\s*\(/g, severity: 'warning', message: 'eval() is a security and performance risk' },
  { re: /\bdebugger\b/g, severity: 'warning', message: 'debugger statement left in code' },
  { re: /\bconsole\.(?:log|debug|info)\s*\(/g, severity: 'info', message: 'console output left in code' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const findings = [];

function add(severity, file, message, line) {
  findings.push({ severity, file: file || null, line: line || null, message });
}

function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

// Replace opaque regions with spaces, keeping newlines so line numbers stay correct.
function blankOpaqueRegions(src) {
  return OPAQUE_REGIONS.reduce(
    (out, re) => out.replace(re, (match) => match.replace(/[^\n]/g, ' ')),
    src
  );
}

function flattenKeys(obj, prefix = '', out = new Set()) {
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flattenKeys(value, full, out);
    else out.add(full);
  }
  return out;
}

// Reports unclosed or mismatched {{ }} and {% %} delimiters.
function unbalancedDelimiters(code) {
  const issues = [];
  const re = /\{\{|\{%|\}\}|%\}/g;
  let open = null;
  for (const m of code.matchAll(re)) {
    const token = m[0];
    if (token === '{{' || token === '{%') {
      if (open) {
        issues.push({ index: open.index, message: `"${open.token}" is not closed before "${token}" starts` });
      }
      open = { index: m.index, token };
    } else if (open) {
      const expected = open.token === '{{' ? '}}' : '%}';
      if (token !== expected) {
        issues.push({ index: open.index, message: `"${open.token}" is closed with "${token}"` });
      }
      open = null;
    }
  }
  if (open) issues.push({ index: open.index, message: `"${open.token}" is never closed` });
  return issues;
}

// Reports unmatched block tags such as {% if %} without {% endif %}.
function blockTagIssues(code) {
  const issues = [];
  const stack = [];
  const tagRe = /\{%-?\s*([a-zA-Z_]\w*)([\s\S]*?)-?%\}/g;

  const handle = (name, line) => {
    if (BLOCK_OPENERS.has(name)) {
      stack.push({ name, line });
    } else if (CLOSER_TO_OPENER.has(name)) {
      const opener = CLOSER_TO_OPENER.get(name);
      const top = stack.pop();
      if (!top) {
        issues.push({ line, message: `{% ${name} %} has no matching {% ${opener} %}` });
      } else if (top.name !== opener) {
        issues.push({ line, message: `{% ${name} %} closes {% ${top.name} %} from line ${top.line}` });
      }
    }
  };

  for (const m of code.matchAll(tagRe)) {
    const line = lineOf(code, m.index);
    if (m[1] === 'liquid') {
      // {% liquid %} holds one tag per line without braces.
      m[2].split('\n').forEach((text, i) => {
        const word = text.trim().match(/^[a-zA-Z_]\w*/);
        if (word) handle(word[0], line + i);
      });
    } else {
      handle(m[1], line);
    }
  }

  for (const open of stack) {
    issues.push({
      line: open.line,
      message: `{% ${open.name} %} is never closed (expected {% ${BLOCK_CLOSERS[open.name]} %})`,
    });
  }
  return issues;
}

// Checks a settings list (theme settings, section settings, or block settings).
function checkSettings(list, { file, line, scope, seen }) {
  if (!Array.isArray(list)) return;
  for (const setting of list) {
    if (!setting || typeof setting !== 'object') continue;
    if (setting.type === 'header' || setting.type === 'paragraph') continue;

    if (!setting.id) {
      add('error', file, `A setting in ${scope} has no "id" (label: "${setting.label || setting.type}")`, line);
      continue;
    }
    if (seen.has(setting.id)) {
      add('error', file, `Duplicate setting id "${setting.id}" in ${scope} (first used in ${seen.get(setting.id)})`, line);
    } else {
      seen.set(setting.id, scope);
    }
    if (!SETTING_TYPES.has(setting.type)) {
      add('warning', file,
        `Unknown setting type "${setting.type}" on "${setting.id}". Check the spelling, or ignore if Shopify added it recently`,
        line);
    }
  }
}

// Validates the {% schema %} block of a section or block file.
function checkSchema(p, src) {
  const matches = [...src.matchAll(SCHEMA_RE)];
  if (matches.length === 0) {
    if (p.startsWith('sections/')) {
      add('info', p, 'No {% schema %} block, so this section will not be configurable in the theme editor');
    }
    return;
  }

  const line = lineOf(src, matches[0].index);
  if (matches.length > 1) {
    add('error', p, 'More than one {% schema %} block', lineOf(src, matches[1].index));
  }

  let schema;
  try {
    schema = JSON.parse(matches[0][1]);
  } catch (err) {
    add('error', p, `Invalid JSON inside {% schema %}: ${err.message}`, line);
    return;
  }
  if (!schema || typeof schema !== 'object') return;

  if (!schema.name) add('error', p, 'Schema has no "name", which the theme editor needs', line);

  checkSettings(schema.settings, { file: p, line, scope: 'section settings', seen: new Map() });

  if (Array.isArray(schema.blocks)) {
    for (const block of schema.blocks) {
      if (!block || typeof block !== 'object') continue;
      if (!block.type) add('error', p, 'A block in the schema has no "type"', line);
      checkSettings(block.settings, {
        file: p, line, scope: `block "${block.type}"`, seen: new Map(),
      });
    }
  }
}

// Walks the theme folder, skipping VCS and tooling directories.
const SKIP_DIRS = new Set(['.git', '.shopify', 'node_modules']);

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Load the theme
// ---------------------------------------------------------------------------

const files = walk(themeRoot).map((abs) => ({
  path: path.relative(themeRoot, abs).split(path.sep).join('/'),
  abs,
  size: fs.statSync(abs).size,
}));
const filePaths = new Set(files.map((f) => f.path));
const dirExists = (dir) => files.some((f) => f.path.startsWith(`${dir}/`));

const texts = new Map(); // raw text of .liquid, .json, .js and .css files
const codes = new Map(); // same, with opaque Liquid regions blanked out
for (const f of files) {
  if (!/\.(liquid|json|js|css)$/.test(f.path)) continue;
  try {
    const src = fs.readFileSync(f.abs, 'utf8').replace(/^\uFEFF/, '');
    texts.set(f.path, src);
    codes.set(f.path, f.path.endsWith('.liquid') ? blankOpaqueRegions(src) : src);
  } catch (err) {
    add('warning', f.path, `Could not read file: ${err.message}`);
  }
}

const snippetNames = new Set();
const sectionNames = new Set();
const usedSnippets = new Set();
const usedSections = new Set();
for (const p of filePaths) {
  if (p.startsWith('snippets/') && p.endsWith('.liquid')) {
    snippetNames.add(p.slice('snippets/'.length, -'.liquid'.length));
  }
  if (p.startsWith('sections/') && p.endsWith('.liquid')) {
    sectionNames.add(p.slice('sections/'.length, -'.liquid'.length));
  }
}
const assetNames = new Set(
  [...filePaths].filter((p) => p.startsWith('assets/')).map((p) => p.slice('assets/'.length))
);

const jsonCache = new Map();
function readJson(p) {
  if (!jsonCache.has(p)) {
    let value;
    if (texts.has(p)) {
      try {
        value = JSON.parse(texts.get(p));
      } catch (err) {
        add('error', p, `Invalid JSON: ${err.message}`);
      }
    }
    jsonCache.set(p, value);
  }
  return jsonCache.get(p);
}

// ---------------------------------------------------------------------------
// 1. Structure
// ---------------------------------------------------------------------------

for (const p of REQUIRED_FILES) {
  if (!filePaths.has(p)) add('error', p, 'Required file is missing');
}
for (const dir of REQUIRED_FOLDERS) {
  if (!dirExists(dir)) add('error', `${dir}/`, 'Required folder is missing or empty');
}
for (const dir of RECOMMENDED_FOLDERS) {
  if (!dirExists(dir)) add('warning', `${dir}/`, 'Folder is missing or empty');
}

if (dirExists('templates')) {
  const templateNames = new Set(
    [...filePaths]
      .filter((p) => p.startsWith('templates/') && /\.(json|liquid)$/.test(p))
      .map((p) => p.replace(/^templates\//, '').replace(/\.(json|liquid)$/, ''))
  );
  for (const name of CORE_TEMPLATES) {
    if (!templateNames.has(name)) {
      add('warning', 'templates/', `Core template "${name}" not found (templates/${name}.json or .liquid)`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. JSON files and settings
// ---------------------------------------------------------------------------

for (const p of filePaths) {
  if (p.endsWith('.json') && !p.startsWith('assets/')) readJson(p);
}

const settingsSchema = readJson('config/settings_schema.json');
if (settingsSchema !== undefined) {
  if (!Array.isArray(settingsSchema)) {
    add('error', 'config/settings_schema.json', 'Expected a JSON array of setting groups');
  } else {
    const seen = new Map();
    for (const group of settingsSchema) {
      checkSettings(group && group.settings, {
        file: 'config/settings_schema.json',
        line: null,
        scope: `group "${group && group.name}"`,
        seen,
      });
    }
  }
}

const settingsData = readJson('config/settings_data.json');
if (settingsData !== undefined && !(settingsData && typeof settingsData === 'object' && settingsData.current)) {
  add('warning', 'config/settings_data.json', 'Missing a "current" object, so saved theme settings will not apply');
}

// Sections and section groups reference section types; templates reference sections by key.
for (const p of filePaths) {
  if (!p.endsWith('.json') || !/^(templates|sections)\//.test(p)) continue;
  const data = readJson(p);
  if (!data || typeof data !== 'object') continue;

  const sections = data.sections && typeof data.sections === 'object' ? data.sections : {};
  for (const [key, section] of Object.entries(sections)) {
    const type = section && section.type;
    if (typeof type !== 'string' || /[/:]/.test(type)) continue; // app-provided sections use URL-style types
    usedSections.add(type);
    if (!sectionNames.has(type)) {
      add('error', p, `Section "${key}" uses type "${type}", but sections/${type}.liquid does not exist`);
    }
  }

  const order = Array.isArray(data.order) ? data.order : [];
  for (const key of order) {
    if (!(key in sections)) add('error', p, `"order" lists "${key}", which is not defined in "sections"`);
  }
}

// ---------------------------------------------------------------------------
// 3. Layout
// ---------------------------------------------------------------------------

const layout = codes.get('layout/theme.liquid');
if (layout !== undefined) {
  const layoutFile = 'layout/theme.liquid';
  if (!layout.includes('content_for_header')) {
    add('error', layoutFile, 'Missing {{ content_for_header }}. Apps and Shopify scripts will not load');
  }
  if (!layout.includes('content_for_layout')) {
    add('error', layoutFile, 'Missing {{ content_for_layout }}. Page content will not render');
  }
  if (!/<html\b[^>]*\blang\s*=/i.test(layout)) {
    add('warning', layoutFile, 'The <html> tag has no lang attribute');
  }
  if (!/name\s*=\s*["']viewport["']/i.test(layout)) {
    add('warning', layoutFile, 'No viewport meta tag. The mobile layout may break');
  }
}

// ---------------------------------------------------------------------------
// 4. Liquid files: syntax, references, translations, markup
// ---------------------------------------------------------------------------

const en = readJson('locales/en.default.json');
const translationKeys = en && typeof en === 'object' ? flattenKeys(en) : null;
const reportedKeys = new Set();

function checkTranslationKey(file, key, line) {
  if (!translationKeys || translationKeys.has(key)) return;
  const id = `${file}|${key}`;
  if (reportedKeys.has(id)) return;
  reportedKeys.add(id);
  add('warning', file, `Translation key "${key}" is missing from locales/en.default.json`, line);
}

const RENDER_RE = /\{%-?\s*(?:render|include)\s+['"]([^'"]+)['"]/g;
const SECTION_RE = /\{%-?\s*section\s+['"]([^'"]+)['"]/g;
const ASSET_RE = /(['"])([^'"\n]+)\1\s*\|\s*asset_(?:img_)?url\b/g;
const LOCAL_T_RE = /(['"])([A-Za-z0-9_.-]+)\1\s*\|\s*t\b/g;
const SCHEMA_T_RE = /"t:([A-Za-z0-9_.-]+)"/g;

for (const p of filePaths) {
  if (!p.endsWith('.liquid')) continue;
  const src = texts.get(p);
  const code = codes.get(p);
  if (src === undefined) continue;

  if (!src.trim()) {
    add('warning', p, 'File is empty');
    continue;
  }

  for (const issue of unbalancedDelimiters(code)) {
    add('error', p, issue.message, lineOf(code, issue.index));
  }
  for (const issue of blockTagIssues(code)) {
    add('error', p, issue.message, issue.line);
  }

  for (const m of code.matchAll(RENDER_RE)) {
    usedSnippets.add(m[1]);
    if (!snippetNames.has(m[1])) {
      add('error', p, `Renders snippets/${m[1]}.liquid, which does not exist`, lineOf(code, m.index));
    }
  }

  for (const m of code.matchAll(SECTION_RE)) {
    usedSections.add(m[1]);
    if (!sectionNames.has(m[1])) {
      add('error', p, `Uses section "${m[1]}", but sections/${m[1]}.liquid does not exist`, lineOf(code, m.index));
    }
  }

  for (const m of code.matchAll(ASSET_RE)) {
    if (!assetNames.has(m[2])) {
      add('error', p, `References assets/${m[2]}, which does not exist`, lineOf(code, m.index));
    }
  }

  for (const m of code.matchAll(LOCAL_T_RE)) {
    checkTranslationKey(p, m[2], lineOf(code, m.index));
  }
  for (const m of src.matchAll(SCHEMA_T_RE)) {
    checkTranslationKey(p, m[1], lineOf(src, m.index));
  }

  const imagesWithoutAlt = [...code.matchAll(/<img\b[^>]*>/gi)].filter((m) => !/\balt\s*=/i.test(m[0]));
  if (imagesWithoutAlt.length) {
    add('warning', p, `${imagesWithoutAlt.length} <img> tag(s) without an alt attribute`,
      lineOf(code, imagesWithoutAlt[0].index));
  }

  scanPatterns(p, code);

  if (p.startsWith('sections/') || p.startsWith('blocks/')) {
    checkSchema(p, src);
  }
}

// Translation keys in JSON templates, sections, and config.
for (const p of filePaths) {
  if (!p.endsWith('.json') || !/^(config|sections|templates)\//.test(p)) continue;
  const src = texts.get(p);
  if (src === undefined) continue;
  for (const m of src.matchAll(SCHEMA_T_RE)) {
    checkTranslationKey(p, m[1], lineOf(src, m.index));
  }
}

// Inline scripts in Liquid files and JavaScript or CSS assets.
function scanPatterns(p, code) {
  for (const { re, severity, message } of PATTERN_CHECKS) {
    const hits = [...code.matchAll(re)];
    if (hits.length) add(severity, p, `${message} (${hits.length}x)`, lineOf(code, hits[0].index));
  }
  const insecure = [...code.matchAll(/http:\/\/[^\s"'<>)]+/g)]
    .filter((m) => !m[0].startsWith('http://www.w3.org/'));
  if (insecure.length) {
    add('warning', p, `Plain http:// URL (${insecure[0][0].slice(0, 60)}). Use https://`,
      lineOf(code, insecure[0].index));
  }
}

for (const p of filePaths) {
  if (/^assets\/.*\.(js|css)$/.test(p) && codes.has(p)) scanPatterns(p, codes.get(p));
}

// ---------------------------------------------------------------------------
// 5. Unused files, assets, and stray files
// ---------------------------------------------------------------------------

for (const name of snippetNames) {
  if (!usedSnippets.has(name)) add('info', `snippets/${name}.liquid`, 'Never rendered or included');
}
for (const name of sectionNames) {
  if (!usedSections.has(name)) add('info', `sections/${name}.liquid`, 'Not used by any template or section group');
}

for (const f of files) {
  if (f.path.startsWith('assets/') && f.size > LARGE_ASSET_BYTES) {
    add('warning', f.path, `Large file (${Math.round(f.size / 1024)} KB). Compress or resize it`);
  }
  if (/(^|\/)(\.DS_Store|Thumbs\.db)$|\.(bak|orig|tmp|swp)$/i.test(f.path)) {
    add('warning', f.path, 'Stray file. Remove it before uploading the theme');
  }
}

// ---------------------------------------------------------------------------
// 6. Report
// ---------------------------------------------------------------------------

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 };
findings.sort((a, b) =>
  SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
  String(a.file).localeCompare(String(b.file)) ||
  (a.line || 0) - (b.line || 0)
);

const counts = { error: 0, warning: 0, info: 0 };
for (const f of findings) counts[f.severity] += 1;

const score = Math.max(0, 100 - counts.error * 10 - counts.warning * 3);
const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
const failed = counts.error > 0 || (STRICT && counts.warning > 0);

if (JSON_OUTPUT) {
  console.log(JSON.stringify({
    theme: themeRoot,
    filesScanned: files.length,
    score,
    grade,
    passed: !failed,
    counts,
    findings,
  }, null, 2));
} else {
  const paint = (code, text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
  const STYLE = { error: ['31', 'ERROR'], warning: ['33', 'WARN'], info: ['36', 'INFO'] };

  const out = [
    `Shopify theme health: ${themeRoot}`,
    `Score ${score}/100 (grade ${grade}) | ${counts.error} errors, ${counts.warning} warnings, ` +
      `${counts.info} info | ${files.length} files scanned`,
    '',
  ];

  if (findings.length === 0) out.push(paint('32', 'No issues found.'));

  for (const f of findings) {
    const [code, label] = STYLE[f.severity];
    const where = `${f.file || '(theme)'}${f.line ? `:${f.line}` : ''}`;
    out.push(`${paint(code, label.padEnd(6))} ${where}  ${f.message}`);
  }

  out.push('');
  if (failed) {
    const note = counts.error === 0 && STRICT ? ' (--strict: warnings count as failures)' : '';
    out.push(paint('31', `FAILED${note}`));
  } else {
    out.push(paint('32', 'PASSED'));
  }
  console.log(out.join('\n'));
}

process.exitCode = failed ? 1 : 0;
