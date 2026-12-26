/**
 * Zero-dependency multi-language syntax highlighter for AgentMarkdown code blocks.
 *
 * Guarantees:
 * - Lossless tokenization: concatenating all token values reproduces `code` byte-for-byte.
 * - Zero external packages, zero network requests, zero font-metric changes (`iiii` == `MMMM`).
 * - Styled via Light/Dark CSS custom properties with >= 4.5:1 WCAG AA contrast.
 */

export type SyntaxTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "function"
  | "type"
  | "operator"
  | "property"
  | "punctuation"
  | "tag"
  | "attr"
  | "variable";

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  value: string;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  bash: "bash",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  ts: "ts",
  typescript: "ts",
  tsx: "ts",
  js: "ts",
  javascript: "ts",
  jsx: "ts",
  py: "python",
  python: "python",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  html: "html",
  xml: "html",
  css: "css",
  swift: "swift",
  kotlin: "kotlin",
  kt: "kotlin",
  go: "go",
  golang: "go",
  rust: "rust",
  rs: "rust",
  java: "java",
  md: "markdown",
  markdown: "markdown",
};

export function normalizeCodeLanguage(lang: string | null | undefined): string | null {
  if (!lang) return null;
  const cleaned = lang.trim().toLowerCase();
  return LANGUAGE_ALIASES[cleaned] ?? null;
}

const KEYWORDS: Record<string, ReadonlySet<string>> = {
  ts: new Set([
    "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
    "false", "finally", "for", "from", "function", "if", "implements", "import",
    "in", "instanceof", "interface", "let", "new", "null", "of", "package",
    "private", "protected", "public", "readonly", "return", "satisfies", "static",
    "super", "switch", "this", "throw", "true", "try", "type", "typeof",
    "undefined", "var", "void", "while", "with", "yield",
  ]),
  python: new Set([
    "False", "None", "True", "and", "as", "assert", "async", "await", "break",
    "class", "continue", "def", "del", "elif", "else", "except", "finally",
    "for", "from", "global", "if", "import", "in", "is", "lambda", "match",
    "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with",
    "yield",
  ]),
  bash: new Set([
    "case", "do", "done", "elif", "else", "esac", "export", "fi", "for",
    "function", "if", "in", "local", "readonly", "return", "select", "set",
    "then", "until", "while", "curl", "echo", "cd", "ls", "cat", "grep", "git",
    "npm", "npx", "pnpm", "yarn", "python", "python3", "node", "docker", "gcloud",
    "kubectl", "sudo", "chmod", "mkdir", "rm", "cp", "mv", "awk", "sed", "jq",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
    "DELETE", "CREATE", "TABLE", "ALTER", "DROP", "INDEX", "VIEW", "JOIN",
    "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "ON", "AS", "AND",
    "OR", "NOT", "IN", "IS", "NULL", "TRUE", "FALSE", "ORDER", "BY", "GROUP",
    "HAVING", "LIMIT", "OFFSET", "DISTINCT", "UNION", "ALL", "CASE", "WHEN",
    "THEN", "ELSE", "END", "EXISTS", "WITH", "PRIMARY", "KEY", "FOREIGN",
    "REFERENCES", "DEFAULT", "CONSTRAINT", "RETURNING", "ASC", "DESC", "COUNT",
    "SUM", "AVG", "MIN", "MAX", "COALESCE",
  ]),
  swift: new Set([
    "actor", "as", "async", "await", "break", "case", "catch", "class",
    "continue", "default", "defer", "do", "else", "enum", "extension", "false",
    "fileprivate", "final", "for", "func", "guard", "if", "import", "in",
    "init", "internal", "is", "let", "nil", "open", "override", "private",
    "protocol", "public", "repeat", "return", "self", "Self", "static", "struct",
    "super", "switch", "throw", "throws", "true", "try", "typealias", "var",
    "where", "while",
  ]),
  kotlin: new Set([
    "abstract", "as", "break", "by", "catch", "class", "companion", "const",
    "constructor", "continue", "data", "do", "else", "enum", "false", "final",
    "finally", "for", "fun", "if", "import", "in", "init", "interface",
    "internal", "is", "lateinit", "null", "object", "open", "override",
    "package", "private", "protected", "public", "return", "sealed", "super",
    "suspend", "this", "throw", "true", "try", "typealias", "val", "var",
    "when", "while",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else",
    "fallthrough", "false", "for", "func", "go", "goto", "if", "import",
    "interface", "iota", "map", "nil", "package", "range", "return", "select",
    "struct", "switch", "true", "type", "var",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn",
    "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let",
    "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self",
    "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while",
  ]),
  java: new Set([
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char",
    "class", "continue", "default", "do", "double", "else", "enum", "extends",
    "false", "final", "finally", "float", "for", "if", "implements", "import",
    "instanceof", "int", "interface", "long", "new", "null", "package",
    "private", "protected", "public", "record", "return", "sealed", "short",
    "static", "super", "switch", "synchronized", "this", "throw", "throws",
    "true", "try", "var", "void", "while",
  ]),
};

