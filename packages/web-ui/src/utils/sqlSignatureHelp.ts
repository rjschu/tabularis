import type {Monaco} from '@monaco-editor/react';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {maskNonCode} from './queryParameters';
import {dialectFunctions, type SqlFunctionInfo} from './sqlFunctions';
import {resolveSqlSyntax} from './sqlSyntax';
import type {DialectInput} from './sqlSplitter';

type DriverRef = string | PluginManifest | DriverCapabilities | null | undefined;

/** One call form of a function, with each parameter's span in `label`. */
export interface ParsedSignature {
    readonly label: string;
    /** `[start, end)` offsets of each parameter inside `label`. */
    readonly parameters: readonly (readonly [number, number])[];
    /** The call takes a repeating tail (`...`), so extra arguments map to the last parameter. */
    readonly variadic: boolean;
}

/** The function call the cursor is inside, and which argument it is on. */
export interface CallContext {
    /** Uppercase function name. */
    readonly name: string;
    /** Zero-based index of the argument under the cursor. */
    readonly argIndex: number;
}

/** What a signature help provider returns for the cursor position. */
export interface SignatureHelpValue {
    signatures: {
        label: string;
        documentation: string;
        parameters: {label: [number, number]}[];
        activeParameter: number;
    }[];
    activeSignature: number;
    activeParameter: number;
}

const OPENERS = '([{';
const CLOSERS = ')]}';

/**
 * Splits a catalogue signature into its call forms. Forms are separated by
 * ` | ` outside any bracket (`ATAN(X) | ATAN(Y, X)`); a `|` inside brackets
 * is an alternative within one form (`COUNT([DISTINCT] expr | *)`).
 */
export function splitOverloads(signature: string): string[] {
    const forms: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < signature.length; i++) {
        const c = signature[i];
        if (OPENERS.includes(c)) depth++;
        else if (CLOSERS.includes(c)) depth = Math.max(0, depth - 1);
        else if (depth === 0 && signature.startsWith(' | ', i)) {
            forms.push(signature.slice(start, i).trim());
            start = i + 3;
            i += 2;
        }
    }
    forms.push(signature.slice(start).trim());
    return forms.filter((form) => form.length > 0);
}

const count = (text: string, char: string): number => text.split(char).length - 1;

/**
 * Narrows a raw argument span to the parameter name: drops surrounding
 * spaces, an optional group's opening `[` that belongs to the next argument
 * (`str [` in `LOCATE(substr, str [, pos])`), unbalanced closing `]`, and a
 * trailing repeat marker (`val] ...`). A span that would become empty (a
 * bare `...`) is kept as is.
 */
function trimParameter(label: string, start: number, end: number): [number, number] {
    const isSpace = (i: number) => /\s/.test(label[i]);
    let s = start;
    let e = end;
    while (s < e && isSpace(s)) s++;
    while (e > s && isSpace(e - 1)) e--;
    const original: [number, number] = [s, e];
    let changed = true;
    while (changed && e > s) {
        changed = false;
        const text = label.slice(s, e);
        if (text.endsWith('...') && text.length > 3) {
            e -= 3;
            changed = true;
        } else if (text.endsWith('[')) {
            e -= 1;
            changed = true;
        } else if (text.endsWith(']') && count(text, ']') > count(text, '[')) {
            e -= 1;
            changed = true;
        }
        while (e > s && isSpace(e - 1)) e--;
    }
    return e > s ? [s, e] : original;
}

/**
 * Parses one call form such as `LOCATE(substr, str [, pos])` into parameter
 * spans. Arguments are split on commas outside nested parentheses; a comma
 * inside an optional `[ ]` group still starts a new argument. Returns null
 * when the form is not `NAME(...)`.
 */
export function parseSignature(label: string): ParsedSignature | null {
    const open = label.indexOf('(');
    if (open <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(label.slice(0, open))) return null;

    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let i = open + 1; i < label.length; i++) {
        const c = label[i];
        if (c === '(') depth++;
        else if (c === ')') {
            if (depth === 0) {
                close = i;
                break;
            }
            depth--;
        } else if (c === ',' && depth === 0) commas.push(i);
    }
    if (close < 0) return null;

    const content = label.slice(open + 1, close);
    if (content.trim().length === 0) return {label, parameters: [], variadic: false};

    const bounds = [open, ...commas, close];
    const parameters: [number, number][] = [];
    for (let i = 0; i < bounds.length - 1; i++) {
        parameters.push(trimParameter(label, bounds[i] + 1, bounds[i + 1]));
    }
    return {label, parameters, variadic: content.includes('...')};
}

const IDENTIFIER_BEFORE = /([A-Za-z_][A-Za-z0-9_$]*)[ \t]*$/;

