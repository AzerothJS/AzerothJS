// Records the expected values of the TypeScript 7 parse and scan harness (parse-corpus.json, scan-corpus.json).
//
//   node packages/compiler/tests/fixtures/ts-parse/record.mjs            re-record the committed inputs plus TARGETED
//   node packages/compiler/tests/fixtures/ts-parse/record.mjs --check D  verify the fixtures against the TypeScript
//                                                                        7 install in directory D (a nightly, say)
//
// Expected values come from TypeScript 6 (`typescript`, in process), which the compiler parsed with before TypeScript
// 7. Every input is also parsed by the compiler's own parser (src/ts-parser.ts) and scanned by its scanToken; where
// the two differ, the difference must be one of the known divergences below, applied exactly, and the entry then
// expects the TypeScript 7 result with the TypeScript 6 result kept beside it. Anything else aborts. Each entry ends
// with its parse-error starts: TypeScript 6's, which the facade's parseErrorPositions must give, or under a divergence
// that explains them, { seven, six }.
// The walker and facts goldens (walker-golden.json, facts-golden.json) were recorded once from the TypeScript 6
// walker before the switch and are not written here.
import { createRequire, registerHooks } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const checkAt = process.argv.indexOf('--check');
const bootstrapAt = process.argv.indexOf('--bootstrap');
if (checkAt !== -1)
{
    // The compiler's parser and scanner run unchanged, with `typescript7` served from the other install.
    const other = pathToFileURL(path.join(path.resolve(process.argv[checkAt + 1]), 'package.json')).href;
    registerHooks({
        resolve(specifier, context, next)
        {
            return specifier === 'typescript7' || specifier.startsWith('typescript7/')
                ? next(specifier.replace(/^typescript7/, 'typescript'), { ...context, parentURL: other })
                : next(specifier, context);
        }
    });
}
const require = createRequire(import.meta.url);
const ts6 = require('typescript');
const { parseErrorPositions, parseSource } = await import(pathToFileURL(path.join(here, '../../../src/ts-parser.ts')).href);
const { scanToken } = await import(pathToFileURL(path.join(here, '../../../src/code-walker.ts')).href);
const ast7 = await import('typescript7/ast');
const { kindNamer, serializeTree, treeHash } = await import(pathToFileURL(path.join(here, 'serialize.ts')).href);

/** Divergences between TypeScript 6 and 7; the design record has the evidence for each. */
const DIVERGENCES = {
    D1: 'An array binding hole is a BindingElement with no name in TypeScript 7 (TypeScript 6: OmittedExpression).',
    D2: 'An implements entry and an interface extends entry are TypeReference nodes in TypeScript 7 (TypeScript 6: ExpressionWithTypeArguments).',
    D3: 'TypeScript 7 parses defer and source phase imports and scans `source` as a keyword.',
    D5: 'The JavaScript tables of TypeScript 7.1 swap U+1680 (a space) and U+1685 (an Ogham letter): scanner and getStart.',
    D6: 'A lone surrogate reaches TypeScript 7 as a private-use stand-in, U+E000 unless the text holds it (its server reads JSON), so a literal holding one reads the stand-in.',
    D8: 'The TypeScript 7 scanner reports a shebang as Unknown (TypeScript 6: ShebangTrivia).',
    D9: 'The TypeScript 7 parser reads U+2028 and U+2029 as part of a regular expression; TypeScript 6 ends it there (TS1161), as ECMAScript requires.',
    RE: 'TypeScript 6 overflowed its stack on this input; the TypeScript 7 result was reviewed by hand.'
};

/** The divergences that also move parse-error starts: D3 and D9 parse where TypeScript 6 reported errors. */
const ERROR_START_DIVERGENCES = new Set(['D3', 'D9', 'RE']);