function pushToken(tokens: SyntaxToken[], kind: SyntaxTokenKind, value: string): void {
  if (!value) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.kind === kind) {
    prev.value += value;
  } else {
    tokens.push({ kind, value });
  }
}

function tokenizeJson(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re =
    /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]/g;
  let last = 0;
  for (const match of code.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) pushToken(tokens, "plain", code.slice(last, idx));
    const value = match[0]!;
    if (value.startsWith('"')) {
      const rest = code.slice(idx + value.length);
      pushToken(tokens, /^\s*:/.test(rest) ? "property" : "string", value);
    } else if (/^(?:true|false|null)$/.test(value)) {
      pushToken(tokens, "keyword", value);
    } else if (/^-?\d/.test(value)) {
      pushToken(tokens, "number", value);
    } else {
      pushToken(tokens, "punctuation", value);
    }
    last = idx + value.length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

function tokenizeYaml(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const suffix = i < lines.length - 1 ? "\n" : "";
    if (/^\s*#/.test(line)) {
      pushToken(tokens, "comment", line + suffix);
      continue;
    }
    const keyMatch = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:)(.*)$/.exec(line);
    if (keyMatch) {
      pushToken(tokens, "plain", keyMatch[1]!);
      pushToken(tokens, "property", keyMatch[2]!);
      pushToken(tokens, "punctuation", keyMatch[3]!);
      tokenizeYamlValue(tokens, keyMatch[4]!);
      pushToken(tokens, "plain", suffix);
    } else {
      tokenizeYamlValue(tokens, line);
      pushToken(tokens, "plain", suffix);
    }
  }
  return tokens;
}

function tokenizeYamlValue(tokens: SyntaxToken[], value: string): void {
  const re = /#[^\n]*|"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|\b(?:true|false|null|yes|no)\b|-?\d+(?:\.\d+)?/gi;
  let last = 0;
  for (const match of value.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) pushToken(tokens, "plain", value.slice(last, idx));
    const text = match[0]!;
    if (text.startsWith("#")) pushToken(tokens, "comment", text);
    else if (text.startsWith('"') || text.startsWith("'")) pushToken(tokens, "string", text);
    else if (/^-?\d/.test(text)) pushToken(tokens, "number", text);
    else pushToken(tokens, "keyword", text);
    last = idx + text.length;
  }
  if (last < value.length) pushToken(tokens, "plain", value.slice(last));
}

function tokenizeHtml(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re = /<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9-]*|\/?>|([A-Za-z_:][A-Za-z0-9_.:-]*)(=)("[^"]*"|'[^']*')/g;
  let last = 0;
  for (const match of code.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) pushToken(tokens, "plain", code.slice(last, idx));
    const full = match[0]!;
    if (full.startsWith("<!--")) {
      pushToken(tokens, "comment", full);
    } else if (match[1]) {
      pushToken(tokens, "attr", match[1]);
      pushToken(tokens, "operator", match[2]!);
      pushToken(tokens, "string", match[3]!);
    } else if (full.startsWith("<")) {
      pushToken(tokens, "tag", full);
    } else {
      pushToken(tokens, "punctuation", full);
    }
    last = idx + full.length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

function tokenizeCss(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re =
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[a-z-]+|--[a-zA-Z0-9-]+|#[0-9a-fA-F]{3,8}\b|-?\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|dvh|ms|s|deg|fr)?\b|[a-z-]+(?=\s*:)|[{}();:,]/g;
  let last = 0;
  for (const match of code.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) pushToken(tokens, "plain", code.slice(last, idx));
    const text = match[0]!;
    if (text.startsWith("/*")) pushToken(tokens, "comment", text);
    else if (text.startsWith('"') || text.startsWith("'")) pushToken(tokens, "string", text);
    else if (text.startsWith("@")) pushToken(tokens, "keyword", text);
    else if (text.startsWith("--")) pushToken(tokens, "variable", text);
    else if (text.startsWith("#") || /^-?\d/.test(text)) pushToken(tokens, "number", text);
    else if (/^[{}();:,]$/.test(text)) pushToken(tokens, "punctuation", text);
    else pushToken(tokens, "property", text);
    last = idx + text.length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

function tokenizeMarkdown(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const suffix = i < lines.length - 1 ? "\n" : "";
    if (/^\s*#{1,6}\s/.test(line)) {
      pushToken(tokens, "keyword", line + suffix);
    } else if (/^\s*>/.test(line)) {
      pushToken(tokens, "comment", line + suffix);
    } else if (/^\s*(?:```|~~~)/.test(line)) {
      pushToken(tokens, "type", line + suffix);
    } else {
      const re = /`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)/g;
      let last = 0;
      for (const match of line.matchAll(re)) {
        const idx = match.index ?? 0;
        if (idx > last) pushToken(tokens, "plain", line.slice(last, idx));
        const text = match[0]!;
        if (text.startsWith("`")) pushToken(tokens, "string", text);
        else if (text.startsWith("**")) pushToken(tokens, "keyword", text);
        else pushToken(tokens, "function", text);
        last = idx + text.length;
      }
      if (last < line.length) pushToken(tokens, "plain", line.slice(last));
      pushToken(tokens, "plain", suffix);
    }
  }
  return tokens;
}

