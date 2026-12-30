/**
 * Sandboxed evaluator for Field Calculator expressions.
 *
 * The upstream calculator compiles expressions with `new Function`, which puts
 * every browser global (fetch, localStorage, the Tauri bridge) one identifier
 * away from a formula pasted from a chat or a shared project. This module
 * parses the same JavaScript-flavoured surface the calculator documents and
 * interprets it directly, so an expression can reach exactly: the row's field
 * values, the `props` bag, `$index`, the curated helpers, the constants and
 * the geometry helpers. Nothing else resolves: no globals, no property access
 * except on `props`, no calls except to helpers, no assignment, no `new`, no
 * `this`, no template literals.
 *
 * Grammar (precedence low → high):
 *   ternary   cond ? a : b
 *   nullish   a ?? b
 *   or        a || b
 *   and       a && b
 *   equality  == != === !==
 *   relation  < <= > >=
 *   additive  + -
 *   multiply  * / %
 *   power     a ** b (right-assoc)
 *   unary     - + !
 *   postfix   helper(args)  props["x"]  props.x
 *   primary   number  "string"  'string'  true false null  identifier  ( expr )
 */
import type { Geometry } from "geojson";

export interface SafeExpressionScope {
  /** Bare field names that may appear as identifiers. */
  fields: ReadonlySet<string>;
  helpers: Readonly<Record<string, (...args: unknown[]) => unknown>>;
  constants: Readonly<Record<string, unknown>>;
  /** Names of the per-row geometry helpers (`$length` …), resolved at evaluate time. */
  geometryHelperNames: readonly string[];
}

export interface SafeCompiledExpression {
  evaluate: (
    props: Record<string, unknown>,
    index: number,
    geometryHelpers: readonly ((...args: unknown[]) => unknown)[],
    geometry?: Geometry | null,
  ) => unknown;
  /** Identifiers the expression reads, for callers that want to validate field names. */
  references: readonly string[];
}

// --- tokens -----------------------------------------------------------------

type Token =
  | { type: "num"; value: number; pos: number }
  | { type: "str"; value: string; pos: number }
  | { type: "ident"; value: string; pos: number }
  | { type: "punct"; value: string; pos: number }
  | { type: "end"; pos: number };

const PUNCTUATORS = [
  "===",
  "!==",
  "**",
  "??",
  "||",
  "&&",
  "==",
  "!=",
  "<=",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
  "!",
  "?",
  ":",
  "(",
  ")",
  "[",
  "]",
  ".",
  ",",
];
/** Single-character escapes, as JavaScript reads them. */
const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
  "\\": "\\",
  '"': '"',
  "'": "'",
  "/": "/",
};
const HEX_RE = /^[0-9A-Fa-f]+$/;

/**
 * Decode the escape at `source[at]` (a backslash). Returns the character and
 * the index after the escape; throws for an escape JavaScript would not read
 * the same way, instead of guessing.
 */
function readEscape(source: string, at: number): [string, number] {
  const next = source[at + 1];
  if (next === undefined) throw new SyntaxError(`Unterminated string at position ${at}.`);
  const simple = SIMPLE_ESCAPES[next];
  if (simple !== undefined) return [simple, at + 2];
  if (next === "x" || next === "u") {
    if (next === "u" && source[at + 2] === "{") {
      const close = source.indexOf("}", at + 3);
      const digits = close < 0 ? "" : source.slice(at + 3, close);
      const codePoint = HEX_RE.test(digits) ? Number.parseInt(digits, 16) : Number.NaN;
      if (!(codePoint <= 0x10ffff)) {
        throw new SyntaxError(`Invalid \\u{…} escape at position ${at}.`);
      }
      return [String.fromCodePoint(codePoint), close + 1];
    }
    const length = next === "x" ? 2 : 4;
    const digits = source.slice(at + 2, at + 2 + length);
    if (digits.length !== length || !HEX_RE.test(digits)) {
      throw new SyntaxError(`Invalid \\${next} escape at position ${at}.`);
    }
    return [String.fromCharCode(Number.parseInt(digits, 16)), at + 2 + length];
  }
  throw new SyntaxError(`Unknown escape \\${next} at position ${at}.`);
}

