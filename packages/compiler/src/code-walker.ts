/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
import {
    createScanner,
    isBinaryExpression,
    isJsxOpeningElement,
    isJsxOpeningFragment,
    isJsxSelfClosingElement,
    isNonNullExpression,
    isPostfixUnaryExpression,
    isPrefixUnaryExpression,
    LanguageVariant,
    ScriptKind,
    SyntaxKind,
    type Node
} from 'typescript/ast';

import { parseSource } from './ts-parser.ts';

export type StepKind = 'trivia' | 'literal' | 'identifier' | 'markup' | 'open' | 'close' | 'punct';
export interface Step
{
    next: number;
    kind: StepKind;
    text: string;
    prevChar: string;
    prevWord: string;
    member: boolean;
    postfix: boolean;
    spread: boolean;
    endsOperand: boolean;
    headClosed: boolean;
}

// One scanner serves every walk. Each synchronous scan sets the complete input and releases it
// before any nested parser runs. All traversal state (including regex goals) belongs to each walk.
const decoder = createScanner(false, LanguageVariant.Standard);
// These statement forms can end at a newline even after an identifier (a type, a
// declarator, or a break/continue label). Ordinary expression holes need no TS parse.
const ASI_STATEMENTS = new Set(['let', 'const', 'var', 'type', 'interface', 'declare', 'debugger', 'break', 'continue']);
const BLOCK_WORDS = new Set(['do', 'else', 'try', 'finally', 'catch']);

const HEADS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const PREFIX = new Set(['return', 'typeof', 'instanceof', 'in', 'do', 'else', 'yield', 'await', 'case', 'delete', 'void', 'new', 'throw', 'default', 'extends']);
const lineEnd = /[\r\n\u2028\u2029]/;

/** Scans the token at `i`, as a regular expression when `regex` is set. Its end is always past `i`. */
export function scanToken(source: string, i: number, regex: boolean): { token: SyntaxKind; next: number }
{
    decoder.setText(source, i);
    const token = decoder.scan();
    if (regex)
    {
        decoder.reScanSlashToken();
    }
    // TypeScript 7.1 returns an empty token for a `#` that starts no private name; consume it as TypeScript 6 did.
    const next = Math.max(decoder.getTokenEnd(), i + 1);
    decoder.setText(undefined);
    return { token, next };
}

const isWord = (token: SyntaxKind): boolean => token === SyntaxKind.Identifier || (token >= SyntaxKind.FirstKeyword && token <= SyntaxKind.LastKeyword);

/** Where the identifier or keyword at `i` ends, letters outside ASCII and escapes included; `i` itself where none starts. */
export function identifierEnd(source: string, i: number): number
{
    const { token, next } = scanToken(source, i, false);
    return isWord(token) ? next : i;
}

/** Whether a word is reserved everywhere and so names nothing, as `new` is. */
export function isReservedWord(word: string): boolean
{
    const { token } = scanToken(word, 0, false);
    return token >= SyntaxKind.FirstReservedWord && token <= SyntaxKind.LastReservedWord;
}

/** Represent a consumed markup tree as one TS operand with the same offsets and line breaks.
 * Keeping the padding inside parentheses also keeps its newlines inside the operand for ASI. */
export function maskMarkupOperand(source: string, start: number, end: number): string
{
    if (end - start >= 3 && source[end - 1] === '>')
    {
        return '(0' + source.slice(start + 2, end - 1).replace(/[^\r\n\u2028\u2029]/g, ' ') + ')';
    }
    return '0' + source.slice(start + 1, end).replace(/[^\r\n\u2028\u2029]/g, ' ');
}

/** Consult the TS grammar for slash after a type argument or an ASI-eligible declaration.
 * Only actual literal, JSX and operator nodes provide evidence in a partly recovered framework file. */