/**
 * Finds the function call the cursor is in. `maskedBefore` is the text up
 * to the cursor with strings and comments blanked (see `maskNonCode`), so
 * brackets and commas inside literals are ignored. Plain grouping
 * parentheses (`ROUND((a + b`) are skipped to reach the enclosing call;
 * any other word before a parenthesis (`IN (`, a qualified `db.fn(`, an
 * unknown function) ends the search. A `;` starts a new statement.
 */
export function findCallContext(
    maskedBefore: string,
    isKnownFunction: (upperName: string) => boolean,
): CallContext | null {
    const frames: {open: number; commas: number}[] = [];
    for (let i = 0; i < maskedBefore.length; i++) {
        const c = maskedBefore[i];
        if (c === '(') frames.push({open: i, commas: 0});
        else if (c === ')') frames.pop();
        else if (c === ',' && frames.length > 0) frames[frames.length - 1].commas++;
        else if (c === ';') frames.length = 0;
    }

    for (let f = frames.length - 1; f >= 0; f--) {
        const before = maskedBefore.slice(0, frames[f].open);
        const match = IDENTIFIER_BEFORE.exec(before);
        if (!match) continue; // grouping parenthesis: look at the enclosing one
        const preceding = before[match.index - 1];
        if (preceding === '.' || preceding === '`') return null;
        const name = match[1].toUpperCase();
        return isKnownFunction(name) ? {name, argIndex: frames[f].commas} : null;
    }
    return null;
}

/**
 * Signature help for a call: every call form of `info`, the form that fits
 * the argument count, and the parameter under the cursor. Arguments past the
 * last parameter of a variadic form stay on that last parameter.
 */
export function buildSignatureHelp(
    info: SqlFunctionInfo,
    argIndex: number,
): SignatureHelpValue | null {
    const forms = splitOverloads(info.signature)
        .map(parseSignature)
        .filter((form): form is ParsedSignature => form !== null);
    if (forms.length === 0) return null;

    const fits = (form: ParsedSignature) => form.variadic || argIndex < form.parameters.length;
    const fitting = forms.findIndex(fits);
    const activeSignature = fitting >= 0 ? fitting : forms.length - 1;
    const activeFor = (form: ParsedSignature) =>
        form.variadic && form.parameters.length > 0
            ? Math.min(argIndex, form.parameters.length - 1)
            : argIndex;

    return {
        signatures: forms.map((form) => ({
            label: form.label,
            documentation: info.description,
            parameters: form.parameters.map(([start, end]) => ({label: [start, end]})),
            activeParameter: activeFor(form),
        })),
        activeSignature,
        activeParameter: activeFor(forms[activeSignature]),
    };
}

interface SignatureModel {
    getValue: () => string;
    getOffsetAt: (position: {lineNumber: number; column: number}) => number;
}

/**
 * Signature help at an offset of `text`: the call the cursor is in, looked
 * up in `catalogue`, with strings and comments masked using `syntax` (a
 * resolved driver syntax or a dialect name).
 */
export function signatureHelpAt(
    text: string,
    offset: number,
    catalogue: ReadonlyMap<string, SqlFunctionInfo>,
    syntax: DialectInput,
): SignatureHelpValue | null {
    const masked = maskNonCode(text.slice(0, offset), syntax);
    const call = findCallContext(masked, (name) => catalogue.has(name));
    if (!call) return null;
    const info = catalogue.get(call.name);
    return info ? buildSignatureHelp(info, call.argIndex) : null;
}

/**
 * Registers parameter hints for the driver's built-in functions (MySQL for
 * now). Returns null, registering nothing, when the dialect has no catalogue
 * or the Monaco instance has no signature help support.
 */
export function registerSqlSignatureHelp(
    monaco: Monaco,
    driver: DriverRef,
): {dispose: () => void} | null {
    const functions = dialectFunctions(driver);
    const languages = monaco.languages;
    if (functions.length === 0 || typeof languages.registerSignatureHelpProvider !== 'function') {
        return null;
    }
    const catalogue = new Map(functions.map((info) => [info.name, info]));
    // A capabilities object carries the dialect (and any declared quote
    // rules); a bare driver id only gets here as the builtin "mysql".
    const syntax: DialectInput =
        driver && typeof driver === 'object' ? resolveSqlSyntax(driver) : 'mysql';

    return languages.registerSignatureHelpProvider('sql', {
        signatureHelpTriggerCharacters: ['(', ','],
        signatureHelpRetriggerCharacters: [')'],
        provideSignatureHelp: (
            model: SignatureModel,
            position: {lineNumber: number; column: number},
        ) => {
            const text = model.getValue();
            const offset = Math.min(text.length, model.getOffsetAt(position));
            const value = signatureHelpAt(text, offset, catalogue, syntax);
            return value ? {value, dispose: () => {}} : null;
        },
    });
}