const sameStarts = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Hand-written inputs. `id` marks a base whose difference is reviewed (D3, D6) and applies to its variants too. */
const TARGETED = [
    'let x = 0x10 + 0b101 + 0o17 + 1_000 + 1e3 + .5 + 08 + 1n + 0xFFn;',
    "let s = '\\x41\\u0042\\u{1F600}\\n' + \"\\t\" + `a${ 1 }b\\u0063` + String.raw`\\d`;",
    'let r = /a[/]b/dgimsuyv.test(x) / 2; let q = x /= 3;',
    'let r = /(?<year>\\d{4})-\\k<year>/u;',
    'let a = (b) / c / d; let e = f() /g/ h; if (x) /re/.test(y);',
    'let o = {} / 2; function f() {} /re/.exec(s); let t = a++ / 2; let u = x! / 3;',
    'let a = b[0] / 2; if (c) /x/.test(d); else {} /y/g.exec(e); let s = 1 /= 2; /end/',
    { text: 'let r = /a\u2028b/; let s = /c\u2029d/g;', id: 'D9' },
    "let s = 'unterminated",
    'let t = `unterminated ${ x',
    'let r = /unterminated',
    'let a = 1 @ 2;',
    'let a = #notAName;',
    'let c = 1 # 2; let d = f(#1); let e = {#333}; let f = ##; #',
    'class P { #x = 1; m() { return this.#x + #x in this; } }',
    'let \\u0061bc = 1; let \u0646\u0627\u0645 = \u0646\u0627\u0645 + 1; let \u0646\u0627\u0645\u200C\u0647\u0627 = [];',
    "let e = '\u{1F600}\u{1F600}' + `\u{1F600}${ x }\u{1F600}`; // \u{1F600}\nlet \u{10400} = 1; let \u{1D400}x = \u{10400};",
    'let a = 1;\u2028let b = 2;\u2029let c = 3;',
    '\uFEFFlet bom = 1;',
    'let mid = 1;\uFEFFlet bom = 2;',
    "let s = 'a\uFEFFb'; let t = `c\uFEFF${ d }`; let r = /e\uFEFF/; // f\uFEFF",
    'let ogham =\u16801;',
    'let \u1685n = 1; f(\u1685n / 2); x = a\u1680/ 2;',
    '#!/usr/bin/env node\nlet shebang = 1;',
    '<<<<<<< HEAD\nlet a = 1;\n=======\nlet a = 2;\n>>>>>>> branch\n',
    'let v = !a, w = ~b, y = -c, z = +d, u = ++e, t = --f, s = typeof g, p = void h, o = delete i.j, q = g++, r = h--;',
    'async function f() { await x; for await (const a of b) {} }',
    'let n = a!; let m = a?.b?.[0]?.(c); let k = a ?? b ?? c; a ??= b; a ||= c; a &&= d;',
    'class A extends B implements C, D { #x = 1; static { this.#x; } accessor y = 2; declare z: number; constructor(private readonly p: string) { super(); } }',
    'abstract class E { abstract m(): void; } enum F { A = 1, B } namespace G { export const g = 1; } declare module "m" {}',
    'interface I extends J, K<L> { m(): void; }',
    '@decorator class H { @field() f = 1; @method m() {} }',
    'using a = b(); await using c = d();',
    'const s = x satisfies Y; const t = <Y>x; const u = x as const;',
    "import json from './data.json' with { type: 'json' };",
    { text: "import defer * as ns from 'mod'; import source wasm from './m.wasm';", id: 'D3' },
    "import type { A } from 'a'; import { type B, C } from 'b'; export type { D } from 'd'; export { type E, F }; export * as ns2 from 'n'; import G = require('g');",
    'function f(this: Window, ...rest: number[]): asserts rest is number[] {} function g<const T extends readonly unknown[]>(x: T): x is T { return true; }',
    'type T = keyof typeof x; type U = T extends infer V extends string ? V : never; type W = `a${ string }b`; type X = A[number]["k"]; type Y = new () => void; type Z = unique symbol;',
    'label: for (;;) { if (a) continue label; else break label; }',
    'let meta = import.meta.url; let dyn = import("x"); function F() { return new.target; }',
    'a\n++b\nc\n/d/g.test(e)',
    'let o = { a, b: 1, [c]: 2, ...d, get e() { return 1; }, set e(v) {}, f() {}, async *g() {} };',
    'let [a, , b = 1, ...c] = d; let { e, f: { g }, ...h } = i;',
    'const [, setValue] = pair; const [first, , third] = list; for (const [, v] of map) {}',
    { text: 'let s = "a\uD800b"; let t = "\uDC00"; // \uD83D\nlet u = `\uDE00${ x }`; x\uD800 = 1;', id: 'D6' },
    { text: `let deep = ${ '('.repeat(2000) }a${ ')'.repeat(2000) };`, id: 'RE' }
];
const TARGETED_TSX = [
    'const f = <T,>(x: T) => x;',
    'const e = <div a="1" {...p}>{x}<b/></div>;',
    'const g = <>text {y} </>;',
    'const h = a < b > c;',
    'const i = f<T>(x) < y;',
    'const j = <p>a\uFEFFb</p>;'
];