const IDENT_START = /[A-Za-z_$\p{L}]/u;
const IDENT_PART = /[A-Za-z0-9_$\p{L}\p{M}\p{N}]/u;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i))!;
      tokens.push({ type: "num", value: Number(match[0]), pos: i });
      i += match[0].length;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = "";
      while (j < source.length && source[j] !== ch) {
        if (source[j] === "\\") {
          const [decoded, after] = readEscape(source, j);
          value += decoded;
          j = after;
          continue;
        }
        value += source[j];
        j += 1;
      }
      if (j >= source.length) throw new SyntaxError(`Unterminated string at position ${i}.`);
      tokens.push({ type: "str", value, pos: i });
      i = j + 1;
      continue;
    }
    if (ch === "`") {
      throw new SyntaxError('Template literals are not allowed; use "…" strings and concat().');
    }
    if (IDENT_START.test(ch)) {
      let j = i + 1;
      while (j < source.length && IDENT_PART.test(source[j])) j += 1;
      tokens.push({ type: "ident", value: source.slice(i, j), pos: i });
      i = j;
      continue;
    }
    const punct = PUNCTUATORS.find((p) => source.startsWith(p, i));
    if (!punct) {
      throw new SyntaxError(`Unexpected character "${ch}" at position ${i}.`);
    }
    tokens.push({ type: "punct", value: punct, pos: i });
    i += punct.length;
  }
  tokens.push({ type: "end", pos: source.length });
  return tokens;
}

// --- AST --------------------------------------------------------------------

type Node =
  | { kind: "lit"; value: unknown }
  | { kind: "field"; name: string }
  | { kind: "props" }
  | { kind: "index" }
  | { kind: "const"; name: string }
  | { kind: "propsMember"; key: Node }
  | { kind: "call"; helper: string; geometry: boolean; args: Node[] }
  | { kind: "unary"; op: string; arg: Node }
  | { kind: "binary"; op: string; left: Node; right: Node }
  | { kind: "logical"; op: "&&" | "||" | "??"; left: Node; right: Node }
  | { kind: "cond"; test: Node; then: Node; otherwise: Node }
  /** `( inner )`: kept so `(-2) ** 2` is told apart from `-2 ** 2`. */
  | { kind: "paren"; inner: Node };

const FORBIDDEN_IDENTIFIERS = new Set([
  "this",
  "new",
  "function",
  "class",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "await",
  "yield",
  "import",
  "export",
  "return",
  "var",
  "let",
  "const",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "throw",
  "try",
  "catch",
  "finally",
  "with",
  "eval",
  "arguments",
]);

/** Nesting levels (parentheses, unary signs, ternaries) a formula may use. */
const MAX_DEPTH = 200;
/** Operands one run of the same-precedence operators may chain. */
const MAX_CHAIN = 1000;

class Parser {
  private pos = 0;
  private depth = 0;
  readonly references = new Set<string>();

  constructor(
    private readonly tokens: Token[],
    private readonly scope: SafeExpressionScope,
  ) {}

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private next(): Token {
    const token = this.tokens[this.pos];
    this.pos += 1;
    return token;
  }

  private isPunct(value: string): boolean {
    const token = this.peek();
    return token.type === "punct" && token.value === value;
  }

  private expectPunct(value: string): void {
    const token = this.next();
    if (token.type !== "punct" || token.value !== value) {
      throw new SyntaxError(`Expected "${value}" at position ${token.pos}.`);
    }
  }