function lexicalFacts(source: string, start: number, end: number, markup: number[], firstMarkup: number, prefix: string): Map<number, boolean>
{
    // A consumed framework tree is one operand, including HTML void elements with no TSX
    // spelling. Mask only such spans so TS still parses the entire variable list, including
    // commas inside type arguments. Padding preserves every subsequent token offset.
    let region = prefix;
    let at = start;
    for (let i = firstMarkup; i < markup.length; i += 2)
    {
        const open = markup[i] as number;
        const close = markup[i + 1] as number;
        if (open >= end)
        {
            break;
        }
        region += source.slice(at, open) + maskMarkupOperand(source, open, close);
        at = close;
    }
    return regionFacts(region + source.slice(at, end), start - prefix.length);
}

/** What the TSX grammar reads in `region`, keyed by `offset` plus the position: true where a regex,
 * markup or a prefix operator starts, false at a division, a comparison or a postfix operator. */
export function regionFacts(region: string, offset: number): Map<number, boolean>
{
    const file = parseSource(region, ScriptKind.TSX);
    const facts = new Map<number, boolean>();
    const pending: Node[] = [file];
    while (pending.length > 0)
    {
        const node = pending.pop() as Node;
        if (node.kind === SyntaxKind.RegularExpressionLiteral || isJsxOpeningElement(node)
            || isJsxSelfClosingElement(node) || isJsxOpeningFragment(node))
        {
            facts.set(offset + node.getStart(file), true);
        }
        else if (isBinaryExpression(node) && (node.operatorToken.kind === SyntaxKind.SlashToken
            || node.operatorToken.kind === SyntaxKind.SlashEqualsToken || node.operatorToken.kind === SyntaxKind.LessThanToken))
        {
            facts.set(offset + node.operatorToken.getStart(file), false);
        }
        else if (isPrefixUnaryExpression(node) && (node.operator === SyntaxKind.ExclamationToken
            || node.operator === SyntaxKind.PlusPlusToken || node.operator === SyntaxKind.MinusMinusToken))
        {
            facts.set(offset + node.getStart(file), true);
        }
        else if (isNonNullExpression(node) || isPostfixUnaryExpression(node))
        {
            facts.set(offset + node.end - (isNonNullExpression(node) ? 1 : 2), false);
        }
        node.forEachChild(child =>
        {
            pending.push(child);
        });
    }
    return facts;
}

type Declaration = 'variable' | 'initializer' | 'statement' | null;

interface Frame
{
    anchor: number;
    firstMarkup: number;
    prefix: string;
    markupCount: number;
    mayBeLabel: boolean;
    declaration: Declaration;
    closeOperand: boolean;
    head: boolean;
    forHead: boolean;
}

/** One forward lexical walk. Structural callers consume brackets and punctuators one character
 * at a time. TypeScript supplies literal, identifier, whitespace and compound-token boundaries.
 * The caller supplies its existing markup parser and its namespace-aware template reader. */
