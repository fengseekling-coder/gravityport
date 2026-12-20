import { readFileSync } from "node:fs";
import ts from "typescript";

// Exercise the actual App closures without mounting an Electron window.
// Keep the boundaries explicit so a moved handler cannot silently stop running.
export function appFragment(start, end, scope, expression) {
  const source = readFileSync(new URL("../../web/gravityport/src/App.tsx", import.meta.url), "utf8");
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing App fragment: ${start} … ${end}`);
  const { outputText } = ts.transpileModule(source.slice(from, to), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  });
  return new Function(...Object.keys(scope), `${outputText}\nreturn (${expression})`)(...Object.values(scope));
}
