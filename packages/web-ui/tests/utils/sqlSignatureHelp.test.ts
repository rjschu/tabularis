import {describe, it, expect, vi} from 'vitest';
import {
    buildSignatureHelp,
    findCallContext,
    parseSignature,
    registerSqlSignatureHelp,
    signatureHelpAt,
    splitOverloads,
    type ParsedSignature,
} from '@/utils/sqlSignatureHelp';
import {MYSQL_FUNCTIONS, type SqlFunctionInfo} from '@/utils/sqlFunctions';
import {maskNonCode} from '@/utils/queryParameters';
import type {DriverCapabilities} from '@/types/plugins';

const capabilities = (overrides: Partial<DriverCapabilities>): DriverCapabilities => ({
    schemas: false,
    views: true,
    routines: false,
    file_based: false,
    folder_based: false,
    identifier_quote: '`',
    alter_primary_key: false,
    ...overrides,
});
// A MySQL-compatible plugin under its own id: selected by sql_dialect.
const mysqlPlugin = capabilities({sql_dialect: 'mysql'});

const labels = (parsed: ParsedSignature | null): string[] =>
    parsed ? parsed.parameters.map(([s, e]) => parsed.label.slice(s, e)) : [];

const CATALOGUE = new Map(MYSQL_FUNCTIONS.map((f) => [f.name, f]));
const known = (name: string) => CATALOGUE.has(name);

/** Call context for `text`, cursor at the `|` marker (or at the end). */
const contextAt = (text: string) => {
    const offset = text.includes('|') ? text.indexOf('|') : text.length;
    const before = text.replace('|', '').slice(0, offset);
    return findCallContext(maskNonCode(before, 'mysql'), known);
};