const name6 = kindNamer(ts6.SyntaxKind);
const name7 = kindNamer(ast7.SyntaxKind);

const parse6 = (text, tsx) =>
{
    try
    {
        const file = ts6.createSourceFile('/azeroth-slice.ts', text, ts6.ScriptTarget.Latest, true, tsx ? ts6.ScriptKind.TSX : ts6.ScriptKind.TS);
        const starts = [...new Set((file.parseDiagnostics ?? []).map((d) => d.start))].sort((a, b) => a - b);
        return { tree: serializeTree(file, name6, ts6.NodeFlags), error: (file.parseDiagnostics ?? []).length > 0, starts };
    }
    catch (error)
    {
        if (error instanceof RangeError)
        {
            return null;
        }
        throw error;
    }
};

const parse7 = (text, tsx) =>
{
    const file = parseSource(text, tsx ? ast7.ScriptKind.TSX : ast7.ScriptKind.TS);
    return { tree: serializeTree(file, name7, ast7.NodeFlags), error: (file.flags & ast7.NodeFlags.ThisNodeOrAnySubNodesHasError) !== 0, starts: parseErrorPositions(file) };
};

/** The divergence that turns TypeScript 6's result into 7's exactly, or null. */
const classify = (text, six, seven) =>
{
    if (six.error !== seven.error)
    {
        return null;
    }
    const a = six.tree.split('\n');
    const b = seven.tree.split('\n');
    if (a.length !== b.length)
    {
        return null;
    }
    const ids = new Set();
    for (let i = 0; i < a.length; i++)
    {
        if (a[i] === b[i])
        {
            continue;
        }
        // D6: a lone surrogate in a literal's text reads the stand-in, nothing else on the line.
        const standIn = [...b[i]].find((c) => c >= '\uE000' && c <= '\uF8FF' && !a[i].includes(c));
        if (standIn !== undefined && /\\ud[89a-f][0-9a-f]{2}/.test(a[i]) && a[i].replace(/\\ud[89a-f][0-9a-f]{2}/g, standIn) === b[i])
        {
            ids.add('D6');
            continue;
        }
        if (a[i].replace(/^OmittedExpression /, 'BindingElement ') === b[i])
        {
            ids.add('D1');
            continue;
        }
        if (a[i].replace(/^ExpressionWithTypeArguments /, 'TypeReference ') === b[i] && /\b(implements|interface)\b/.test(text))
        {
            ids.add('D2');
            continue;
        }
        // A start moved across a character the divergence names, nothing else on the line.
        const x = a[i].split(' ');
        const y = b[i].split(' ');
        const startAt = x[0] === 'first' ? 2 : 3;
        if (x.length === y.length && x.every((part, k) => k === startAt || part === y[k]))
        {
            const low = Math.min(Number(x[startAt]), Number(y[startAt]));
            const high = Math.max(Number(x[startAt]), Number(y[startAt]));
            const skipped = text.slice(low, high);
            if (/^[\u1680\u1685]+$/.test(skipped))
            {
                ids.add('D5');
                continue;
            }
        }
        return null;
    }
    return ids.size === 1 ? [...ids][0] : null;
};

const parseFixture = path.join(here, 'parse-corpus.json');
const scanFixture = path.join(here, 'scan-corpus.json');

