// The trivia matrix: every character TypeScript 6 reads as trivia (and near misses it does not), as leading trivia
// before a token in several syntactic contexts, plus comments, conflict markers, shebangs and JSDoc-kind types with a
// comment in front. trivia-starts.json holds TypeScript 6's node starts for each text, in this order.

const cp = (code: number): string => String.fromCodePoint(code);

/** TypeScript 6's isWhiteSpaceLike set. */
export const TS6_SPACES: readonly number[] = [0x09, 0x0B, 0x0C, 0x20, 0xA0, 0x85, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
    0x2006, 0x2007, 0x2008, 0x2009, 0x200A, 0x200B, 0x202F, 0x205F, 0x3000, 0xFEFF, 0x0A, 0x0D, 0x2028, 0x2029];

/** Characters near that set that TypeScript 6 does not read as trivia. */
export const NEAR_MISSES: readonly number[] = [0x1685, 0x180E, 0x200C, 0x200D, 0x2060, 0x00AD, 0xFFFE, 0xFFFD, 0xE000, 0x1C, 0x1F];

const CONTEXTS: readonly ((t: string) => string)[] = [
    (t) => `${ t }a;`,
    (t) => `let x =${ t }a;`,
    (t) => `let x:${ t }T = 1;`,
    (t) => `f(${ t }a, b);`,
    (t) => `({${ t }a: 1, b });`,
    (t) => `(${ t }a + b);`,
    (t) => `${ t }const x = 1;`,
    (t) => `let x:${ t }?T;`,
    (t) => `x as${ t }T;`,
    (t) => `{${ t }state as + 1; }`,
    (t) => `let __v = (${ t }a) // note\n;`,
    (t) => `const __o = {${ t }source: x };`,
    (t) => `function __c({ a =${ t }d }: P){}`,
    (t) => `const [x, setX] = __azSignal(${ t }foo());`
];

export interface TriviaText
{
    label: string;
    text: string;
}

export function triviaTexts(): TriviaText[]
{
    const out: TriviaText[] = [];
    const units: [string, string][] = [];
    for (const code of [...TS6_SPACES, ...NEAR_MISSES])
    {
        units.push([`cp ${ code.toString(16) }`, cp(code)], [`cp ${ code.toString(16) } x2`, `${ cp(code) } ${ cp(code) }`]);
    }
    units.push(['crlf', '\r\n'], ['cr', '\r'], ['block comment', '/*c*/'], ['block comment + space', ' /*c*/ '], ['line comment', '// c\n'],
        ['line comment LS', `// c${ cp(0x2028) }`], ['line comment PS', `// c${ cp(0x2029) }`], ['jsdoc', '/** d */'],
        ['comment then 1680', `/*c*/${ cp(0x1680) }`], ['1680 then comment', `${ cp(0x1680) }/*c*/`], ['nel in comment', `/* ${ cp(0x85) } */`],
        ['crlf then star', '\r\n *'], ['star', ' * ']);
    for (const [label, unit] of units)
    {
        CONTEXTS.forEach((make, i) => out.push({ label: `${ label } @ctx${ i }`, text: make(unit) }));
    }
    for (const marker of ['<<<<<<< HEAD\n', '=======\n', '>>>>>>> b\n', '|||||||\n', '<<<<<<< HEAD\na;\n=======\nb;\n>>>>>>> c\n', '=======x\n'])
    {
        out.push({ label: `conflict ${ JSON.stringify(marker.slice(0, 7)) }`, text: `${ marker }a;` });
        out.push({ label: `conflict mid ${ JSON.stringify(marker.slice(0, 7)) }`, text: `let x = 1;\n${ marker }a;` });
    }
    // Near misses: a marker only counts at the start of a line, as a run of seven, with text after it.
    for (const [label, text] of [
        ['mid-line after a comment', 'let a = 1 /* c */ <<<<<<< x;'],
        ['mid-line equals', 'let a = 1; x =======\nb;'],
        ['mid-line greater', 'f(a, /*c*/ >>>>>>> b);'],
        ['equals ending the text', 'let a = 1\n======='],
        ['greater ending the text', 'let a = 1\n>>>>>>>'],
        ['less ending the text', 'let a = 1\n<<<<<<<'],
        ['six equals', 'let a = 1\n====== b;'],
        ['six less', 'let a = 1\n<<<<<< b;'],
        ['after LS', `let a = 1${ cp(0x2028) }>>>>>>> x\nb;`],
        ['after PS', `let a = 1${ cp(0x2029) }<<<<<<< x\nb;`],
        ['after CR', 'let a = 1\r======= x\nb;'],
        ['after CRLF', 'let a = 1\r\n||||||| x\n=======\nb;']
    ] as const)
    {
        out.push({ label: `conflict near miss ${ label }`, text });
    }
    for (const bang of ['#!/usr/bin/env node\n', `#!x${ cp(0x2028) }`, '#!x\r\n', '#!'])
    {
        out.push({ label: `shebang ${ JSON.stringify(bang) }`, text: `${ bang }a;` });
    }
    out.push({ label: 'unterminated block comment', text: 'let x = /* never closed' });
    for (const type of ['?T', 'T?', '!T', 'T!', '*', 'T=', '...T', '?'])
    {
        out.push({ label: `jsdoc type ${ type }`, text: `let x: /*c*/ ${ type };` });
        out.push({ label: `jsdoc cast ${ type }`, text: `x as /*c*/ ${ type };` });
        out.push({ label: `jsdoc 1680 ${ type }`, text: `let x:${ cp(0x1680) }/*c*/ ${ type };` });
        out.push({ label: `jsdoc line ${ type }`, text: `let x: // c\n ${ type };` });
    }
    for (const [i, make] of CONTEXTS.entries())
    {
        out.push({ label: `og ident @ctx${ i }`, text: make(` ${ cp(0x1685) }`) });
    }
    return out;
}