function tokenizeBash(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const kw = KEYWORDS.bash!;
  const re =
    /#[^\n]*|"(?:\\.|[^"\\])*"|'[^']*'|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|(?:^|\s)--?[A-Za-z0-9][A-Za-z0-9_-]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_-]*\b|[|&;<>()=]/g;
  let last = 0;
  for (const match of code.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) pushToken(tokens, "plain", code.slice(last, idx));
    const text = match[0]!;
    if (text.startsWith("#")) {
      pushToken(tokens, "comment", text);
    } else if (text.startsWith('"') || text.startsWith("'")) {
      pushToken(tokens, "string", text);
    } else if (text.startsWith("$")) {
      pushToken(tokens, "variable", text);
    } else if (/^\s*--?/.test(text)) {
      const lead = text.match(/^\s*/)?.[0] ?? "";
      if (lead) pushToken(tokens, "plain", lead);
      pushToken(tokens, "attr", text.slice(lead.length));
    } else if (/^\d/.test(text)) {
      pushToken(tokens, "number", text);
    } else if (/^[|&;<>()=]$/.test(text)) {
      pushToken(tokens, "operator", text);
    } else if (kw.has(text)) {
      pushToken(tokens, "keyword", text);
    } else {
      pushToken(tokens, "plain", text);
    }
    last = idx + text.length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

function tokenizeGenericCode(code: string, lang: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const kw = KEYWORDS[lang] ?? KEYWORDS.ts!;
  const isPython = lang === "python";
  const isSql = lang === "sql";

  const re = isPython
    ? /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[A-Za-z_][A-Za-z0-9_.]*|\b0[xXoObB][0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[+\-*/%=!<>&|^~?:]+|[()[\]{}.,;]/g
    : isSql
      ? /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[=<>!+\-*/]+|[(),;.]/g
      : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[A-Za-z_][A-Za-z0-9_]*|\b0[xXoObB][0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b|[+\-*/%=!<>&|^~?:]+|[()[\]{}.,;]/g;

  let last = 0;
  for (const match of code.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) pushToken(tokens, "plain", code.slice(last, idx));
    const text = match[0]!;
    const after = code[idx + text.length] ?? "";

    if (
      text.startsWith("//") ||
      text.startsWith("/*") ||
      (isPython && text.startsWith("#")) ||
      (isSql && text.startsWith("--"))
    ) {
      pushToken(tokens, "comment", text);
    } else if (text.startsWith('"') || text.startsWith("'") || text.startsWith("`")) {
      pushToken(tokens, "string", text);
    } else if (text.startsWith("@")) {
      pushToken(tokens, "attr", text);
    } else if (/^\d/.test(text)) {
      pushToken(tokens, "number", text);
    } else if (/^[()[\]{}.,;]$/.test(text)) {
      pushToken(tokens, "punctuation", text);
    } else if (/^[+\-*/%=!<>&|^~?:]+$/.test(text)) {
      pushToken(tokens, "operator", text);
    } else if (isSql ? kw.has(text.toUpperCase()) : kw.has(text)) {
      pushToken(tokens, "keyword", text);
    } else if (after === "(") {
      pushToken(tokens, "function", text);
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(text) && !isSql) {
      pushToken(tokens, "type", text);
    } else {
      pushToken(tokens, "plain", text);
    }
    last = idx + text.length;
  }
  if (last < code.length) pushToken(tokens, "plain", code.slice(last));
  return tokens;
}

export function tokenizeCode(code: string, language: string | null | undefined): SyntaxToken[] {
  if (!code) return [];
  const lang = normalizeCodeLanguage(language);
  if (!lang) return [{ kind: "plain", value: code }];

  switch (lang) {
    case "json":
      return tokenizeJson(code);
    case "yaml":
      return tokenizeYaml(code);
    case "html":
      return tokenizeHtml(code);
    case "css":
      return tokenizeCss(code);
    case "markdown":
      return tokenizeMarkdown(code);
    case "bash":
      return tokenizeBash(code);
    default:
      return tokenizeGenericCode(code, lang);
  }
}
