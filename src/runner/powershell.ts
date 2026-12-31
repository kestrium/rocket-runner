// Codex runs PowerShell on Windows, and Bash can start it. It has many ways to hide which program runs, and a command
// that hides that cannot be judged from its text, so it is refused.

/**
 * Opens `& cmd`, `$x = cmd`, `{ }` and `( )` so what is inside reads as separate commands, and lists what a string
 * runs through `$( )` once more on lines of its own. Only ever makes the guard stricter.
 */
export function flattenPowerShell(command: string): string {
  const inside = [...command.matchAll(/\$\(([^()]*)\)/g)].map((m) => `\n${m[1]}`).join("");
  return (command + inside)
    .replace(/[{}()]/g, ";")
    .replace(/(^|[;\n|])[ \t]*(?:\[[\w.]+\][ \t]*)?\$[\w:]+[ \t]*\+?=[ \t]*/g, "$1")
    .replace(/(^|[;\n|])[ \t]*&[ \t]+/g, "$1");
}

const HIDDEN: RegExp[] = [
  /(^|[;|&({\n]\s*)(?:[A-Za-z][\w.-]*)?`[A-Za-z]/, // a back-tick inside the name of a program
  /(^|[;\n|{("'=]|&&)\s*(iex|invoke-expression|invoke-command|icm|start-process|saps|start-job)\b/i,
  /(^|[;\n|{(=]|\s-c(ommand)?\s+["'])\s*(start|sal|nal|set-alias|new-alias)\s/i,
  /(^|[;\n|{("'=])\s*[&.]\s*[$(]/, // calling the value of an expression
  /(powershell|pwsh)(\.exe)?["']?[^;|\n]*\s[-/](e|ec|en|enc|enco[a-z]*)\b/i, // an encoded command
  /\.invoke\s*\(|\[scriptblock\]/i,
];

export function hidesProgram(command: string): boolean {
  return HIDDEN.some((re) => re.test(command));
}