export function codeWalker(source: string, from: number, limit: number, expression: boolean,
    readTemplate: (i: number) => number, readMarkup: (i: number) => number, readGeneric: ((i: number) => number) | undefined,
    adjacentMarkup: (i: number) => boolean): (i: number) => Step
{
    const frames: Frame[] = [];
    const initial: Step = { next: from, kind: 'punct', text: '', prevChar: '', prevWord: '', endsOperand: false,
        member: false, postfix: false, spread: false, headClosed: false };
    let last = initial;
    let next = from;
    let lineBreak = false;
    let forAwait = false;
    let labelName = false;
    let labelColon = false;
    let compoundEnd = -1;
    let compound = '';
    let postfixUpdate = false;
    let anchor = from;
    const markup: number[] = [];
    let firstMarkup = 0;
    let prefix = '';
    let declaration: Declaration = null;
    let grammar: Map<number, boolean> | undefined;
    let parsedFrom = -1;
    let parsedTo = from;

    const consult = (i: number, fallback: boolean): boolean =>
    {
        if (i >= parsedTo || parsedFrom > anchor || (!grammar?.has(i) && parsedFrom < anchor))
        {
            // Reparse from a fresh statement after framework markup. In a long expression
            // double the observed span, so successive ambiguous operators share the parse.
            parsedFrom = anchor;
            parsedTo = Math.min(limit, i + Math.max(32, i - anchor + 1));
            grammar = lexicalFacts(source, parsedFrom, parsedTo, markup, firstMarkup, prefix);
        }
        return grammar?.get(i) ?? fallback;
    };

    const afterOperand = (end: number): void =>
    {
        // Once a whole operand has been consumed, its spelling cannot affect the tail.
        // Preserve the variable-list context for a later comma, even after HTML-only
        // markup. This also bounds parsing across arrays of adjacent markup expressions.
        anchor = end;
        firstMarkup = markup.length;
        prefix = declaration === 'initializer' || declaration === 'variable' ? 'let _ = 0 ' : '0 ';
        parsedTo = Math.min(parsedTo, end);
    };

    return (i: number): Step =>
    {
        if (i > next && last.kind === 'markup')
        {
            // Markup search reports the opening offset; its owner then parses the whole
            // region. Resume at that end while retaining the surrounding expression.
            markup[markup.length - 1] = i;
            afterOperand(i);
        }
        else if (i !== next)
        {
            // The component and section parsers can consume an entire declaration between steps.
            last = initial;
            frames.length = 0;
            lineBreak = false;
            forAwait = false;
            labelName = false;
            labelColon = false;
            compoundEnd = -1;
            anchor = i;
            firstMarkup = markup.length;
            prefix = '';
            declaration = null;
        }
        const ch = source[i] ?? '';
        const continuation = i < compoundEnd;
        let regex = false;
        if (ch === '/' && !continuation && source[i + 1] !== '/' && source[i + 1] !== '*')
        {
            const ambiguous = lineBreak && declaration !== null && declaration !== 'initializer' && last.endsOperand || last.text === '}'
                || last.text === '>' && compound !== '=>';
            regex = ambiguous ? consult(i, !last.endsOperand) : !last.endsOperand;
        }
        let token: SyntaxKind = SyntaxKind.Unknown;
        next = i + 1;
        // The scanner joins U+0085 to the token after it.
        if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\u2028' || ch === '\u2029' || ch === '\u0085')
        {
            token = SyntaxKind.WhitespaceTrivia;
        }
        else if (!'()[]{};,:'.includes(ch) && !(ch === '/' && !regex && !'/*='.includes(source[next] ?? '')))
        {
            ({ token, next } = scanToken(source, i, regex));
        }
        if (token >= SyntaxKind.FirstTriviaToken && token <= SyntaxKind.LastTriviaToken)
        {
            lineBreak ||= lineEnd.test(source.slice(i, next));
            return { ...last, next, kind: 'trivia', text: '' };
        }
        let kind: StepKind = 'punct';
        let text = ch;
        let endsOperand = false;
        let member = false;
        let postfix = false;
        let spread = false;
        let headClosed = false;
        const frame = frames.at(-1);
        if (ch === '`')
        {
            next = readTemplate(i);
            kind = 'literal';
        }
        else if (regex)
        {
            kind = 'literal';
        }
        else if (ch === '<' && !continuation && (source[i + 1] === '>' || /^[a-z_$]$/i.test(source[i + 1] ?? ''))
            && (last.text === '}' || (last.text === '>' && compound !== '=>')
                ? consult(i, !last.endsOperand) : !last.endsOperand || lineBreak && last.postfix || last.kind === 'markup' && adjacentMarkup(i)))
        {
            const generic = source[i + 1] === '>' ? -1 : readGeneric?.(i) ?? -1;
            if (generic !== -1)
            {
                next = generic;
                text = '>';
            }
            else
            {
                const end = readMarkup(i);
                if (end !== -1)
                {
                    next = end;
                    kind = 'markup';
                }
            }
        }
        else if (isWord(token))
        {
            kind = 'identifier';
            text = source.slice(i, next);
            member = last.prevChar === '.' && !last.spread;
            const ofOperator = text === 'of' && frame?.forHead === true && last.endsOperand
                && last.prevWord !== 'let' && last.prevWord !== 'const' && last.prevWord !== 'var';
            endsOperand = member || (!PREFIX.has(text) && !ofOperator);
        }
        else if (token === SyntaxKind.StringLiteral || token === SyntaxKind.NumericLiteral
            || token === SyntaxKind.BigIntLiteral || token === SyntaxKind.PrivateIdentifier)
        {
            kind = 'literal';
        }
        else if (ch === '(' || ch === '[' || ch === '{')
        {
            kind = 'open';
            const head = ch === '(' && !last.member && (HEADS.has(last.prevWord) || forAwait);
            const object = ch === '{' && !labelColon && !last.headClosed && !last.endsOperand && compound !== '=>'
                && (last !== initial || expression) && last.prevChar !== ';' && last.prevChar !== '}'
                && !BLOCK_WORDS.has(last.prevWord) && !(last.text === '{' && !frame?.closeOperand);
            if (object && last === initial)
            {
                // A bare object in an expression hole is an operand. Give TypeScript the
                // same entry grammar when it resolves a following slash or comparison.
                prefix = '(';
            }
            frames.push({ anchor, firstMarkup, prefix, markupCount: markup.length, mayBeLabel: ch === '{' && last.text === ':',
                declaration, head, forHead: head && (last.prevWord === 'for' || forAwait), closeOperand: ch === '{' ? object : !head });
            declaration = null;
        }
        else if (ch === ')' || ch === ']' || ch === '}')
        {
            kind = 'close';
            frames.pop();
            anchor = frame?.anchor ?? anchor;
            firstMarkup = frame?.firstMarkup ?? firstMarkup;
            prefix = frame?.prefix ?? prefix;
            declaration = frame?.declaration ?? null;
            endsOperand = frame?.closeOperand ?? ch !== '}';
            headClosed = frame?.head === true;
            if (endsOperand && frame && markup.length > frame.markupCount && !frame.mayBeLabel)
            {
                afterOperand(next);
            }
        }
        if (kind === 'punct' && !(ch === '<' && text === '>'))
        {
            if (!continuation)
            {
                compoundEnd = next;
                compound = source.slice(i, next);
                // The same closing brace can finish a labeled block, a class declaration,
                // or an expression. Resolve the actual unary token before choosing the
                // lexical goal for its operand, including a following regex.
                const ambiguousUpdate = last.text === '}' && (compound === '!' || compound === '++' || compound === '--');
                postfixUpdate = !lineBreak && (ambiguousUpdate ? !consult(i, !last.endsOperand) : last.endsOperand);
            }
            next = i + 1;
            spread = compound === '...' && next === compoundEnd;
            postfix = (compound === '++' || compound === '--') && next === compoundEnd && postfixUpdate
                || compound === '!' && postfixUpdate;
            endsOperand = postfix;
        }
        else if (kind !== 'punct')
        {
            compoundEnd = -1;
            compound = '';
        }
        const atStatement = last === initial ? !expression : last.text === ';' || last.headClosed || labelColon
            || last.text === '{' && !frame?.closeOperand || last.text === '}' && !last.endsOperand;
        labelColon = text === ':' && labelName;
        labelName = kind === 'identifier' && atStatement;
        forAwait = kind === 'identifier' && text === 'await' && last.prevWord === 'for' && !last.member;
        if (kind === 'literal' || kind === 'markup')
        {
            endsOperand = true;
            text = '';
        }
        if (kind === 'identifier' && !member && last.prevWord !== 'as' && ASI_STATEMENTS.has(text))
        {
            anchor = i;
            firstMarkup = markup.length;
            prefix = '';
            declaration = text === 'let' || text === 'const' || text === 'var' ? 'variable' : 'statement';
        }
        else if (compound === '=' && declaration === 'variable')
        {
            declaration = 'initializer';
        }
        else if (text === ',' && declaration === 'initializer')
        {
            declaration = 'variable';
        }
        else if (kind === 'markup')
        {
            markup.push(i, next);
            afterOperand(next);
        }
        else if (text === ';')
        {
            anchor = next;
            firstMarkup = markup.length;
            prefix = '';
            declaration = null;
        }
        const prevChar = kind === 'literal' && (token === SyntaxKind.NumericLiteral || token === SyntaxKind.BigIntLiteral)
            ? '0' : kind === 'markup' ? '>' : kind === 'identifier' ? source[next - 1] as string : text || ch;
        last = { kind, text, next, prevChar, prevWord: kind === 'identifier' ? text : '', endsOperand, member, postfix, spread, headClosed };
        lineBreak = false;
        return last;
    };
}
