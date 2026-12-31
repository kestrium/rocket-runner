// Reads a shell command line into the plain commands it would run. It is a reader for the guard, not a shell: when in
// doubt it splits more, because an extra piece can only be judged once more, while a missed one is not judged at all.
// A line whose quotes or parentheses never close cannot be split safely, so reading it throws.

export type Dialect = "sh" | "powershell";

export interface Command {
  /** The words, with quotes removed and variables set earlier on the line filled in. */
  words: string[];
  /** The text of a here-document or here-string fed to this command. */
  stdin?: string;
  /** The file fed to this command with `<`. */
  input?: string;
  /** Files it writes with `>`. */
  outputs?: string[];
  /** Whether it reads what another command prints. */
  piped?: boolean;
  /** A subshell opens or closes here: a `cd` inside it ends with it. Such an entry has no words. */
  scope?: "open" | "close";
}

interface Heredoc {
  command: Command;
  end: string;
  tabs: boolean;
  literal: boolean;
}

export class Unreadable extends Error {}

/** Commands in the order they run. What runs inside $( ) and back-ticks comes out as commands of its own. */
export function splitCommands(line: string, dialect: Dialect = "sh"): Command[] {
  return new Reader(line.replace(/\r\n/g, "\n"), dialect, new Map()).read();
}

const CURRENT_BRANCH = /^\s*git (branch --show-current|rev-parse --abbrev-ref (HEAD|@)|symbolic-ref (-q )?--short (-q )?HEAD)\s*$/;
/** Stands for the top folder of the repo in the current folder. */
export const REPO_TOP = "$(top)";
/** What to read in place of a substitution: two everyday ones are known, any other is a value nobody knows. */
const stand = (text: string) => (CURRENT_BRANCH.test(text) ? "HEAD" : /^\s*git rev-parse --show-toplevel\s*$/.test(text) ? REPO_TOP : "$(...)");
const HEREDOC = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "", b: "", e: "", E: "", f: "", v: "" };

class Reader {
  private readonly text: string;
  private readonly dialect: Dialect;
  private readonly out: Command[] = [];
  private readonly vars: Map<string, string>;
  private inner: string[] = [];
  private readonly heredocs: Heredoc[] = [];
  private current: Command = { words: [] };
  private word = "";
  private started = false;
  /** Set between a redirection sign and its file. */
  private redirect: "in" | "out" | "text" | null = null;

  constructor(text: string, dialect: Dialect, vars: Map<string, string>) {
    this.text = text;
    this.dialect = dialect;
    this.vars = vars;
  }