if (checkAt !== -1)
{
    // Every committed expectation against the other install; TypeScript 6 is not needed.
    const fixture = JSON.parse(readFileSync(parseFixture, 'utf8'));
    const decoded = [
        ...fixture.bases.map((row) => ({ text: row[0], tsx: row[1], origin: row[2], error: row[3], tree: row[4], starts: row.at(-1) })),
        ...fixture.edits.map((row) =>
        {
            const [text, tsx] = fixture.bases[row[0]];
            return { text: text.slice(0, row[1]) + row[2] + text.slice(text.length - row[3]), tsx, origin: row[4], error: row[5], tree: row[6], starts: row.at(-1) };
        })
    ];
    const parseMismatches = decoded.filter((entry) =>
    {
        const seven = parse7(entry.text, entry.tsx === 1);
        return treeHash(seven.tree) !== entry.tree || (seven.error ? 1 : 0) !== entry.error
            || !sameStarts(seven.starts, Array.isArray(entry.starts) ? entry.starts : entry.starts.seven);
    });
    const scan = JSON.parse(readFileSync(scanFixture, 'utf8'));
    const scanMismatches = [];
    for (const [text, list] of scan.texts)
    {
        for (const [start, regex, kind, end] of list)
        {
            const { token, next } = scanToken(text, start, regex === 1);
            if (name7(token) !== scan.kinds[kind] || next !== end)
            {
                scanMismatches.push({ at: text.slice(start, start + 20), expected: [scan.kinds[kind], end], actual: [name7(token), next] });
            }
        }
    }
    console.log(JSON.stringify({ typescript: createRequire(path.join(path.resolve(process.argv[checkAt + 1]), 'package.json'))('typescript/package.json').version,
        parseMismatches: parseMismatches.length, firstParse: parseMismatches.slice(0, 5).map((e) => ({ origin: e.origin, text: e.text.slice(0, 80) })),
        scanMismatches: scanMismatches.length, firstScan: scanMismatches.slice(0, 5) }, null, 1));
    process.exit(parseMismatches.length + scanMismatches.length === 0 ? 0 : 1);
}

// ---- inputs: the committed fixture (or the bootstrap corpora), then TARGETED and its variants
const inputs = new Map();
const add = (text, tsx, origin, reviewed) =>
{
    const key = `${ tsx ? 1 : 0 }:${ text }`;
    if (!inputs.has(key))
    {
        inputs.set(key, { text, tsx, origin, reviewed });
    }
};
if (bootstrapAt !== -1)
{
    // One-time seed from the recordings made before the switch.
    const dir = path.resolve(process.argv[bootstrapAt + 1]);
    const read = (file) => JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    for (const entry of read('corpus.json'))
    {
        add(entry.text, entry.scriptKind === 4, 'recorded');
    }
    for (const entry of read('corpus-broken.json'))
    {
        add(entry.text, entry.scriptKind === 4, 'recorded-broken');
    }
    for (const entry of read('parse-inputs.json'))
    {
        add(entry.text, entry.scriptKind === 4, 'recorded-paths');
    }
}
else if (existsSync(parseFixture))
{
    const fixture = JSON.parse(readFileSync(parseFixture, 'utf8'));
    for (const [text, tsx, origin] of fixture.bases)
    {
        if (origin !== 'targeted')
        {
            add(text, tsx === 1, origin);
        }
    }
    for (const [base, prefix, inserted, suffix, origin] of fixture.edits)
    {
        const [text, tsx, baseOrigin] = fixture.bases[base];
        if (baseOrigin !== 'targeted')
        {
            add(text.slice(0, prefix) + inserted + text.slice(text.length - suffix), tsx === 1, origin);
        }
    }
}
const variants = (text) =>
{
    const list = [1, 2, 3].map((k) => text.slice(0, Math.floor(text.length * k / 4)));
    list.push(text.slice(0, -1));
    const close = text.search(/[)\]}]/);
    if (close !== -1)
    {
        list.push(text.slice(0, close) + text.slice(close + 1));
    }
    const mid = Math.floor(text.length / 2);
    list.push(text.slice(0, mid) + '(' + text.slice(mid));
    return list;
};
const targeted = [...TARGETED.map((t) => (typeof t === 'string' ? { text: t, tsx: false } : { ...t, tsx: false })), ...TARGETED_TSX.map((text) => ({ text, tsx: true }))];
for (const t of targeted)
{
    add(t.text, t.tsx, 'targeted', t.id);
}
for (const base of [...targeted, ...[...inputs.values()].filter((e) => e.origin === 'recorded-paths')])
{
    for (const text of variants(base.text))
    {
        add(text, base.tsx, 'variant', base.reviewed ?? base.id);
    }
}