describe('sqlSignatureHelp', () => {
    describe('splitOverloads', () => {
        it('splits call forms separated by a top-level " | "', () => {
            expect(splitOverloads('ATAN(X) | ATAN(Y, X)')).toEqual(['ATAN(X)', 'ATAN(Y, X)']);
        });

        it('keeps a "|" inside brackets as part of one form', () => {
            expect(splitOverloads('COUNT([DISTINCT] expr | *)')).toEqual([
                'COUNT([DISTINCT] expr | *)',
            ]);
            expect(splitOverloads("JSON_SEARCH(doc, 'one'|'all', s)")).toEqual([
                "JSON_SEARCH(doc, 'one'|'all', s)",
            ]);
        });
    });

    describe('parseSignature', () => {
        it('splits plain arguments', () => {
            expect(labels(parseSignature('IF(cond, then_expr, else_expr)'))).toEqual([
                'cond',
                'then_expr',
                'else_expr',
            ]);
        });

        it('treats each argument of a nested optional group as a parameter', () => {
            expect(labels(parseSignature('LAG(expr [, N [, default]]) OVER (...)'))).toEqual([
                'expr',
                'N',
                'default',
            ]);
            expect(labels(parseSignature('LOCATE(substr, str [, pos])'))).toEqual([
                'substr',
                'str',
                'pos',
            ]);
        });

        it('marks a repeating tail as variadic', () => {
            const parsed = parseSignature('JSON_SET(doc, path, val [, path, val] ...)');
            expect(labels(parsed)).toEqual(['doc', 'path', 'val', 'path', 'val']);
            expect(parsed?.variadic).toBe(true);
            expect(labels(parseSignature('COALESCE(value, ...)'))).toEqual(['value', '...']);
        });

        it('keeps a balanced optional group inside one parameter', () => {
            expect(labels(parseSignature('CHAR(N, ... [USING charset])'))).toEqual([
                'N',
                '... [USING charset]',
            ]);
            expect(labels(parseSignature('GROUP_CONCAT([DISTINCT] expr [SEPARATOR str])'))).toEqual(
                ['[DISTINCT] expr [SEPARATOR str]'],
            );
        });

        it('does not split on commas inside nested parentheses', () => {
            expect(
                labels(parseSignature('JSON_TABLE(expr, path COLUMNS (a, b)) AS alias')),
            ).toEqual(['expr', 'path COLUMNS (a, b)']);
        });

        it('returns no parameters for an empty call and null for a non-call', () => {
            expect(parseSignature('NOW()')?.parameters).toEqual([]);
            expect(parseSignature('CURRENT_USER')).toBeNull();
            expect(parseSignature('expr LIKE pat')).toBeNull();
        });

        it('parses every call form in the MySQL catalogue with non-empty parameters', () => {
            for (const info of MYSQL_FUNCTIONS) {
                for (const form of splitOverloads(info.signature)) {
                    const parsed = parseSignature(form);
                    expect(parsed, form).not.toBeNull();
                    for (const label of labels(parsed)) {
                        expect(label.trim().length, form).toBeGreaterThan(0);
                    }
                }
            }
        });
    });

    describe('findCallContext', () => {
        it('reports the function and argument index', () => {
            expect(contextAt('SELECT LOCATE(')).toEqual({name: 'LOCATE', argIndex: 0});
            expect(contextAt("SELECT LOCATE('a', col, ")).toEqual({name: 'LOCATE', argIndex: 2});
        });

        it('matches lowercase names', () => {
            expect(contextAt('select date_format(d, ')).toEqual({
                name: 'DATE_FORMAT',
                argIndex: 1,
            });
        });

        it('uses the innermost known call', () => {
            expect(contextAt('SELECT CONCAT(a, IFNULL(b, ')).toEqual({
                name: 'IFNULL',
                argIndex: 1,
            });
            expect(contextAt('SELECT CONCAT(a, IFNULL(b, c), ')).toEqual({
                name: 'CONCAT',
                argIndex: 2,
            });
        });

        it('skips grouping parentheses to reach the enclosing call', () => {
            expect(contextAt('SELECT ROUND((a + b')).toEqual({name: 'ROUND', argIndex: 0});
        });

        it('ignores commas and parentheses inside strings and comments', () => {
            expect(contextAt("SELECT LOCATE('a,(b', ")).toEqual({name: 'LOCATE', argIndex: 1});
            expect(contextAt('SELECT LOCATE(x /* , ( */, ')).toEqual({
                name: 'LOCATE',
                argIndex: 1,
            });
            // MySQL backslash escape keeps the string open past the quote.
            expect(contextAt("SELECT LOCATE('it\\'s, x', ")).toEqual({
                name: 'LOCATE',
                argIndex: 1,
            });
        });

        it('stays on the call while typing inside a string argument', () => {
            expect(contextAt("SELECT DATE_FORMAT(d, '%Y")).toEqual({
                name: 'DATE_FORMAT',
                argIndex: 1,
            });
        });

        it('returns null outside calls, for keywords, qualified and unknown names', () => {
            expect(contextAt('SELECT a, b FROM t')).toBeNull();
            expect(contextAt('SELECT LOCATE(a, b) ')).toBeNull();
            expect(contextAt('WHERE id IN (1, ')).toBeNull();
            expect(contextAt('SELECT mydb.LOCATE(a, ')).toBeNull();
            expect(contextAt('SELECT my_udf(a, ')).toBeNull();
        });

        it('starts over after a statement separator', () => {
            expect(contextAt('SELECT LOCATE(a; SELECT ')).toBeNull();
        });
    });

    describe('buildSignatureHelp', () => {
        const locate = CATALOGUE.get('LOCATE') as SqlFunctionInfo;

        it('highlights the parameter under the cursor', () => {
            const help = buildSignatureHelp(locate, 1);
            expect(help?.activeParameter).toBe(1);
            const sig = help?.signatures[0];
            const [s, e] = sig?.parameters[1].label ?? [0, 0];
            expect(sig?.label.slice(s, e)).toBe('str');
            expect(sig?.documentation).toBe(locate.description);
        });

        it('picks the call form that fits the argument count', () => {
            const atan = CATALOGUE.get('ATAN') as SqlFunctionInfo;
            expect(buildSignatureHelp(atan, 0)?.activeSignature).toBe(0);
            expect(buildSignatureHelp(atan, 1)?.activeSignature).toBe(1);
        });

        it('keeps extra arguments of a variadic call on the last parameter', () => {
            const coalesce = CATALOGUE.get('COALESCE') as SqlFunctionInfo;
            expect(buildSignatureHelp(coalesce, 5)?.activeParameter).toBe(1);
        });

        it('returns null for a signature with no call form', () => {
            const info: SqlFunctionInfo = {name: 'X', signature: 'X', description: 'd'};
            expect(buildSignatureHelp(info, 0)).toBeNull();
        });
    });

    describe('signatureHelpAt', () => {
        it('resolves help for the call at the offset', () => {
            const text = 'SELECT SUBSTRING_INDEX(email, ';
            const help = signatureHelpAt(text, text.length, CATALOGUE, 'mysql');
            expect(help?.signatures[0].label).toMatch(/^SUBSTRING_INDEX\(/);
            expect(help?.activeParameter).toBe(1);
        });

        it('returns null outside a known call', () => {
            expect(signatureHelpAt('SELECT 1', 8, CATALOGUE, 'mysql')).toBeNull();
        });
    });

    describe('registerSqlSignatureHelp', () => {
        type Provider = {
            signatureHelpTriggerCharacters: string[];
            provideSignatureHelp: (
                model: {getValue: () => string; getOffsetAt: () => number},
                position: {lineNumber: number; column: number},
            ) => {value: {activeParameter: number}} | null;
        };
        const createMonaco = () => {
            const dispose = vi.fn();
            const register = vi.fn((_language: string, _provider: Provider) => ({dispose}));
            return {
                monaco: {languages: {registerSignatureHelpProvider: register}},
                register,
                dispose,
            };
        };
        type MonacoArg = Parameters<typeof registerSqlSignatureHelp>[0];

        it('registers for a plugin that declares the mysql dialect', () => {
            const {monaco, register} = createMonaco();
            const handle = registerSqlSignatureHelp(monaco as unknown as MonacoArg, mysqlPlugin);
            expect(handle).not.toBeNull();
            expect(register).toHaveBeenCalledWith('sql', expect.any(Object));
            const provider = register.mock.calls[0][1];
            expect(provider.signatureHelpTriggerCharacters).toEqual(['(', ',']);

            const text = 'SELECT IFNULL(a, ';
            const result = provider.provideSignatureHelp(
                {getValue: () => text, getOffsetAt: () => text.length},
                {lineNumber: 1, column: text.length + 1},
            );
            expect(result?.value.activeParameter).toBe(1);
        });

        it('registers for the builtin mysql driver id', () => {
            const {monaco, register} = createMonaco();
            expect(
                registerSqlSignatureHelp(monaco as unknown as MonacoArg, 'mysql'),
            ).not.toBeNull();
            expect(register).toHaveBeenCalledTimes(1);
        });

        it('registers nothing for other dialects', () => {
            for (const driver of [capabilities({sql_dialect: 'postgres'}), 'postgres', null]) {
                const {monaco, register} = createMonaco();
                expect(registerSqlSignatureHelp(monaco as unknown as MonacoArg, driver)).toBeNull();
                expect(register).not.toHaveBeenCalled();
            }
        });

        it('registers nothing when Monaco has no signature help support', () => {
            const monaco = {languages: {}} as unknown as MonacoArg;
            expect(registerSqlSignatureHelp(monaco, mysqlPlugin)).toBeNull();
        });
    });
});