  read(): Command[] {
    const s = this.text;
    const sh = this.dialect === "sh";
    const escape = sh ? "\\" : "`";
    let i = 0;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "'") {
        const end = s.indexOf("'", i + 1);
        if (end < 0) throw new Unreadable("a quote is never closed");
        this.add(s.slice(i + 1, end));
        i = end + 1;
      } else if (c === '"') i = this.quoted(i + 1, escape);
      else if (c === escape && i + 1 < s.length) {
        if (s[i + 1] !== "\n") this.add(s[i + 1]!);
        i += 2;
      } else if (c === "$") i = this.dollar(i);
      else if (c === "`" && sh) i = this.tick(i);
      else if (c === "#" && !this.started) {
        const end = s.indexOf("\n", i);
        i = end < 0 ? s.length : end;
      } else if (sh && s.startsWith("<<", i) && s[i + 2] !== "<") i = this.heredoc(i);
      else if ((c === "<" || c === ">") && s[i + 1] === "(" && sh) {
        const end = closing(s, i + 1);
        this.inner.push(s.slice(i + 2, end));
        this.add("/dev/fd/0");
        i = end + 1;
      } else if (c === "<" || c === ">") i = this.redirection(i);
      else if (c === "&" && s[i + 1] === ">") i++;
      else if (c === "\n") {
        this.endCommand();
        i = this.skipBodies(i + 1);
      } else if (c === "|") {
        this.endCommand();
        if (s[i + 1] === "|") i += 2;
        else {
          this.current.piped = true;
          i += s[i + 1] === "&" ? 2 : 1;
        }
      } else if (c === "(" || c === ")") {
        const piped = c === "(" && this.current.piped;
        this.endCommand();
        this.out.push({ words: [], scope: c === "(" ? "open" : "close" });
        if (piped) this.current.piped = true;
        i++;
      } else if (";&{}".includes(c) && !((c === "{" || c === "}") && this.started)) {
        const piped = c === "{" && this.current.piped;
        this.endCommand();
        if (piped) this.current.piped = true;
        i++;
      } else if (/\s/.test(c)) {
        this.endWord();
        i++;
      } else {
        this.add(c);
        i++;
      }
    }
    this.endCommand();
    return this.out;
  }

  private add(s: string): void {
    this.word += s;
    this.started = true;
  }

  private endWord(): void {
    if (this.started) {
      if (this.redirect === "in") this.current.input = this.word;
      else if (this.redirect === "text") this.current.stdin = this.word;
      else if (this.redirect === "out") (this.current.outputs ??= []).push(this.word);
      else this.current.words.push(this.word);
      this.redirect = null;
    }
    this.word = "";
    this.started = false;
  }

  private endCommand(): void {
    this.endWord();
    this.redirect = null;
    // What is substituted into a command runs before it, in a shell of its own.
    for (const text of this.inner.splice(0)) {
      this.out.push({ words: [], scope: "open" }, ...new Reader(text, this.dialect, new Map(this.vars)).read(), { words: [], scope: "close" });
    }
    const { words } = this.current;
    if (words.length || this.current.outputs || this.current.input) {
      for (const w of ["export", "declare", "local", "readonly"].includes(words[0] ?? "") ? words.slice(1) : words) {
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w);
        if (!m) break;
        this.vars.set(m[1]!, m[2]!);
      }
      this.out.push(this.current);
    }
    this.current = { words: [] };
  }

  /** `>`, `>>`, `>|`, `2>&1`, `<`, `<<<` and the like: neither the sign nor its file is an argument. */
  private redirection(i: number): number {
    const s = this.text;
    if (/^\d+$/.test(this.word) || this.word === "*") {
      this.word = "";
      this.started = false;
    }
    this.endWord();
    const sign = /^(<<<|<>|<&|<|>>|>\||>&|>)/.exec(s.slice(i, i + 3))![0];
    this.redirect = sign === "<<<" ? "text" : sign === "<" ? "in" : "out";
    i += sign.length;
    while (s[i] === " " || s[i] === "\t") i++;
    return i;
  }

  private quoted(from: number, escape: string): number {
    const s = this.text;
    let i = from;
    this.add("");
    while (i < s.length && s[i] !== '"') {
      if (s[i] === escape && i + 1 < s.length) {
        // In sh a backslash inside quotes only escapes these; before anything else it is itself (Windows paths).
        if (this.dialect === "sh" && !'"\\$`\n'.includes(s[i + 1]!)) this.add(s[i]!);
        if (s[i + 1] !== "\n") this.add(s[i + 1]!);
        i += 2;
      } else if (s[i] === "$") i = this.dollar(i, true);
      else if (s[i] === "`" && this.dialect === "sh") i = this.tick(i);
      else this.add(s[i++]!);
    }
    if (i >= s.length) throw new Unreadable("a quote is never closed");
    return i + 1;
  }

  /** Reads `$name`, `${name}`, `$(command)` or `$'text'` at i. Returns the index after it. */
  private dollar(i: number, inQuotes = false): number {
    const s = this.text;
    if (s[i + 1] === "(") {
      const end = closing(s, i + 1);
      const text = s.slice(i + 2, end);
      this.inner.push(text);
      this.add(stand(text));
      return end + 1;
    }
    if (!inQuotes && this.dialect === "sh" && s[i + 1] === "'") {
      const end = ansiEnd(s, i + 2);
      this.add(ansiText(s.slice(i + 2, end)));
      return end + 1;
    }
    if (!inQuotes && s[i + 1] === '"') return i + 1;
    const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(s.slice(i, i + 200));
    if (!m) {
      this.add("$");
      return i + 1;
    }
    const known = this.dialect === "sh" ? this.vars.get(m[1] ?? m[2]!) : undefined;
    if (known === undefined || inQuotes) this.add(known ?? m[0]);
    else {
      // Outside quotes one variable can hold several words.
      for (const [n, part] of known.split(/\s+/).entries()) {
        if (n) this.endWord();
        this.add(part);
      }
    }
    return i + m[0].length;
  }

  private tick(i: number): number {
    const end = this.text.indexOf("`", i + 1);
    if (end < 0) throw new Unreadable("a back-tick is never closed");
    const text = this.text.slice(i + 1, end);
    this.inner.push(text);
    this.add(stand(text));
    return end + 1;
  }

  private heredoc(i: number): number {
    const m = HEREDOC.exec(this.text.slice(i, i + 200));
    if (!m) throw new Unreadable("a here-document has no end word");
    this.endWord();
    this.heredocs.push({ command: this.current, end: (m[2] ?? m[3] ?? m[4])!, tabs: m[1] === "-", literal: !/^<<-?[ \t]*[\w.-]/.test(m[0]) });
    return i + m[0].length;
  }

  /** A here-document is data, so its lines are not commands, except for the $( ) that an unquoted one still runs. */
  private skipBodies(i: number): number {
    for (const h of this.heredocs.splice(0)) {
      const [text, next] = body(this.text, i, h.end, h.tabs);
      i = next;
      h.command.stdin = text;
      if (h.literal) continue;
      for (let at = text.indexOf("$("); at >= 0; at = text.indexOf("$(", at + 2)) {
        this.out.push({ words: [], scope: "open" }, ...new Reader(text.slice(at + 2, closing(text, at + 1)), this.dialect, new Map(this.vars)).read(), { words: [], scope: "close" });
      }
      for (const m of text.matchAll(/`([^`]*)`/g)) this.out.push(...new Reader(m[1]!, this.dialect, new Map(this.vars)).read());
    }
    return i;
  }
}

/** The here-document that starts at `i`, and the index after its end line. */
function body(s: string, i: number, end: string, tabs: boolean): [string, number] {
  const lines: string[] = [];
  while (i < s.length) {
    const eol = s.indexOf("\n", i);
    const line = s.slice(i, eol < 0 ? undefined : eol);
    i = eol < 0 ? s.length : eol + 1;
    if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
    lines.push(line);
  }
  return [lines.join("\n"), i];
}

function ansiEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "'") return i;
  }
  throw new Unreadable("a quote is never closed");
}

function ansiText(s: string): string {
  return s.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,3})|([\s\S]))/g, (_, hex, uni, octal, one) =>
    one !== undefined ? (ESCAPES[one as string] ?? one) : String.fromCharCode(hex || uni ? parseInt((hex ?? uni) as string, 16) : parseInt(octal as string, 8)),
  );
}

/** Index of the parenthesis that closes the one at `open`. Quotes, comments and here-documents inside do not count. */
function closing(s: string, open: number): number {
  let depth = 0;
  let pending: { end: string; tabs: boolean }[] = [];
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") i++;
    else if (c === "'") {
      i = s[i - 1] === "$" ? ansiEnd(s, i + 1) : s.indexOf("'", i + 1);
      if (i < 0) break;
    } else if (c === '"') i = quoteEnd(s, i + 1);
    else if (c === "#" && /[\s(;]/.test(s[i - 1] ?? " ")) {
      const eol = s.indexOf("\n", i);
      if (eol < 0) break;
      i = eol - 1;
    } else if (c === "<" && s[i + 1] === "<" && s[i + 2] === "<") i += 2;
    else if (c === "<" && s[i + 1] === "<") {
      const m = HEREDOC.exec(s.slice(i, i + 200));
      if (!m) continue;
      pending.push({ end: (m[2] ?? m[3] ?? m[4])!, tabs: m[1] === "-" });
      i += m[0].length - 1;
    } else if (c === "\n" && pending.length) {
      let at = i + 1;
      for (const h of pending) at = body(s, at, h.end, h.tabs)[1];
      pending = [];
      i = at - 1;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  throw new Unreadable("a parenthesis is never closed");
}

/** Index of the double quote that ends the text starting at `i`. */
function quoteEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i;
    else if (s[i] === "$" && s[i + 1] === "(") i = closing(s, i + 1);
  }
  throw new Unreadable("a quote is never closed");
}