// ---- expectations
const entries = [];
const unclassified = [];
for (const input of inputs.values())
{
    const six = parse6(input.text, input.tsx);
    const seven = parse7(input.text, input.tsx);
    const row = { ...input, error: (six ?? seven).error, tree: treeHash((six ?? seven).tree) };
    if (six === null)
    {
        if (input.reviewed !== 'RE')
        {
            unclassified.push({ text: input.text.slice(0, 60), reason: 'TypeScript 6 overflowed' });
            continue;
        }
        row.divergence = 'RE';
        row.starts = { seven: seven.starts, six: null };
    }
    else if (six.tree !== seven.tree || six.error !== seven.error)
    {
        const id = classify(input.text, six, seven) ?? (['D3', 'D9'].includes(input.reviewed) ? input.reviewed : null);
        if (id === null)
        {
            unclassified.push({ text: input.text.slice(0, 60), error6: six.error, error7: seven.error });
            continue;
        }
        Object.assign(row, { error: seven.error, tree: treeHash(seven.tree), divergence: id, error6: six.error, tree6: treeHash(six.tree) });
    }
    if (six !== null)
    {
        if (sameStarts(six.starts, seven.starts))
        {
            row.starts = six.starts;
        }
        else if (ERROR_START_DIVERGENCES.has(row.divergence))
        {
            row.starts = { seven: seven.starts, six: six.starts };
        }
        else
        {
            unclassified.push({ text: input.text.slice(0, 60), reason: 'error starts differ', six: six.starts, seven: seven.starts });
            continue;
        }
    }
    entries.push(row);
}
if (unclassified.length > 0)
{
    console.error(JSON.stringify(unclassified, null, 1));
    process.exit(1);
}

// Bases in full; every other entry as one edit of a base of the same kind.
const isBase = (entry) => entry.origin !== 'recorded-broken' && entry.origin !== 'variant';
const bases = entries.filter(isBase);
const expected = (entry) => [entry.error ? 1 : 0, entry.tree, ...(entry.divergence === undefined ? [] : [entry.divergence, ...(entry.tree6 === undefined ? [] : [entry.error6 ? 1 : 0, entry.tree6])])];
const edits = [];
for (const entry of entries.filter((e) => !isBase(e)))
{
    let best = null;
    bases.forEach((base, index) =>
    {
        if (base.tsx !== entry.tsx)
        {
            return;
        }
        let prefix = 0;
        while (prefix < base.text.length && prefix < entry.text.length && base.text[prefix] === entry.text[prefix])
        {
            prefix++;
        }
        let suffix = 0;
        while (suffix < base.text.length - prefix && suffix < entry.text.length - prefix
            && base.text[base.text.length - 1 - suffix] === entry.text[entry.text.length - 1 - suffix])
        {
            suffix++;
        }
        const inserted = entry.text.slice(prefix, entry.text.length - suffix);
        if (best === null || inserted.length < best.inserted.length)
        {
            best = { index, prefix, inserted, suffix };
        }
    });
    const base = bases[best.index].text;
    if (base.slice(0, best.prefix) + best.inserted + base.slice(base.length - best.suffix) !== entry.text)
    {
        throw new Error(`no single edit of a base reproduces ${ JSON.stringify(entry.text.slice(0, 40)) }`);
    }
    edits.push([best.index, best.prefix, best.inserted, best.suffix, entry.origin, ...expected(entry), entry.starts]);
}

