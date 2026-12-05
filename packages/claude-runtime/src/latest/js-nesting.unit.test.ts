import { describe, expect, it } from "vitest";
import { classifyOffsetsInFunctions } from "./js-nesting.ts";

function classifyMarkers(sourceWithMarkers: string): ReadonlyMap<string, boolean> {
  const markers = new Map<string, number>();
  const cleanParts: string[] = [];
  let cursor = 0;
  for (const match of sourceWithMarkers.matchAll(/\/\*@(\w+)\*\//gu)) {
    cleanParts.push(sourceWithMarkers.slice(cursor, match.index));
    const offset = cleanParts.join("").length;
    const label = match[1];
    if (label !== undefined) markers.set(label, offset);
    cursor = match.index + match[0].length;
  }
  cleanParts.push(sourceWithMarkers.slice(cursor));
  const cleanSource = cleanParts.join("");
  const classified = classifyOffsetsInFunctions(cleanSource, [...markers.values()]);

  return new Map(
    [...markers.entries()].map(([label, offset]) => [label, classified.get(offset) ?? false]),
  );
}

describe("classifyOffsetsInFunctions", () => {
  it("distinguishes top-level statements and control blocks from function bodies", () => {
    const source = [
      'const top = /*@top*/req("./a.js");',
      'if (ready) { const inIf = /*@inIf*/req("./b.js"); }',
      'while (false) { /*@inWhile*/req("./w.js"); }',
      'for (const k of items) { /*@inFor*/req("./f.js"); }',
      'try { /*@inTry*/req("./t.js"); } catch (e) { /*@inCatch*/req("./c.js"); }',
      'switch (mode) { default: /*@inSwitch*/req("./s.js"); }',
      'const tpl = `top ${/*@inTemplate*/req("./tpl.js")} end`;',
      'function decl() { return /*@inDecl*/req("./decl.js"); }',
      'const fnExpr = async function* gen() { yield /*@inFnExpr*/req("./expr.js"); };',
      'const blockArrow = (x) => { return /*@inBlockArrow*/req("./ba.js"); };',
      'const conciseArrow = (x) => /*@inConcise*/req("./ca.js"), /*@afterConcise*/after = 1;',
      'const obj = { m() { return /*@inMethod*/req("./m.js"); }, /*@inProp*/prop: req("./p.js") };',
      'class Box { run() { return /*@inClassMethod*/req("./cm.js"); } }',
    ].join("\n");

    const results = Object.fromEntries(classifyMarkers(source));
    expect(results).toEqual({
      top: false,
      inIf: false,
      inWhile: false,
      inFor: false,
      inTry: false,
      inCatch: false,
      inSwitch: false,
      inTemplate: false,
      inDecl: true,
      inFnExpr: true,
      inBlockArrow: true,
      inConcise: true,
      afterConcise: false,
      inMethod: true,
      inProp: false,
      inClassMethod: true,
    });
  });

  it("handles regex literals, division, property keywords, strings, and comments", () => {
    const source = [
      "const commentTrap = /* function () { */ 1;",
      "const lineTrap = 2; // () => {",
      'const strTrap = "function () { => }";',
      "const reAfterReturn = () => { return /foo{1,2}=>bar[}]/g; };",
      "if (ok) /([{}]=>)/u.test(s);",
      "const divAfterId = obj.return / 2;",
      "const divAfterCall = f() / 2;",
      'const topAfterAll = /*@topAfterAll*/req("./ok.js");',
      'const fnAfter = () => { if (x) /[/]{}/.test(x); return /*@fnAfter*/req("./in.js"); };',
      'const afterRegexAssign = (a) => { a /= /[(]/.source.length; return /*@inDivAssign*/req("./d.js"); };',
      'const topFinal = /*@topFinal*/req("./end.js");',
    ].join("\n");

    const results = Object.fromEntries(classifyMarkers(source));
    expect(results).toEqual({
      topAfterAll: false,
      fnAfter: true,
      inDivAssign: true,
      topFinal: false,
    });
  });
});