  /**
   * Run a recursive parse step one level deeper; both the parser and the
   * evaluator recurse per level, so the bound keeps a pathological input from
   * overflowing either stack.
   */
  private nest<T>(parse: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) {
      throw new SyntaxError(`Expression nests more than ${MAX_DEPTH} levels deep.`);
    }
    try {
      return parse();
    } finally {
      this.depth -= 1;
    }
  }

  parseExpression(): Node {
    const node = this.parseTernary();
    const token = this.peek();
    if (token.type !== "end") {
      throw new SyntaxError(`Unexpected ${describe(token)} at position ${token.pos}.`);
    }
    return node;
  }

  private parseTernary(): Node {
    return this.nest(() => {
      const test = this.parseNullish();
      if (!this.isPunct("?")) return test;
      this.next();
      const then = this.parseTernary();
      this.expectPunct(":");
      const otherwise = this.parseTernary();
      return { kind: "cond", test, then, otherwise };
    });
  }

  private parseNullish(): Node {
    let left = this.parseOr();
    while (this.isPunct("??")) {
      this.next();
      left = { kind: "logical", op: "??", left, right: this.parseOr() };
    }
    return left;
  }

  private parseOr(): Node {
    let left = this.parseAnd();
    while (this.isPunct("||")) {
      this.next();
      left = { kind: "logical", op: "||", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): Node {
    let left = this.parseEquality();
    while (this.isPunct("&&")) {
      this.next();
      left = { kind: "logical", op: "&&", left, right: this.parseEquality() };
    }
    return left;
  }

  private parseBinaryLevel(ops: string[], operand: () => Node): Node {
    let left = operand();
    let operands = 1;
    for (;;) {
      const token = this.peek();
      if (token.type !== "punct" || !ops.includes(token.value)) return left;
      operands += 1;
      if (operands > MAX_CHAIN) {
        throw new SyntaxError(`More than ${MAX_CHAIN} operands in a row at position ${token.pos}.`);
      }
      this.next();
      left = { kind: "binary", op: token.value, left, right: operand() };
    }
  }

  private parseEquality(): Node {
    return this.parseBinaryLevel(["===", "!==", "==", "!="], () => this.parseRelational());
  }

  private parseRelational(): Node {
    return this.parseBinaryLevel(["<", "<=", ">", ">="], () => this.parseAdditive());
  }

  private parseAdditive(): Node {
    return this.parseBinaryLevel(["+", "-"], () => this.parseMultiplicative());
  }

  private parseMultiplicative(): Node {
    return this.parseBinaryLevel(["*", "/", "%"], () => this.parsePower());
  }

  private parsePower(): Node {
    const base = this.parseUnary();
    if (!this.isPunct("**")) return base;
    if (base.kind === "unary") {
      // JavaScript refuses `-2 ** 2` as ambiguous; so does this engine.
      throw new SyntaxError(
        `Put parentheses around a unary operand of "**", as (-2) ** 2 or -(2 ** 2), at position ${this.peek().pos}.`,
      );
    }
    this.next();
    // Right-associative, as in JavaScript.
    return { kind: "binary", op: "**", left: base, right: this.parsePower() };
  }

  private parseUnary(): Node {
    const token = this.peek();
    if (
      token.type === "punct" &&
      (token.value === "-" || token.value === "+" || token.value === "!")
    ) {
      this.next();
      return this.nest(() => ({ kind: "unary", op: token.value, arg: this.parseUnary() }));
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Node {
    let node = this.parsePrimary();
    for (;;) {
      if (this.isPunct("[")) {
        if (node.kind !== "props") {
          throw new SyntaxError('Indexing is only allowed on props, as props["field name"].');
        }
        this.next();
        const key = this.parseTernary();
        this.expectPunct("]");
        node = { kind: "propsMember", key };
        continue;
      }
      if (this.isPunct(".")) {
        if (node.kind !== "props") {
          throw new SyntaxError("Property access is only allowed on props, as props.field.");
        }
        this.next();
        const name = this.next();
        if (name.type !== "ident") {
          throw new SyntaxError(`Expected a field name after "props." at position ${name.pos}.`);
        }
        node = { kind: "propsMember", key: { kind: "lit", value: name.value } };
        continue;
      }
      if (this.isPunct("(")) {
        throw new SyntaxError("Only the built-in helper functions can be called.");
      }
      return node;
    }
  }

  private parseArguments(): Node[] {
    this.expectPunct("(");
    const args: Node[] = [];
    if (this.isPunct(")")) {
      this.next();
      return args;
    }
    for (;;) {
      args.push(this.parseTernary());
      if (this.isPunct(",")) {
        this.next();
        continue;
      }
      this.expectPunct(")");
      return args;
    }
  }

  private parsePrimary(): Node {
    const token = this.next();
    switch (token.type) {
      case "num":
        return { kind: "lit", value: token.value };
      case "str":
        return { kind: "lit", value: token.value };
      case "punct":
        if (token.value === "(") {
          const inner = this.parseTernary();
          this.expectPunct(")");
          return { kind: "paren", inner };
        }
        throw new SyntaxError(`Unexpected "${token.value}" at position ${token.pos}.`);
      case "end":
        throw new SyntaxError("Unexpected end of expression.");
      case "ident":
        return this.parseIdentifier(token.value, token.pos);
    }
  }

  private parseIdentifier(name: string, pos: number): Node {
    if (name === "true") return { kind: "lit", value: true };
    if (name === "false") return { kind: "lit", value: false };
    if (name === "null") return { kind: "lit", value: null };
    // A missing field reads as undefined, so the literal must be undefined too
    // for `field === undefined` to keep its JavaScript meaning.
    if (name === "undefined") return { kind: "lit", value: undefined };
    if (FORBIDDEN_IDENTIFIERS.has(name)) {
      throw new SyntaxError(`"${name}" is not allowed in a field expression.`);
    }
    if (name === "props") return { kind: "props" };
    if (name === "$index") return { kind: "index" };
    if (this.scope.geometryHelperNames.includes(name)) {
      if (!this.isPunct("(")) throw new SyntaxError(`${name} must be called, as ${name}("unit").`);
      return { kind: "call", helper: name, geometry: true, args: this.parseArguments() };
    }
    if (Object.hasOwn(this.scope.helpers, name)) {
      if (!this.isPunct("("))
        throw new SyntaxError(`${name} is a function; call it as ${name}(…).`);
      return { kind: "call", helper: name, geometry: false, args: this.parseArguments() };
    }
    if (Object.hasOwn(this.scope.constants, name)) return { kind: "const", name };
    if (this.scope.fields.has(name)) {
      this.references.add(name);
      return { kind: "field", name };
    }
    throw new SyntaxError(
      `Unknown name "${name}" at position ${pos}. Use a field name, props["…"], or a helper such as ${Object.keys(this.scope.helpers).slice(0, 3).join(", ")}.`,
    );
  }
}

function describe(token: Token): string {
  switch (token.type) {
    case "num":
      return `number ${token.value}`;
    case "str":
      return `string "${token.value}"`;
    case "ident":
      return `"${token.value}"`;
    case "punct":
      return `"${token.value}"`;
    case "end":
      return "end of expression";
  }
}

// --- evaluation -------------------------------------------------------------

function binary(op: string, a: unknown, b: unknown): unknown {
  switch (op) {
    case "+":
      // JavaScript semantics on purpose: "a" + 1 concatenates, as the upstream
      // calculator did, so existing expressions keep their results.
      return (a as number) + (b as number);
    case "-":
      return (a as number) - (b as number);
    case "*":
      return (a as number) * (b as number);
    case "/":
      return (a as number) / (b as number);
    case "%":
      return (a as number) % (b as number);
    case "**":
      return (a as number) ** (b as number);
    case "<":
      return (a as number) < (b as number);
    case "<=":
      return (a as number) <= (b as number);
    case ">":
      return (a as number) > (b as number);
    case ">=":
      return (a as number) >= (b as number);
    case "==":
      return a == b;
    case "!=":
      return a != b;
    case "===":
      return a === b;
    case "!==":
      return a !== b;
    default:
      throw new Error(`Unsupported operator ${op}.`);
  }
}

function evaluateNode(
  node: Node,
  props: Record<string, unknown>,
  index: number,
  scope: SafeExpressionScope,
  geometryHelpers: readonly ((...args: unknown[]) => unknown)[],
): unknown {
  switch (node.kind) {
    case "lit":
      return node.value;
    case "field":
      // Own properties only, as for props[…]: a missing column named
      // `constructor` must not read Object.prototype.constructor.
      return Object.hasOwn(props, node.name) ? props[node.name] : undefined;
    case "props":
      return props;
    case "index":
      return index;
    case "const":
      return scope.constants[node.name];
    case "propsMember": {
      const key = evaluateNode(node.key, props, index, scope, geometryHelpers);
      if (typeof key !== "string" && typeof key !== "number") {
        throw new TypeError("props[…] needs a field name.");
      }
      // Own properties only: no prototype walk to constructor/__proto__.
      return Object.hasOwn(props, key) ? props[key] : undefined;
    }
    case "call": {
      const args = node.args.map((arg) => evaluateNode(arg, props, index, scope, geometryHelpers));
      if (node.geometry) {
        const helper = geometryHelpers[scope.geometryHelperNames.indexOf(node.helper)];
        if (!helper) throw new Error(`${node.helper} is unavailable here.`);
        return helper(...args);
      }
      return scope.helpers[node.helper](...args);
    }
    case "unary": {
      const value = evaluateNode(node.arg, props, index, scope, geometryHelpers);
      if (node.op === "!") return !value;
      if (node.op === "-") return -(value as number);
      return +(value as number);
    }
    case "binary":
      return binary(
        node.op,
        evaluateNode(node.left, props, index, scope, geometryHelpers),
        evaluateNode(node.right, props, index, scope, geometryHelpers),
      );
    case "logical": {
      const left = evaluateNode(node.left, props, index, scope, geometryHelpers);
      if (node.op === "&&")
        return left ? evaluateNode(node.right, props, index, scope, geometryHelpers) : left;
      if (node.op === "||")
        return left ? left : evaluateNode(node.right, props, index, scope, geometryHelpers);
      return left ?? evaluateNode(node.right, props, index, scope, geometryHelpers);
    }
    case "cond":
      return evaluateNode(node.test, props, index, scope, geometryHelpers)
        ? evaluateNode(node.then, props, index, scope, geometryHelpers)
        : evaluateNode(node.otherwise, props, index, scope, geometryHelpers);
    case "paren":
      return evaluateNode(node.inner, props, index, scope, geometryHelpers);
  }
}

/**
 * Parse an expression against a scope. Throws SyntaxError with a readable
 * message for anything outside the grammar, including every escape hatch a
 * `new Function` evaluator would have accepted.
 */
export function compileSafeExpression(
  expression: string,
  scope: SafeExpressionScope,
): SafeCompiledExpression {
  const trimmed = expression.trim();
  if (trimmed === "") throw new SyntaxError("Expression is empty.");
  const parser = new Parser(tokenize(trimmed), scope);
  const ast = parser.parseExpression();
  return {
    references: [...parser.references],
    evaluate: (props, index, geometryHelpers) =>
      evaluateNode(ast, props, index, scope, geometryHelpers),
  };
}
