"""Focused lexical regression tests for BARR-C 3.1 through 3.4."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import spacing
import line_breaks
import indentation


class SpacingTests(unittest.TestCase):
    def inspect(self, source, *, layout=False, rules=spacing.SPACE_RULES):
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "sample.c").write_text(source, encoding="utf-8", newline="\n")
            counts = dict.fromkeys(spacing.RULES, 0)
            hits = spacing.check_spacing(work, ["sample.c"], counts)
        if layout:
            rules = line_breaks.RULES
        counts = {key: counts[key] for key in rules}
        hits = [h for h in hits if h["custom"].split()[1] in rules]
        for hit in hits:
            self.assertEqual(hit["file"], "sample.c")
            self.assertEqual(hit["severity"], "error")
            self.assertEqual(hit["diagnostic"], "barr-c-" + hit["custom"].split()[1])
            self.assertEqual(hit["source"], source.split("\n")[hit["line"] - 1].removesuffix("\r"))
        return ({key: n for key, n in counts.items() if n},
                [(h["custom"], h["line"], h["column"]) for h in hits])

    def test_code_line_indents_include_macro_continuations(self):
        source = ("  /* Note\n   * end */\n  \n   // skip\n"
                  "#define MODBUS_USED_FIELD_BITS \\\n    (A_MASK | \\\n     B_MASK)\n"
                  "    int x;\n  x = 2; /* code */\n"
                  'char * s = "/*";\n      f();\n')
        self.assertEqual(self.inspect(source, rules=indentation.RULES), ({"3.4.a":7}, [
            ("BARR-C 3.4.a", 7, 6), ("BARR-C 3.4.a", 9, 3), ("BARR-C 3.4.a", 11, 7)]))

    def test_switch_indentation_case_braces_and_multiple_labels(self):
        code = ("    switch (\n        mode)\n    {\n"
                "        case 1:\n        case 2:\n        {\n"
                "            int x;\n            x = foo(\n                mode);\n"
                "        }\n        break;\n        default:\n"
                "            /* no action */\n        break;\n    }\n")
        self.assertEqual(self.inspect(code, rules=indentation.RULES), ({"3.4.a":14, "3.4.b":1}, []))
        for token in ("case 1:", "case 2:", "{", "int x;", "x = foo(", "}", "break;", "default:"):
            with self.subTest(token=token):
                pos = code.index(token, code.index("case 1:"))
                broken = code[:pos-4] + code[pos:]
                counts, hits = self.inspect(broken, rules=indentation.RULES)
                self.assertEqual(counts["3.4.b"], 1)
                self.assertEqual(hits, [("BARR-C 3.4.b", code[:pos].count("\n") + 1,
                                          pos - code.rfind("\n", 0, pos) - 4)])

    def test_nested_switch_and_loop_break_indentation(self):
        code = ("switch (x)\n{\n    case 1:\n        switch (y)\n        {\n"
                "            default:\n                while (z)\n                {\n"
                "                    break;\n                }\n            break;\n        }\n"
                "        f();\n    break;\n    default:\n    break;\n}\n")
        self.assertEqual(self.inspect(code, rules=indentation.RULES), ({"3.4.a":17, "3.4.b":2}, []))
        broken = code.replace("            default:", "        default:").replace("        f();", "    f();")
        self.assertEqual(self.inspect(broken, rules=indentation.RULES)[1], [
            ("BARR-C 3.4.b", 6, 9), ("BARR-C 3.4.b", 13, 5)])

    def test_single_statement_per_physical_line(self):
        code = ("#define X a(); b()\nfor (i = 0; i < n; ++i)\n{\n"
                '    log("a;b;"); /* f(); g(); */\n'
                "    ch = ';';\n    f(); g(); h();\n}")
        counts, hits = self.inspect(code + line_breaks.EOF, layout=True)
        self.assertEqual(counts, {"3.3.a":3, "3.3.c":1})
        self.assertEqual(hits, [("BARR-C 3.3.a", 6, 13)])

    def test_declaration_to_code_and_attached_comments(self):
        code = ("int f (void)\n{\n    static int a[] = { 1, 2 };\n"
                "    int b\n        = a[0];\n\n    /* Note\n     * for the call. */\n    use(b);\n}")
        self.assertEqual(self.inspect(code + line_breaks.EOF, layout=True),
                         ({"3.3.a":3, "3.3.b":1, "3.3.c":1}, []))
        for broken in [code.replace(";\n\n", ";\n"), code.replace(";\n\n", ";\n\n\n"),
                       code.replace("*/\n", "*/\n\n")]:
            hits = self.inspect(broken + line_breaks.EOF, layout=True)[1]
            self.assertEqual([h[0] for h in hits], ["BARR-C 3.3.b"])

    def test_control_chains_and_case_labels(self):
        code = ("void f (void)\n{\nif (x)\n{\n}\nelse if (y)\n{\n}\nelse\n{\n}\n\n"
                "switch (z)\n{\ncase 1:\nwhile (z)\n{\n}\n\nbreak;\n"
                "default:\nif (y)\n{\n}\n\nbreak;\n}\n\nfor (;;)\n{\n}\n}")
        counts, hits = self.inspect(code + line_breaks.EOF, layout=True)
        self.assertEqual((counts["3.3.b"], hits), (4, []))
        for gap in ("\n", "\n\n\n"):
            hits = self.inspect(code.replace("\n\n", gap) + line_breaks.EOF, layout=True)[1]
            self.assertEqual([h[0] for h in hits], ["BARR-C 3.3.b"] * 4)
        optional = code.replace("}\nelse", "}\n\nelse").replace(":\n", ":\n\n")
        self.assertEqual(self.inspect(optional + line_breaks.EOF, layout=True)[1], [])

    def test_end_of_file_marker_and_physical_newline(self):
        source = 'const char * text = "/* End of file */";'
        trailer = "\n\n/* End of file */\n"
        self.assertEqual(self.inspect(source + trailer, layout=True)[1], [])
        for ending in ("\n", trailer[1:], trailer.rstrip(), trailer + "\n", trailer + trailer[1:],
                       trailer.replace("\n", "\r\n"), trailer + "int y;\n"):
            with self.subTest(ending=ending):
                hits = self.inspect(source + ending, layout=True)[1]
                self.assertIn("BARR-C 3.3.c", [h[0] for h in hits])
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "a.h").write_bytes(("#endif" + trailer + trailer[1:]).encode())
            (work / "b.c").write_bytes(("int x;" + trailer).encode())
            targets = dict.fromkeys(spacing.RULES, 0)
            issues = spacing.check_spacing(work, ["a.h", "b.c"], targets)
            self.assertEqual(targets["3.3.c"], 2)
            self.assertEqual([(h["file"], h["custom"]) for h in issues], [("a.h", "BARR-C 3.3.c")])

    def test_keyword_space_and_line_breaks(self):
        source = ("if (x) return;\nwhile (x) return x;\nswitch (x) {}\n"
                  "if\n    (x) return\n    (value);\nreturn_value = ifdef;\n")
        self.assertEqual(self.inspect(source), ({"3.1.a":4, "3.1.b":1, "3.1.i":10, "3.1.m":4}, []))
        for word in ("if", "while", "for", "switch", "return"):
            for gap in ("", "  ", "\t", " \t"):
                with self.subTest(word=word, gap=gap):
                    counts, hits = self.inspect(f"    {word}{gap}(x)\n")
                    self.assertEqual(counts["3.1.a"], 1)
                    self.assertEqual(hits, [("BARR-C 3.1.a", 1, 5)])

    def test_member_operator_not_decimal_or_ellipsis(self):
        source = ("a.b = ptr->v;\nvoid log(int n, ...);\n"
                  "a.b = .125f + 1. + 0.1e-2F;\n"
                  "a .b = ptr-> v;\np -> x = a. b;\n")
        self.assertEqual(self.inspect(source), ({"3.1.b":4, "3.1.c":2, "3.1.g":7,
                                                "3.1.i":2, "3.1.j":1, "3.1.k":1, "3.1.m":5}, [
            ("BARR-C 3.1.g", 4, 3), ("BARR-C 3.1.g", 4, 11),
            ("BARR-C 3.1.g", 5, 3), ("BARR-C 3.1.g", 5, 11)]))

    def test_for_delimiters_are_not_statement_terminators(self):
        source = ("for /* loop */\n    (i = first(x) ;\n     ok(i) ;\n     ++i)\n"
                  "    run(i) ;\nfor (;;);\nreturn ;\n")
        self.assertEqual(self.inspect(source), ({"3.1.a":3, "3.1.b":1, "3.1.d":1,
                                                "3.1.i":10, "3.1.j":3, "3.1.m":3}, [
            ("BARR-C 3.1.m", 5, 12), ("BARR-C 3.1.m", 7, 8)]))

    def test_comments_literals_and_line_splices(self):
        source = ('/* if(x) .\n  #define Y -> ; */\n'
                  'const char * s = "if( \\" . -> ;";\n'
                  "char c = '.'; char d = ';'; char e = '\\'';\n"
                  '// for( . ; \\\n  return(x) ;\n'
                  'retu\\\nrn(x);\n')
        self.assertEqual(self.inspect(source), ({"3.1.a":1, "3.1.b":4, "3.1.e":1, "3.1.i":2, "3.1.m":5},
                                                [("BARR-C 3.1.a", 7, 1)]))

    def test_directive_position_and_replacement_tokens(self):
        source = ('#include <stdint.h>\n#include "a.b.h"\n'
                  '#if(X)\n  #define VALUE \\\n    (p ->x)\n'
                  '#define STR(x) #x\n #endif\n')
        self.assertEqual(self.inspect(source), ({"3.1.g":1, "3.1.i":4, "3.2.d":6}, [
            ("BARR-C 3.2.d", 4, 3), ("BARR-C 3.1.g", 5, 8), ("BARR-C 3.2.d", 7, 2)]))

    def test_brackets_and_parentheses_only_check_the_inside_and_index_prefix(self):
        source = ("int x[3];\nx [i] = x[ i] + x[i ];\n"
                  "if ( x[0]) use(x[1] );\n")
        self.assertEqual(self.inspect(source), ({"3.1.a":1, "3.1.b":1, "3.1.c":1,
                                                "3.1.h":12, "3.1.i":4, "3.1.j":1, "3.1.m":3}, [
            ("BARR-C 3.1.h", 2, 3), ("BARR-C 3.1.h", 2, 10), ("BARR-C 3.1.h", 2, 21),
            ("BARR-C 3.1.i", 3, 4), ("BARR-C 3.1.i", 3, 21)]))

    def test_continuation_indentation_and_immediate_line_breaks(self):
        source = ("for (i = 0;\n    i < n;\n    ++i)\n"
                  "    f(\n        array[\n            i\n        ],\n"
                  "        other\n    );\n")
        self.assertEqual(self.inspect(source), ({"3.1.a":1, "3.1.b":1, "3.1.c":1, "3.1.d":1,
                                                "3.1.h":2, "3.1.i":4, "3.1.j":1, "3.1.m":1}, []))

    def test_macro_splices_keep_continuation_indentation_outside_the_gap(self):
        source = ("#define CALL(x,y) call(\\\n    x,\\\n    data[\\\n        y\\\n    ]\\\n)\n"
                  "#define CHECK(x,y) call(x,y)\n")
        self.assertEqual(self.inspect(source), ({"3.1.h":2, "3.1.i":8, "3.1.k":1, "3.2.d":2}, [
            ("BARR-C 3.1.k", 7, 26)]))

    def test_argument_commas_in_prototypes_definitions_and_nested_calls(self):
        source = ("int f(int a,int b);\nint f (int a,  int b) {\n"
                  "    return g(a, h(a,\tb));\n}\n")
        self.assertEqual(self.inspect(source), ({"3.1.a":1, "3.1.i":8, "3.1.j":4,
                                                "3.1.k":4, "3.1.m":2}, [
            ("BARR-C 3.1.k", 1, 12), ("BARR-C 3.1.k", 2, 13), ("BARR-C 3.1.k", 3, 20)]))

    def test_function_name_spacing_distinguishes_definitions_and_calls(self):
        source = ("static int * find(int (*callback)(int));\n"
                  "static int * find (\n    int (*callback)(int)) /* { ) */\n"
                  "{\n    return lookup(callback(0));\n}\n")
        counts, hits = self.inspect(source)
        self.assertEqual((counts["3.1.j"], hits), (4, []))
        for template in ("int f{}(void);", "f{}(x);", "int f{}(void) {{}}"):
            for gap in ("", " ", "  ", "\t", "\n    "):
                with self.subTest(template=template, gap=gap):
                    text = template.format(gap)
                    counts, hits = self.inspect(text + "\n")
                    self.assertEqual(counts["3.1.j"], 1)
                    expected = " " if text.endswith("}") else ""
                    line = text.count("\n") + 1
                    column = text.split("\n")[-1].index("(") + 1
                    self.assertEqual(hits, [] if gap == expected else [("BARR-C 3.1.j", line, column)])

    def test_function_name_spacing_excludes_non_functions(self):
        source = ("typedef int (*callback)(int);\n"
                  "if (x) { (*p)(x); } else { x = (int)(y + sizeof (int)); }\n"
                  "while (x) {} for (;;) {} switch (x) {}\n"
                  '/* ignore (x) {} */ return ("text (x)");\n')
        counts, hits = self.inspect(source)
        self.assertNotIn("3.1.j", counts)
        self.assertEqual(hits, [])
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "a.h").write_text("#define INC(x) ((x) + 1)" + line_breaks.EOF, encoding="utf-8", newline="\n")
            (work / "a.c").write_text("return INC (real(x));" + line_breaks.EOF, encoding="utf-8", newline="\n")
            targets = dict.fromkeys(spacing.RULES, 0)
            self.assertEqual(spacing.check_spacing(work, ["a.c", "a.h"], targets), [])
            self.assertEqual(targets["3.1.j"], 1)

    def test_comma_exclusions_and_lexical_boundaries(self):
        source = ("#define TAKE(a,b) ((a) + (b))\n"
                  "int a[] = {1,2,3};\n"
                  "f((x,y), a[i,j], TAKE(1,2));\n"
                  "for (i = 0,j = 0; i < n; ++i,++j) {}\n"
                  "/* a [ i ]; f( a,b ); */\n"
                  'log(" [,] ( , )", \',\');\n')
        counts, hits = self.inspect(source)
        self.assertEqual((counts["3.1.k"], counts["3.1.l"]), (3, 2))
        self.assertEqual(hits, [])

    def test_for_spaces_and_omitted_last_expression(self):
        source = ("for (i = 0;i < n;  ++i) {}\nfor (;;) {}\n"
                  "for (i = 0; i < n;) {}\nfor (i = 0; i < n;\t++i) {}\n")
        self.assertEqual(self.inspect(source), ({"3.1.a":4, "3.1.b":3, "3.1.c":3,
                                                "3.1.d":2, "3.1.i":8, "3.1.l":5}, [
            ("BARR-C 3.1.l", 1, 11), ("BARR-C 3.1.l", 1, 17), ("BARR-C 3.1.l", 4, 18)]))

    def test_relative_input_paths_accumulate_targets(self):
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "out").mkdir()
            for name in ("a.c", "b.h"):
                (work / "out" / name).write_text("    if(x) return p->x;" + line_breaks.EOF,
                                                 encoding="utf-8", newline="\n")
            counts = dict.fromkeys(spacing.RULES, 0)
            hits = spacing.check_spacing(work, ["out/a.c", "out/b.h"], counts)
            self.assertEqual({k: n for k, n in counts.items() if n},
                             {"3.1.a":4, "3.1.g":2, "3.1.i":4, "3.1.m":2,
                              "3.3.a":2, "3.3.c":2, "3.4.a":2})
            self.assertEqual([h["file"] for h in hits], ["a.c", "b.h"])

    def operator_results(self, source):
        counts, hits = self.inspect(source)
        return tuple(counts.get("3.1." + rule, 0) for rule in "cdf"), hits

    def test_binary_operator_spacing(self):
        gaps = [(" ", " "), ("", " "), (" ", ""), ("", ""), ("  ", " "), (" ", "  "),
                ("\t", " "), (" ", "\t")]
        for op in ("+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=",
                   "<<", ">>", "&", "|", "^", "&&", "||"):
            with self.subTest(operator=op):
                source = "".join(f"return x{left}{op}{right}y;\n" for left, right in gaps)
                expected = [("BARR-C 3.1.c", n, 9 + len(left))
                            for n, (left, _) in enumerate(gaps[1:], 2)]
                self.assertEqual(self.operator_results(source), ((len(gaps), 0, 0), expected))

    def test_unary_prefix_and_postfix_spacing(self):
        for op in ("+", "-", "++", "--", "!", "~"):
            with self.subTest(operator=op):
                source = f"return {op}x;\nreturn {op} x;\nreturn {op}\tx;\n"
                self.assertEqual(self.operator_results(source), ((0, 3, 0), [
                    ("BARR-C 3.1.d", 2, 8), ("BARR-C 3.1.d", 3, 8)]))
        self.assertEqual(self.operator_results(
            "return x++ + y--;\nreturn x ++ - y --;\n"), ((2, 4, 0), [
                ("BARR-C 3.1.d", 2, 10), ("BARR-C 3.1.d", 2, 17)]))
        self.assertEqual(self.operator_results("return !\n    value;\nreturn x\n    ++;\n"),
                         ((0, 2, 0), []))

    def test_ternary_tokens_and_unrelated_colons(self):
        source = ("struct flags { unsigned int bit:1; };\n"
                  "switch (x) {\ncase 0: return a ? b ? c : d : e;\n"
                  "default: return a?b:c;\n}\n"
                  "done: return a  ? b :  c;\n")
        self.assertEqual(self.operator_results(source), ((0, 0, 8), [
            ("BARR-C 3.1.f", 4, 18), ("BARR-C 3.1.f", 4, 20),
            ("BARR-C 3.1.f", 6, 17), ("BARR-C 3.1.f", 6, 21)]))

    def test_operator_continuations_check_only_the_same_line(self):
        source = ("return a\n    + b *\n    c\n    ? d :\n    e;\n"
                  "return x\n    &&y\n    ?z\n    : v;\n")
        self.assertEqual(self.operator_results(source), ((3, 0, 4), [
            ("BARR-C 3.1.c", 7, 5), ("BARR-C 3.1.f", 8, 5)]))

    def test_pointer_declarations_returns_and_indirection(self):
        source = ("const uint16_t * const ptr = &value;\n"
                  "static const uint16_t * find (const uint16_t * const p) { return &p[0]; }\n"
                  "*dst = *src;\nget(*dst, &value);\n"
                  "p = (const uint16_t *)raw;\np = (void *)0;\n"
                  "i = sizeof(char *) * n;\nj = mask & bits;\n")
        counts, hits = self.inspect(source)
        self.assertEqual((counts["3.1.e"], counts["3.1.c"], hits), (9, 2, []))

    def test_pointer_operator_errors(self):
        for source, bad in (("int* p;", "*"), ("int *p;", "*"), ("int  * p;", "*"),
                            ("int *  p;", "*"), ("static int *get(void);", "*"),
                            ("int *const p = &value;", "*"), ("int * p = & value;", "&"),
                            ("* ptr = value;", "*"), ("return & value;", "&"),
                            ("*p = * src;", "*")):
            with self.subTest(source=source):
                counts, hits = self.inspect(source + "\n")
                self.assertNotIn("3.1.c", counts)
                self.assertEqual(hits, [("BARR-C 3.1.e", 1, source.rindex(bad) + 1)])

    def test_pointer_declarations_unary_pointer_operators_and_casts(self):
        source = ("const uint16_t * const data = (const uint16_t *)ptr;\n"
                  "uint16_t * fn(uint16_t * const p);\n"
                  "*out = *p;\nq    = &value;\n"
                  "return (uint16_t)-x + *p * data[0] + (mask & *q);\n")
        self.assertEqual(self.operator_results(source), ((4, 1, 0), []))

    def test_function_pointer_alias_in_pointer_declarations(self):
        source = ("typedef int (*callback)(int);\ncallback *       p;\ncallback * const q = p;\n"
                  "return (*p)(1) * value;\n")
        self.assertEqual(self.operator_results(source), ((1, 0, 0), []))

    def test_macro_parameters_do_not_end_an_operand(self):
        source = ("#define NEG(x) -x\n#define POS(x) + x\n"
                  "#define TIMES(x) (x) * 2\n#define VALUE (x) - 2\n")
        self.assertEqual(self.operator_results(source), ((2, 2, 0), [("BARR-C 3.1.d", 2, 16)]))

    def test_operators_ignore_literals_exponents_comments_and_compound_assignments(self):
        source = ('/* x+y ?x:y; ++ x; */\nlog("x-y<=z ? 1:0", \'+\');\n'
                  'a       += 1.0e-3f;\nb       >>= 2U;\np->bits &= 0x1EU;\n'
                  'return -1.0e+2 + +v;\n')
        self.assertEqual(self.operator_results(source), ((1, 2, 0), []))

    def declaration_results(self, source):
        counts, hits = self.inspect(source)
        return (counts.get("3.2.a", 0), counts.get("3.2.b", 0)), hits

    def test_variable_names_and_initializers_share_separate_columns(self):
        source = ("int *       p    = &x;\n"
                  "int * const q[2] = { &x, &y };\n"
                  "long        longer_name;\n")
        self.assertEqual(self.declaration_results(source), ((3, 0), []))
        for changed in (source.replace("*       p", "*      p"), source.replace("p    =", "p   ="),
                        source.replace("p    =", "p     ="), source.replace("       p    =", " p =")):
            counts, hits = self.declaration_results(changed)
            self.assertEqual(counts, (3, 0))
            self.assertEqual([(k, line) for k, line, _ in hits], [("BARR-C 3.2.a", 1)])
        for changed, key in ((source.replace("int * ", "int* ", 1), "3.1.e"),
                             (source.replace("= &x", "=  &x"), "3.1.b"),
                             (source.replace("p    =", "p="), "3.1.b")):
            self.assertIn(key, [k.split()[-1] for k, _, _ in self.inspect(changed)[1]])

    def test_struct_and_union_members_are_separate_from_variables(self):
        source = ("typedef struct\n{\n    int  a[3];\n    long b;\n} state_t;\n"
                  "union data {\n    char *  label;\n    state_t state;\n};\n"
                  "extern int        x;\nextern union data y;\n")
        self.assertEqual(self.declaration_results(source), ((2, 4), []))
        self.assertEqual(self.declaration_results(source.replace("  a", " a").replace("  label", " label")),
                         ((2, 4), [("BARR-C 3.2.b", 3, 9), ("BARR-C 3.2.b", 7, 12)]))

    def test_declarations_end_at_non_declarations_and_multiline_rows(self):
        for barrier in ("\n", "/* break */\n", "int x; /* comment */\n", "typedef int alias;\n",
                        "int x,\n    y;\n", "int x\n    = 2;\n", "void f(void);\n",
                        "x = 1;\n", "    char x;\n", "int x; int y;\n", "#define X 1\n"):
            with self.subTest(barrier=barrier):
                self.assertEqual(self.declaration_results("int x;\n" + barrier + "long y;\n"),
                                 ((0, 0), []))

    def test_declaration_alignment_splits_before_overflow(self):
        # int + two spaces + x + " = " + 70 digits + ';' occupies 80 columns.
        exact = "int  x = " + "1" * 70 + ";\nlong y = 2;\n"
        self.assertEqual(self.declaration_results(exact), ((2, 0), []))
        for extra in ("long y = 2;\nint  z = 3;\n", "int yy = 2;\nint z  = 3;\n"):
            source = "int x = " + "1" * 71 + ";\n" + extra
            self.assertEqual(self.declaration_results(source), ((2, 0), []))

    def assignment_results(self, source):
        counts, hits = self.inspect(source)
        return (counts.get("3.1.b", 0), counts.get("3.2.c", 0)), hits

    def test_assignment_spelling(self):
        for op in ("=", "+=", "-=", "*=", "/=", "%=", "<<=", ">>=", "&=", "|=", "^="):
            with self.subTest(operator=op):
                self.assertEqual(self.assignment_results(f"    x {op} y;\n"), ((1, 0), []))
                for left, right in (("", " "), (" ", ""), ("  ", " "), (" ", "  "), ("\t", " ")):
                    self.assertEqual(self.assignment_results(f"x{left}{op}{right}y;"),
                                     ((1, 0), [("BARR-C 3.1.b", 1, 2 + len(left))]))
        self.assertEqual(self.assignment_results(
            'if ((a != b) && (c == d) && (e >= f) && (g <= h)) {}\n'
            '/* x=0; y+=1; */\nlog("a=b", \'=\');\n'), ((0, 0), []))
        self.assertEqual(self.assignment_results(
            "int n  = 1;\nfor (i= 0; i < n; i += 2) {}\n"),
            ((3, 0), [("BARR-C 3.1.b", 1, 8), ("BARR-C 3.1.b", 2, 7)]))

    def test_assignment_alignment_on_first_column_of_operator(self):
        rows = ["*cursor", "p->longer.x", "arr[i + 1]", "x"]
        ops = ["=", "<<=", "+=", "&="]
        width = max(map(len, rows))
        block = "".join(f"    {lhs:<{width}} {op} val;\n" for lhs, op in zip(rows, ops))
        self.assertEqual(self.assignment_results(block), ((4, 4), []))
        unaligned = block.replace("x" + " " * width + "&=", "x &=")
        self.assertEqual(self.assignment_results(unaligned),
                         ((4, 4), [("BARR-C 3.2.c", 4, 7)]))
        self.assertEqual(self.assignment_results(block.replace("<<= val", "<<=  val")),
                         ((4, 4), [("BARR-C 3.1.b", 2, width + 6)]))
        self.assertEqual(self.assignment_results("x     = a;\nlong  = b;\n"),
                         ((2, 2), [("BARR-C 3.2.c", 1, 7), ("BARR-C 3.2.c", 2, 7)]))

    def test_assignment_alignment_boundaries_and_line_breaks(self):
        for separator in ("\n", "/* separator */\n", "int field = 2;\n", "reset();\n",
                          "z =\n    call();\n", "z\n    = call();\n", "z = a; /* note */\n",
                          "    z = 1;\n", "int\n    z = a;\n"):
            with self.subTest(separator=separator):
                counts, hits = self.assignment_results("x = y;\n" + separator + "longer = z;\n")
                self.assertEqual((counts[1], hits), (0, []))
        self.assertEqual(self.assignment_results(
            "value\n    =  function(\n        arg);\n"), ((1, 0), [("BARR-C 3.1.b", 2, 5)]))
        for label in ("case 1:", "default:"):
            counts, hits = self.assignment_results(label + "\n    x = 1;\n    longer = 2;\n")
            self.assertEqual((counts, hits), ((2, 2), [("BARR-C 3.2.c", 2, 7)]))

    def test_assignment_alignment_split_before_overflow(self):
        # Seven columns on the left plus " = ", 69 characters and ";" fit exactly.
        exact = "x       = " + "a" * 69 + ";\nlonglhs = y;\n"
        self.assertEqual(self.assignment_results(exact), ((2, 2), []))
        # A wider left side would overflow the preceding row; restart at longlhs.
        split = "x = " + "a" * 70 + ";\nlonglhs = y;\nz       = 1;\n"
        self.assertEqual(self.assignment_results(split), ((3, 2), []))
        self.assertEqual(self.assignment_results(split.replace("z       =", "z =")),
                         ((3, 2), [("BARR-C 3.2.c", 3, 3)]))
        # A longer right side can force the same split in the other direction.
        self.assertEqual(self.assignment_results("longlhs = y;\nx  = " + "a" * 70 + ";\nyz = 1;\n"),
                         ((3, 2), []))


if __name__ == "__main__":
    unittest.main()