// ---- scan corpus: committed texts and steps (or the bootstrap record), plus every token start of the targeted texts
const scanTexts = [];
const textIndex = new Map();
const indexOf = (text) =>
{
    if (!textIndex.has(text))
    {
        textIndex.set(text, scanTexts.length);
        scanTexts.push(text);
    }
    return textIndex.get(text);
};
const steps = new Map();
const addStep = (text, start, regex) => steps.set(`${ indexOf(text) }:${ start }:${ regex ? 1 : 0 }`, [indexOf(text), start, regex]);
if (bootstrapAt !== -1)
{
    const dir = path.resolve(process.argv[bootstrapAt + 1]);
    const texts = JSON.parse(readFileSync(path.join(dir, 'scan-texts.json'), 'utf8'));
    for (const step of JSON.parse(readFileSync(path.join(dir, 'scan-steps.json'), 'utf8')))
    {
        addStep(texts[step.text], step.start, step.regex);
    }
}
else if (existsSync(scanFixture))
{
    const fixture = JSON.parse(readFileSync(scanFixture, 'utf8'));
    for (const [text, list, origin] of fixture.texts)
    {
        if (origin === 'walker')
        {
            for (const [start, regex] of list)
            {
                addStep(text, start, regex === 1);
            }
        }
    }
}
const walkerTexts = scanTexts.length;
const scanner6 = ts6.createScanner(ts6.ScriptTarget.Latest, false, ts6.LanguageVariant.Standard);
const scan6 = (text, start, regex) =>
{
    scanner6.setText(text, start);
    const token = scanner6.scan();
    if (regex)
    {
        scanner6.reScanSlashToken();
    }
    const end = scanner6.getTokenEnd();
    scanner6.setText(undefined);
    return [name6(token), end];
};
for (const { text } of targeted.filter((t) => t.id !== 'RE'))
{
    for (let at = 0; at < text.length;)
    {
        addStep(text, at, false);
        if (text[at] === '/')
        {
            addStep(text, at, true);
        }
        const [, end] = scan6(text, at, false);
        at = end > at ? end : at + 1;
    }
}
const kinds = new Set();
const perText = scanTexts.map((text, index) => [text, [], index < walkerTexts ? 'walker' : 'targeted']);
const scanUnclassified = [];
for (const [index, start, regex] of steps.values())
{
    const text = scanTexts[index];
    const [kind6, end6] = scan6(text, start, regex);
    const { token, next } = scanToken(text, start, regex);
    const kind7 = name7(token);
    kinds.add(kind6);
    kinds.add(kind7);
    let id = null;
    if (kind6 !== kind7 || end6 !== next)
    {
        if (kind6 === 'Identifier' && kind7 === 'SourceKeyword' && end6 === next)
        {
            id = 'D3';
        }
        else if (/[\u1680\u1685]/.test(text.slice(start, Math.max(end6, next))))
        {
            id = 'D5';
        }
        else if (start === 0 && text.startsWith('#!') && kind6 === 'ShebangTrivia' && end6 === next)
        {
            id = 'D8';
        }
        else
        {
            scanUnclassified.push({ at: text.slice(start, start + 20), regex, ts6: [kind6, end6], ts7: [kind7, next] });
            continue;
        }
    }
    perText[index][1].push(id === null ? [start, regex ? 1 : 0, kind6, end6] : [start, regex ? 1 : 0, kind7, next, id, kind6, end6]);
}
if (scanUnclassified.length > 0)
{
    console.error(JSON.stringify(scanUnclassified, null, 1));
    process.exit(1);
}
const kindList = [...kinds].sort();
const kindIndex = new Map(kindList.map((kind, index) => [kind, index]));
for (const [, list] of perText)
{
    for (const step of list)
    {
        step[2] = kindIndex.get(step[2]);
        if (step.length > 4)
        {
            step[5] = kindIndex.get(step[5]);
        }
    }
}

/** JSON with every code unit above ASCII escaped, so the fixture files stay ASCII. */
const asciiJson = (value) =>
{
    let out = '';
    for (const unit of JSON.stringify(value).split(''))
    {
        const code = unit.charCodeAt(0);
        out += code < 0x7f ? unit : `${ String.fromCharCode(92) }u${ code.toString(16).padStart(4, '0') }`;
    }
    return `${ out }\n`;
};

const header = {
    recordedWith: `typescript ${ ts6.version } in process, checked against the compiler's TypeScript 7 parser and scanner`,
    note: 'Expected values from TypeScript 6. An entry with a divergence id expects TypeScript 7; the TypeScript 6 values follow the id.'
};
const parseNote = `${ header.note } The last value is the parse-error starts, or { seven, six } where the divergence moves them.`;
writeFileSync(parseFixture, asciiJson({ ...header, note: parseNote, divergences: DIVERGENCES, bases: bases.map((e) => [e.text, e.tsx ? 1 : 0, e.origin, ...expected(e), e.starts]), edits }));
writeFileSync(scanFixture, asciiJson({ ...header, divergences: DIVERGENCES, kinds: kindList, texts: perText }));
const byOrigin = {};
for (const entry of entries)
{
    byOrigin[entry.origin] = (byOrigin[entry.origin] ?? 0) + 1;
}
const divergent = {};
for (const entry of entries.filter((e) => e.divergence !== undefined))
{
    divergent[entry.divergence] = (divergent[entry.divergence] ?? 0) + 1;
}
console.log(JSON.stringify({ parseEntries: entries.length, bases: bases.length, edits: edits.length, byOrigin, divergent,
    scanTexts: scanTexts.length, scanSteps: steps.size, regexSteps: [...steps.values()].filter((s) => s[2]).length }));
