// Kippy grammar (Sketch D): left-all layout partition + mask-50 factoring.
// Tree-sitter, no external scanner, no declared conflicts.
//
// Newlines are tokens. A rule whose right edge can absorb a newline gap has a
// hidden `_g_` twin that ends in that gap; the plain rule never does, so where a
// statement ends is decided without GLR. Item lists are left-recursive, which
// keeps incremental re-parsing fast: do not turn them back into repeat().
//
// Values: `name [: Type] = expr` (no let). `^x = e` updates a binding; `@`
// resolves methods. A block's result is its final expression unless followed
// by `;` (decided by the CST consumer).

const RESERVED = [
  "pub", "rec", "law", "if", "then", "else", "case", "module", "fn", "or",
  "and", "not", "mod", "xor", "as", "in", "self", "Self", "while", "return", "is",
];
// Declaration words that stay usable as value names.
const CONTEXTUAL = [
  "use", "record", "choice", "shape", "impl", "alias", "distinct",
  "tag", "intrinsic", "derive", "test", "type",
];
const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "&=", "|=", "<<=", ">>="];

// --- numeric and text building blocks ---
// Digit runs may contain underscores but not start or end with one.
const digits = (c) => `${c}(?:[${c.slice(1, -1)}_]*${c})?`;
const DEC = digits("[0-9]"), HEX = digits("[0-9a-fA-F]"), OCT = digits("[0-7]"), BIN = digits("[01]");
const INT_SUFFIX = "(?:U8|U16|U32|U64|I8|I16|I32|I64)?";
const FLOAT_SUFFIX = "(?:F32|F64)";
const EXPONENT = `(?:[eE][+-]?${DEC})`;
const DEC_POINT = `${DEC}\\.${DEC}`; // `1.5` only: no `1.` (would eat `1..<n`), no `.5`
const ESCAPE_BODY = `(?:[ntrbfv0'"{}\\\\]|x[0-9A-Fa-f]{2}|u\\([0-9A-Fa-f]{1,8}\\))`; // `\u(1F600)`

// --- layout ---
const nl = $ => repeat($._newline); // optional newlines
const g = $ => $._gap; // a required newline gap at a right edge
const GAP = (name) => "_g_" + name;
const ref = ($, name, gap) => $[gap ? GAP(name) : name];
// These end at a delimiter, name or type: their gap twin is just `rule gap`,
// so it needs no alias back to the visible kind.
const LEAVES = new Set([
  "module_declaration", "use_statement", "type_declaration", "implementation_declaration",
  "derive_declaration", "test_declaration", "associated_type", "implementation_type",
  "case_expression", "is_expression",
]);
const as = ($, name, gap) =>
  !gap ? $[name] : LEAVES.has(name) ? $[GAP(name)] : alias($[GAP(name)], $[name]);
const leaf = (name) => ({ [GAP(name)]: $ => seq($[name], g($)) });
const twins = (name, f) => ({ [name]: $ => f($, false), [GAP(name)]: $ => f($, true) });
const E = ($, gap) => ref($, "expression", gap);
// `x\n  .f`: a line-leading operator, newlines included in one token.
const continued = (op, word = false) => alias(token(new RegExp(
  "(?:\\r?\\n[ \\t]*)+" + op.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
  (word ? "(?:[ \\t]+|\\r?\\n)" : ""),
)), op);
const opToken = (op, word) => choice(op, continued(op, word));

// --- lists ---
const sep1 = ($, rule, sep = ",") => seq(rule, repeat(seq(sep, nl($), rule)));
const collection = ($, open, close, item) =>
  seq(open, nl($), optional(seq(sep1($, item), optional(","), nl($))), close);
// `close` is a `_nl_*` rule: newlines, then the delimiter.
const nonempty = ($, open, close, item) => seq(open, nl($), sep1($, item), optional(","), close);
const delimited = ($, open, close, items) => seq(open, nl($), optional($[items]), close);
const semis = $ => seq(";", nl($));
const members = $ => seq(choice(";", ","), nl($));
const commas = $ => seq(",", nl($));
// Left-recursive item list. Only the last item may end in a gap, unless the
// gap itself separates items (`gapSeparates`: statements and members).
const list = (name, item, sep, gapSeparates) => {
  const prefix = name + "_speed_prefix";
  const unit = $ =>
    gapSeparates ? choice(seq(item($, false), sep($)), item($, true)) : seq(item($, false), sep($));
  const last = $ => gapSeparates ? item($, false) : choice(item($, false), item($, true));
  return {
    [prefix]: $ => choice(unit($), seq($[prefix], unit($))),
    [name]: $ => choice(last($), seq($[prefix], optional(last($)))),
  };
};
// `(a, b, ...)` in types and patterns: two or more elements, factored tail.
const tuple = (name, item) => {
  const tail = "_" + name + "_tail", prefix = tail + "_speed_prefix";
  const one = $ => field("element", $[item]);
  return {
    [name]: $ => seq("(", nl($), one($), ",", nl($), $[tail], ")"),
    [tail]: $ => choice(seq(one($), nl($)), seq($[prefix], optional(seq(one($), nl($))))),
    [prefix]: $ => choice(seq(one($), ",", nl($)), seq($[prefix], one($), ",", nl($))),
  };
};

// --- small shapes ---
const vis = () => field("visibility", optional("pub"));
const rec = () => field("modifier", optional("rec"));
const tparams = $ => optional(field("type_params", $.type_parameter_list));
const associated = $ => optional(seq(token.immediate("::"), field("associated", $.identifier)));
const attrs = $ => repeat(seq(field("attribute", $.attribute), nl($)));
const typed = ($, name, rule) => seq(":", nl($), field(name, rule)); // `: T`
const assigned = ($, name, rule) => seq("=", nl($), field(name, rule)); // `= e`
// `= e` that may be absent; a gap twin ends in the gap or the gap-ending value.
const optAssigned = ($, name, gap) =>
  gap ? choice(g($), assigned($, name, $._g_expression)) : optional(assigned($, name, $.expression));
const binary = ($, lhs, op, rhs) => seq(field("lhs", lhs), field("op", op), nl($), field("rhs", rhs));
const updateOf = ($, value) => seq(
  optional($._attributes), "^", field("target", $._postfix_level),
  field("op", choice(...ASSIGN_OPS)), nl($), field("value", value),
);
const lambdaOf = ($, body) => prec.right(seq(
  field("params", $.bar_parameters), optional(seq($._return_annotation, "=>")), nl($), field("body", body),
));
const ifHead = $ => seq($._if_nl, field("condition", $._pipe_level), $._then_nl);
const elsePart = $ => seq(opToken("else", true), nl($));
const lawSignature = ($, gap) => seq(
  "law", field("name", $.identifier), tparams($), field("params", $.law_parameters),
  $._arrow_nl, field("body", E($, gap)),
);
// Operator levels, loosest to tightest; every level and node has a gap twin.
const level = (lvl, node, lower, ops, assoc = true, visible = "binary_expression") => ({
  ...twins(node, ($, b) =>
    binary($, $[assoc ? lvl : lower], ops.length > 1 ? choice(...ops) : ops[0], ref($, lower, b))),
  ...twins(lvl, ($, b) => choice(
    node === visible && !b ? $[node] : alias(ref($, node, b), $[visible]), ref($, lower, b),
  )),
});
const MODULE_ITEMS = [
  "use_statement", "binding", "function_declaration", "type_declaration",
  "implementation_declaration", "law_declaration", "derive_declaration", "test_declaration",
];
const STATEMENTS = [
  "local_binding", "update_statement", "loop_statement", "expect_statement", "local_function",
];

module.exports = grammar({
  name: "kippy",
  word: $ => $.identifier,
  // Field names reserve nothing (`a.if`); the resolver rejects a reserved pun.
  reserved: {global: () => [...RESERVED, "__", "_"], field: () => []},
  extras: $ => [/[ \t\f]+/, $.doc_comment, $.line_comment, $.block_comment],
  conflicts: () => [],
  supertypes: $ => [$.expression, $.type_constructor],

  rules: {
    // --- source structure ---
    source_file: $ => seq(nl($), optional(choice(
      $._module_items,
      seq($.module_declaration, optional(seq(semis($), optional($._module_items)))),
      seq($._g_module_declaration, optional($._module_items)),
    ))),
    // A run of blank lines is one token, so long gaps stay cheap.
    _newline: () => /\r?\n(?:[ \t\f]*\r?\n)*/,
    _gap: $ => repeat1($._newline),
    ...list("_module_items", ($, b) => as($, "module_item", b), semis, true),
    module_declaration: $ => seq("module", field("name", $.path)),
    ...leaf("module_declaration"),
    ...twins("module_item", ($, b) => seq(attrs($), choice(...MODULE_ITEMS.map((n) => as($, n, b))))),

    // `use ui { core { Ui }, layout as l }`; `pub use` re-exports
    use_statement: $ => seq(
      vis(), "use", field("module", $.path),
      optional(seq("as", field("alias", $.identifier))), optional(field("imports", $.import_set)),
    ),
    ...leaf("use_statement"),
    import_set: $ => collection($, "{", "}", $.import_item),
    import_item: $ => seq(
      field("name", $.identifier),
      optional(seq("as", field("alias", $.identifier))), optional(field("imports", $.import_set)),
    ),

    // --- declarations ---
    // An uninitialized binding requires #extern or #lang (resolver).
    ...twins("binding", ($, b) => seq(
      vis(), rec(),
      field("name", choice($.identifier, alias(choice(...CONTEXTUAL), $.identifier))),
      associated($), tparams($),
      choice(
        b ? seq(typed($, "type", $.type_expression), g($)) : typed($, "type", $.type_expression),
        seq(optional(typed($, "type", $.type_expression)), assigned($, "value", E($, b))),
      ),
    )),
    // A bodyless signature is valid only in a shape or with an attribute (resolver).
    ...twins("function_declaration", ($, b) => seq(
      vis(), rec(), "fn", field("name", $.identifier), associated($), tparams($),
      field("params", $.lambda_parameters), optional($._return_annotation),
      b ? choice(g($), $._g__function_body) : optional($._function_body),
    )),
    _return_annotation: $ =>
      seq(field("arrow", choice("->", "->!")), nl($), field("return_type", $.type_expression)),
    ...twins("_function_body", ($, b) => choice(
      b ? seq(field("body", $.block_expression), g($)) : field("body", $.block_expression),
      assigned($, "body", E($, b)),
    )),

    type_declaration: $ => seq(vis(), field("constructor", $.type_constructor)),
    ...leaf("type_declaration"),
    type_constructor: $ => choice(
      $.alias_constructor, $.distinct_constructor, $.tag_constructor, $.intrinsic_constructor,
      $.record_constructor, $.choice_constructor, $.shape_constructor,
    ),
    _type_decl_name: $ => seq(field("name", $.identifier), tparams($)),
    alias_constructor: $ => seq("alias", $._type_decl_name, assigned($, "body", $.type_expression)),
    distinct_constructor: $ => seq("distinct", $._type_decl_name, assigned($, "body", $.type_expression)),
    tag_constructor: $ => seq("tag", $._type_decl_name),
    intrinsic_constructor: $ => seq("intrinsic", $._type_decl_name),
    record_constructor: $ => seq("record", $._type_decl_name, field("body", $.record_type)),
    choice_constructor: $ =>
      seq("choice", $._type_decl_name, field("body", collection($, "{", "}", $.choice_variant))),
    choice_variant: $ => seq(
      attrs($), field("name", $.identifier),
      optional(choice(
        nonempty($, "(", $._nl_rparen, field("payload", $.type_expression)),
        field("payload", $.record_type),
      )),
    ),

    // --- shapes ---
    shape_constructor: $ => seq(
      "shape", $._type_decl_name,
      optional(typed($, "parents", $.constraint_sum)), field("members", $.shape_body),
    ),
    shape_body: $ => delimited($, "{", "}", "_shape_items"),
    ...list("_shape_items", ($, b) => as($, "shape_member", b), members, true),
    ...twins("shape_member", ($, b) =>
      choice(...["shape_method", "shape_value", "associated_type", "shape_law"].map((n) => as($, n, b)))),
    ...twins("shape_method", ($, b) => seq(
      attrs($), "fn", field("name", $.identifier), tparams($),
      field("params", $.lambda_parameters), $._return_annotation,
      b ? choice(g($), $._g__function_body) : optional($._function_body),
    )),
    ...twins("shape_value", ($, b) => seq(
      attrs($), field("name", choice($.identifier, alias("type", $.identifier))), tparams($),
      typed($, "type_ann", $.type_expression), optAssigned($, "default", b),
    )),
    shape_law: $ => seq(attrs($), $._law_signature, optional(assigned($, "default", $.expression))),
    _g_shape_law: $ => seq(attrs($), choice(
      $._g__law_signature, seq($._law_signature, assigned($, "default", $._g_expression)),
    )),
    // `type Output`, `type Item : Eq`, `type Output = Self`
    associated_type: $ => seq(
      attrs($), "type", field("name", $.identifier),
      optional(typed($, "bounds", $.constraint_sum)),
      optional(assigned($, "default", $.type_expression)),
    ),
    ...leaf("associated_type"),

    // --- impls: `impl List[T: Eq]: Eq { ... }`; no shape means inherent ---
    implementation_declaration: $ => seq(
      vis(), "impl", field("name", $.identifier), tparams($),
      optional(typed($, "shape", $.path_or_applied)), field("body", $.implementation_body),
    ),
    ...leaf("implementation_declaration"),
    implementation_body: $ => delimited($, "{", "}", "_impl_items"),
    ...list("_impl_items", ($, b) => as($, "implementation_member", b), members, true),
    ...twins("implementation_member", ($, b) => choice(...[
      "implementation_method", "implementation_value", "implementation_type", "implementation_law",
    ].map((n) => as($, n, b)))),
    ...twins("implementation_method", ($, b) => seq(attrs($), as($, "function_declaration", b))),
    ...twins("implementation_value", ($, b) => seq(attrs($), as($, "binding", b))),
    implementation_type: $ =>
      seq(attrs($), "type", field("name", $.identifier), assigned($, "type", $.type_expression)),
    ...leaf("implementation_type"),
    ...twins("implementation_law", ($, b) =>
      seq(attrs($), "law", field("name", $.identifier), assigned($, "proof", E($, b)))),

    // --- laws: proof required at top level, optional for shape obligations (resolver) ---
    law_declaration: $ =>
      seq(vis(), $._law_signature, optional(assigned($, "proof", $.expression))),
    _g_law_declaration: $ => seq(vis(), choice(
      seq($._law_signature, assigned($, "proof", $._g_expression)), $._g__law_signature,
    )),
    ...twins("_law_signature", lawSignature),
    law_parameters: $ => collection($, "(", ")", field("param", $.law_parameter)),
    law_parameter: $ => seq(field("name", $.identifier), typed($, "type_ann", $.type_expression)),

    // `[T, U: Eq, T::Item: Ord]`: parameters and projection bounds in one list.
    // An associated type is fixed through the shape output: `T: Iterator -> Int`.
    type_parameter_list: $ =>
      nonempty($, "[", $._nl_rsquare, choice($.type_parameter, $.projection_constraint)),
    type_parameter: $ =>
      seq(field("name", $.identifier), optional(typed($, "constraint", $.constraint_sum))),
    projection_constraint: $ => seq(
      field("subject", choice(alias($._qualified_path, $.path), $.projection_type)),
      typed($, "constraint", $.constraint_sum),
    ),
    // `derive UserId : Eq + Ord + Hash`
    derive_declaration: $ => seq(
      "derive", tparams($), field("type", $._concrete_type_head), typed($, "shape", $.constraint_sum),
    ),
    ...leaf("derive_declaration"),

    // --- attributes ---
    // A `(` right after the path is always its argument list.
    attribute: $ =>
      prec.right(seq("#", field("path", $.path), optional(field("args", $.attribute_arguments)))),
    attribute_arguments: $ => delimited($, "(", ")", "_attribute_items"),
    ...list("_attribute_items", ($, b) => as($, "attribute_argument", b), commas, false),
    ...twins("attribute_argument", ($, b) =>
      choice(E($, b), seq(field("name", $.identifier), assigned($, "value", E($, b))))),
    // shared prefix, so attributes on a loop and on a binding never conflict
    _attributes: $ => repeat1(seq(field("attribute", $.attribute), nl($))),

    // --- tests ---
    test_declaration: $ => seq("test", field("name", $.static_text), field("body", $.test_body)),
    ...leaf("test_declaration"),
    test_body: $ => delimited($, "{", "}", "_block_items"),
    // valid in any statement position; the resolver rejects it outside tests
    ...twins("expect_statement", ($, b) => seq("expect", nl($), field("value", E($, b)))),

    // --- statements ---
    block_expression: $ => delimited($, "{", "}", "_block_items"),
    ...list("_block_items", ($, b) => field("item", ref($, "_statement", b)), semis, true),
    ...twins("_statement", ($, b) => choice(ref($, "_nonexpression_statement", b), E($, b))),
    ...twins("_nonexpression_statement", ($, b) => choice(...STATEMENTS.map((n) => as($, n, b)))),
    // Cover grammar: the target parses as an expression; the resolver checks it
    // is an irrefutable pattern (`(a, b) = p`, `User { name, .. } = u`).
    ...twins("local_binding", ($, b) => seq(
      optional($._attributes), rec(), field("target", $._postfix_level),
      optional(typed($, "type_ann", $.type_expression)), "=", nl($), field("value", E($, b)),
    )),
    ...twins("local_function", ($, b) => seq(optional($._attributes), as($, "function_declaration", b))),
    // `^total += x`, `^xs[i] = v`: a successive value, not shared mutable storage
    ...twins("update_statement", ($, b) => choice(ref($, "_closed_update", b), ref($, "_open_update", b))),
    ...twins("_closed_update", ($, b) => updateOf($, ref($, "_closed_expression", b))),
    ...twins("_open_update", ($, b) => updateOf($, ref($, "_open_expression", b))),
    // `x in xs => body`, `x in xs while c => body`, `while c => body`.
    // Loops are `()`; `#shrinking(m)` names the termination measure.
    ...twins("loop_statement", ($, b) => seq(
      optional($._attributes),
      choice(
        seq(
          field("pattern", $._postfix_level), $._in_nl, field("iterable", $._pipe_level),
          optional(seq($._while_nl, field("condition", $._pipe_level))),
        ),
        seq($._while_nl, field("condition", $._pipe_level)),
      ),
      $._arrow_nl, field("body", ref($, "_statement", b)),
    )),

    // --- expressions ---
    // Dangling else is settled by the grammar: `else` may only follow a closed
    // branch (one whose right edge is not an else-less `if`), so it belongs to
    // the innermost `if`. Without `else` the then-branch must be `()`.
    ...twins("expression", ($, b) => choice(ref($, "_closed_expression", b), ref($, "_open_expression", b))),
    ...twins("_closed_expression", ($, b) => choice(
      alias(ref($, "_matched_if", b), $.if_expression),
      alias(ref($, "_matched_return", b), $.return_expression),
      alias(ref($, "_matched_lambda", b), $.lambda_expression),
      ref($, "_pipe_level", b),
    )),
    ...twins("_open_expression", ($, b) => choice(
      alias(ref($, "_unmatched_if", b), $.if_expression),
      alias(ref($, "_unmatched_return", b), $.return_expression),
      alias(ref($, "_unmatched_lambda", b), $.lambda_expression),
    )),
    if_expression: $ => $._unmatched_if,
    ...twins("_matched_if", ($, b) => seq(
      ifHead($), field("then_value", choice($._closed_branch, $._g__closed_branch)),
      elsePart($), field("else_value", ref($, "_closed_branch", b)),
    )),
    ...twins("_unmatched_if", ($, b) => choice(
      seq(ifHead($), field("then_value", ref($, "_branch", b))),
      seq(
        ifHead($), field("then_value", choice($._closed_branch, $._g__closed_branch)),
        elsePart($), field("else_value", ref($, "_open_branch", b)),
      ),
    )),
    ...twins("_branch", ($, b) => choice(ref($, "_closed_branch", b), ref($, "_open_branch", b))),
    ...twins("_closed_branch", ($, b) =>
      choice(ref($, "_closed_expression", b), alias(ref($, "_closed_update", b), $.update_statement))),
    ...twins("_open_branch", ($, b) =>
      choice(ref($, "_open_expression", b), alias(ref($, "_open_update", b), $.update_statement))),
    // leaves the innermost `fn`; no value means `()`
    return_expression: $ => $._matched_return,
    ...twins("_matched_return", ($, b) => choice(
      b ? seq("return", g($)) : "return",
      seq("return", field("value", ref($, "_closed_expression", b))),
    )),
    ...twins("_unmatched_return", ($, b) => seq("return", field("value", ref($, "_open_expression", b)))),
    lambda_expression: $ => $._matched_lambda,
    ...twins("_matched_lambda", ($, b) => lambdaOf($, ref($, "_closed_expression", b))),
    ...twins("_unmatched_lambda", ($, b) => lambdaOf($, ref($, "_open_expression", b))),

    // Postfix at pipe level: `xs |> f(__) case { ... } |> g(__)`.
    // Operator subjects need parens: `(a + b) case { ... }`.
    case_expression: $ => seq(
      field("subject", choice($._case_subject, $._g__case_subject)),
      opToken("case", true), nl($), field("body", $._case_arms),
    ),
    ...leaf("case_expression"),
    ...twins("_case_subject", ($, b) => choice(
      alias(ref($, "pipe_binary", b), $.binary_expression),
      ref($, "case_expression", b), ref($, "_postfix_level", b),
    )),
    _case_arms: $ => delimited($, "{", "}", "_match_items"),
    ...list("_match_items", ($, b) => as($, "match_arm", b), commas, false),
    // `else =>` is deliberate incompleteness, not `_ =>`: the totality checker
    // names the variants it covers. A guard belongs to the whole arm.
    ...twins("match_arm", ($, b) => seq(
      choice(
        seq(field("pattern", $._pattern), optional(seq($._if_nl, field("guard", $.expression)))),
        "else",
      ),
      $._arrow_nl, field("value", E($, b)),
    )),

    // --- operator ladder; levels are hidden ---
    ...twins("_pipe_level", ($, b) => choice(
      alias(ref($, "pipe_binary", b), $.binary_expression),
      as($, "case_expression", b), ref($, "_or_level", b),
    )),
    ...twins("pipe_binary", ($, b) => seq(
      choice(
        seq(field("lhs", $._pipe_level), field("op", opToken("|>"))),
        seq(field("lhs", $._g__pipe_level), field("op", continued("|>"))),
      ),
      nl($), field("rhs", ref($, "_or_level", b)),
    )),
    ...level("_or_level", "or_binary", "_and_level", ["or"]),
    ...level("_and_level", "and_binary", "_compare_level", ["and"]),
    // non-associative: `a < b < c` does not parse
    ...twins("_compare_level", ($, b) => choice(
      alias(ref($, "compare_binary", b), $.binary_expression),
      as($, "is_expression", b), ref($, "_range_level", b),
    )),
    ...twins("compare_binary", ($, b) =>
      binary($, $._range_level, choice("==", "!=", "<", ">", "<=", ">="), ref($, "_range_level", b))),
    // `stack is [..rest, top]`: its names scope over the rest of an `and`
    // chain, the `then` branch, or a loop body
    is_expression: $ =>
      seq(field("value", $._range_level), "is", nl($), field("pattern", $._pattern)),
    ...leaf("is_expression"),
    // `a..<b`, `a..=b`: non-associative, both ends required
    ...level("_range_level", "range_expression", "_bit_level", ["..<", "..="], false, "range_expression"),
    // tighter than comparison: `a & m == 0` is `(a & m) == 0`; mixing needs parens (resolver)
    ...level("_bit_level", "bit_binary", "_add_level", ["&", "|", "xor", "<<", ">>"]),
    ...level("_add_level", "add_binary", "_mul_level", ["+", "-"]),
    ...level("_mul_level", "mul_binary", "_unary_level", ["*", "/", "mod"]),
    // `not a == b` is `(not a) == b`
    ...twins("_unary_level", ($, b) => choice(as($, "unary_expression", b), ref($, "_postfix_level", b))),
    ...twins("unary_expression", ($, b) =>
      seq(field("op", choice("-", "not", "~")), nl($), field("operand", ref($, "_unary_level", b)))),

    // --- postfix chain ---
    // Suffixes stay flat. A newline can precede only `.` and `@`; after a
    // consumed gap they need the compound token (plain `.` starts a statement).
    _postfix_level: $ => choice($._primary, $.postfix_expression),
    postfix_expression: $ => $._chain,
    _same_suffix: $ => choice(
      $.record_body, $.call_suffix, $.index_suffix, $.field_suffix,
      $.tuple_index_suffix, $.try_suffix, $.method_suffix,
    ),
    field_suffix: $ => seq(opToken("."), field("field", $.field_name)),
    _continued_field: $ => seq(continued("."), field("field", $.field_name)),
    // `t.0.1`
    tuple_index_suffix: $ => seq(opToken("."), field("index", $.tuple_index)),
    _continued_tuple_index: $ => seq(continued("."), field("index", $.tuple_index)),
    tuple_index: () => token.immediate(/0|[1-9][0-9]*/),
    // `x@len()`; `x@Shape::method` picks between two shapes' methods
    method_suffix: $ => seq(opToken("@"), field("method", $.path)),
    _continued_method: $ => seq(continued("@"), field("method", $.path)),
    _continuation_suffix: $ => choice(
      alias($._continued_field, $.field_suffix),
      alias($._continued_tuple_index, $.tuple_index_suffix),
      alias($._continued_method, $.method_suffix),
    ),
    _base_gap: $ => seq($._primary, g($)),
    _chain: $ => choice(
      seq(field("base", $._primary), $._same_suffix),
      seq(field("base", $._base_gap), $._continuation_suffix),
      seq($._chain, $._same_suffix),
      seq($._chain_gap, $._continuation_suffix),
    ),
    _chain_gap: $ => seq($._chain, g($)),
    _g__postfix_level: $ => choice($._base_gap, alias($._chain_gap, $.postfix_expression)),
    try_suffix: () => "?",
    call_suffix: $ => delimited($, "(", ")", "_call_items"),
    ...list("_call_items", ($, b) =>
      field("arg", choice(E($, b), as($, "inout_argument", b))), commas, false),
    // `f(^cache, 1)`
    ...twins("inout_argument", ($, b) => seq("^", field("target", ref($, "_postfix_level", b)))),
    // type application (`id[Int](x)`) or indexing (`xs[i]`); the resolver decides
    index_suffix: $ => seq("[", nl($), $._index_items, "]"),
    ...list("_index_items", ($, b) => field("index", E($, b)), commas, false),
    field_name: $ => reserved("field", $.identifier),

    // --- primary ---
    _primary: $ => choice(
      $.block_expression, $._literal, $.path, $.placeholder, $.pipe_hole,
      $.wildcard, // binding target or `_ { ... }` only
      $.unit, $.list_expression, $.map_expression, $.tuple_expression,
      $.parenthesized_expression, $.inferred_field,
    ),
    // `bind(m, .level)`: a field whose record type the checker infers
    inferred_field: $ => seq(".", field("field", $.field_name)),
    unit: $ => seq("(", $._nl_rparen),
    parenthesized_expression: $ =>
      seq("(", nl($), field("value", choice($.expression, $._g_expression)), ")"),
    tuple_expression: $ =>
      seq("(", nl($), field("element", $.expression), ",", nl($), $._tuple_items, ")"),
    ...list("_tuple_items", ($, b) => field("element", E($, b)), commas, false),
    list_expression: $ => delimited($, "[", "]", "_list_items"),
    ...list("_list_items", ($, b) => choice(E($, b), as($, "spread_element", b)), commas, false),
    // `..base` in lists and record bodies; a bare `..` only in binding targets.
    spread_element: $ => seq("..", optional(field("base", $.expression))),
    _g_spread_element: $ => choice(seq("..", g($)), seq("..", field("base", $._g_expression))),
    map_expression: $ => delimited($, "#[", "]", "_map_items"),
    ...list("_map_items", ($, b) => as($, "map_entry", b), commas, false),
    ...twins("map_entry", ($, b) => seq(field("key", $.expression), $._arrow_nl, field("value", E($, b)))),
    // A suffix only; a bare `{` is a block. Type base: construction; `_` base:
    // the expected type; value base: update, where `count += 1` is allowed.
    record_body: $ => delimited($, "{", "}", "_record_items"),
    ...list("_record_items", ($, b) => as($, "record_field", b), commas, false),
    ...twins("record_field", ($, b) => choice(
      seq(field("name", $.field_name), field("op", choice(...ASSIGN_OPS)), nl($), field("value", E($, b))),
      b ? seq(field("name", $.field_name), g($)) : field("name", $.field_name), // pun: `{ x }`
      as($, "spread_element", b),
    )),

    // --- functions ---
    // Parameters may be any irrefutable pattern; in `|...|` lambdas an
    // or-pattern needs parens, since `|` closes the list.
    lambda_parameters: $ => collection($, "(", ")", field("param", $.lambda_parameter)),
    lambda_parameter: $ => seq(
      optional(field("inout", alias("^", $.inout))), field("pattern", $._pattern),
      optional(typed($, "type_ann", $.type_expression)),
    ),
    bar_parameters: $ => choice(
      "||", seq("|", nl($), sep1($, field("param", $.bar_parameter)), optional(","), nl($), "|"),
    ),
    bar_parameter: $ => seq(
      optional(field("inout", alias("^", $.inout))), field("pattern", $._as_level),
      optional(typed($, "type_ann", $.type_expression)),
    ),

    // --- patterns ---
    _pattern: $ => choice($.or_pattern, $._as_level),
    _as_level: $ => choice($.as_pattern, $._atomic_pattern),
    or_pattern: $ => seq(
      field("alternative", $._as_level), repeat1(seq("|", nl($), field("alternative", $._as_level))),
    ),
    as_pattern: $ => seq(field("pattern", $._atomic_pattern), "as", field("binding", $.identifier)),
    _atomic_pattern: $ => choice(
      $.range_pattern, $._pattern_literal, $.negative_literal, $.unit, $.wildcard,
      $.path_pattern, $.list_pattern, $.tuple_pattern, $.record_pattern, $.parenthesized_pattern,
    ),
    // `Some(x)`, `Move { dx, dy }`, `User { name, .. }`, `x`
    path_pattern: $ => seq(
      field("constructor", $.path),
      optional(choice(
        seq(
          "(", nl($),
          choice(
            seq(sep1($, field("payload", $._pattern)), optional(seq(",", nl($), $.rest_pattern))),
            $.rest_pattern,
          ),
          $._nl_rparen,
        ),
        field("fields", $.record_pattern),
      )),
    ),
    // no interpolation in patterns
    _pattern_literal: $ => choice(
      $.percent_literal, $.int_literal, $.float_literal, $.char_literal, $.static_text, $.raw_text,
    ),
    negative_literal: $ =>
      seq("-", field("value", choice($.int_literal, $.float_literal, $.percent_literal))),
    // `'a'..='z'`, `0..<10`, `-5..=5`
    range_pattern: $ => seq(
      field("start", $._range_bound), field("op", choice("..<", "..=")), field("end", $._range_bound),
    ),
    _range_bound: $ => choice($.int_literal, $.negative_literal, $.char_literal),
    // `[first, ..mid, last]`: at most one rest, anywhere
    list_pattern: $ => seq(
      "[", nl($),
      optional(seq(
        choice(
          seq(
            sep1($, $._pattern),
            optional(seq(",", nl($), $.rest_pattern, repeat(seq(",", nl($), $._pattern)))),
          ),
          seq($.rest_pattern, repeat(seq(",", nl($), $._pattern))),
        ),
        nl($),
      )),
      "]",
    ),
    ...tuple("tuple_pattern", "_pattern"),
    parenthesized_pattern: $ => seq("(", nl($), field("value", $._pattern), $._nl_rparen),
    // nameless: the type comes from the scrutinee
    record_pattern: $ => seq(
      "{", nl($),
      optional(seq(
        choice(seq(sep1($, $.record_pattern_field), optional(seq(",", nl($), ".."))), ".."),
        nl($),
      )),
      "}",
    ),
    record_pattern_field: $ => choice(
      seq(field("name", $.field_name), "=", nl($), field("value", $._pattern)),
      field("name", $.field_name),
    ),
    rest_pattern: $ => seq("..", optional(field("binding", $.identifier))), // last only

    // --- types ---
    // `T::Output` is a plain path; the resolver makes it a projection when T is
    // a type parameter. projection_type disambiguates between several impls.
    type_expression: $ =>
      choice($.function_type, $.wildcard, $.projection_type, $._concrete_type_head),
    // `T@Mul::Output`, `T@std::ops::Mul::Output`, `T@Mul[F32]::Output`. Without
    // shape args the last segment is the member (resolver splits the path).
    projection_type: $ => seq(
      field("self", $.path_or_applied), "@",
      choice(
        seq(
          field("shape", $.path), field("args", $.type_argument_list),
          token.immediate("::"), field("name", $.identifier),
        ),
        field("member_path", alias($._qualified_path, $.path)),
      ),
    ),
    // a path with at least one `::` segment
    _qualified_path: $ => seq(
      field("head", $.identifier), repeat1(seq(token.immediate("::"), field("segment", $.identifier))),
    ),
    variadic_type: $ => seq("...", field("item", $.type_expression)), // parameters and type args only
    inout_type: $ => seq("^", field("type", $.type_expression)), // `fn(^Lru, Int) -> Int`
    // no record_type here: records are nominal
    _concrete_type_head: $ => choice($.path_or_applied, $.unit, $.tuple_type, $.parenthesized_type),
    path_or_applied: $ =>
      seq(field("constructor", $.path), optional(field("args", $.type_argument_list))),
    type_argument_list: $ =>
      nonempty($, "[", $._nl_rsquare, choice($.type_expression, $.variadic_type)),
    // `->` and `->!` stay distinct for the effect checker; the arrow is required.
    function_type: $ => seq(
      "fn",
      collection($, "(", ")", field("param", choice($.type_expression, $.variadic_type, $.inout_type))),
      field("arrow", choice("->", "->!")), nl($), field("result", $.type_expression),
    ),
    record_type: $ => delimited($, "{", "}", "_record_type_items"),
    ...list("_record_type_items", ($, b) => as($, "record_type_field", b), commas, false),
    // `count : Int = 0`: a field a literal may omit
    ...twins("record_type_field", ($, b) => seq(
      attrs($), field("name", $.field_name),
      typed($, "type_ann", $.type_expression), optAssigned($, "default", b),
    )),
    ...tuple("tuple_type", "type_expression"),
    parenthesized_type: $ => seq("(", nl($), field("value", $.type_expression), $._nl_rparen),

    // --- constraints ---
    // `T : Eq + Into[Int]`; also derive and shape parents
    constraint_sum: $ =>
      prec.left(sep1($, field("shape", choice($.path_or_applied, $.shape_output)), "+")),
    // `Add[T] -> O` binds the shape's associated type; tighter than `+`
    shape_output: $ => seq(
      field("shape", $.path_or_applied), $._thin_arrow_nl,
      choice(field("output", $._output_type), field("bindings", $.associated_bindings)),
    ),
    _output_type: $ => choice($.wildcard, $._concrete_type_head),
    // `(Item = Int, Key = Text)`
    associated_bindings: $ => nonempty($, "(", $._nl_rparen, $.associated_binding),
    associated_binding: $ => seq(field("name", $.identifier), assigned($, "type", $.type_expression)),

    // --- literals ---
    _literal: $ => choice(
      $.percent_literal, $.int_literal, $.float_literal, $.char_literal,
      $.text, $.multiline_text, $.raw_text,
    ),
    // `1.5%`, `1.5` and `1` share a prefix, so these three rules stay in this order.
    percent_literal: () => token(new RustRegex(`(?:${DEC_POINT}|${DEC})${EXPONENT}?%`)),
    // without a point, an exponent or suffix is required: `1e9`, `1F32`
    float_literal: () => token(new RustRegex(
      `(?:(?:${DEC_POINT}${EXPONENT}?|${DEC}${EXPONENT})${FLOAT_SUFFIX}?|${DEC}${FLOAT_SUFFIX})`,
    )),
    int_literal: () =>
      token(new RustRegex(`(?:0[bB]${BIN}|0[oO]${OCT}|0[xX]${HEX}|${DEC})${INT_SUFFIX}`)),
    char_literal: () => token(new RustRegex(`'(?:[^'\\\\\\r\\n]|\\\\${ESCAPE_BODY})'`)),

    // Text tokens are immediate: no comments or newlines inside. `{` starts an
    // interpolation (`"a {x}"`); `\{` is a literal brace. static_text has none.
    text: $ => seq(
      '"', repeat(choice($.text_content, $.escape_sequence, $.interpolation)), token.immediate('"'),
    ),
    text_content: () => token.immediate(prec(2, /[^"\\\r\n{]+/)),
    static_text: $ => seq(
      '"', repeat(choice(alias($.text_content, $.static_text_content), $.escape_sequence)),
      token.immediate('"'),
    ),
    // `"""` ends its line and the closing `"""` starts its own (resolver), which
    // also strips the closing indentation.
    multiline_text: $ => seq(
      alias(/"""[ \t]*/, '"""'),
      optional(seq(
        $._multiline_newline,
        repeat(choice($.multiline_content, $._multiline_newline, $.escape_sequence, $.interpolation)),
      )),
      token.immediate('"""'),
    ),
    _multiline_newline: () => token.immediate(/\r?\n[ \t]*/),
    multiline_content: () => choice(token.immediate(prec(2, /[^"\\\r\n{]+/)), token.immediate(/""?/)),
    // `#"C:\dir\file"#`: no escapes or interpolation; cannot contain `"#`
    raw_text: () => token(/#"(?:[^"]|"+[^"#])*"+#/),
    interpolation: $ =>
      seq(token.immediate("{"), nl($), field("value", choice($.expression, $._g_expression)), "}"),
    escape_sequence: () => token.immediate(new RustRegex(`\\\\${ESCAPE_BODY}`)),

    // --- comments ---
    // Block comments do not nest: `/* a /* b */ c */` ends at the first `*/`.
    // `////` is a line comment; `/// x` is a doc comment.
    doc_comment: () => token(/\/\/\/(?:[^/\n][^\n]*)?/),
    line_comment: () => token(/\/\/[^\n]*/),
    block_comment: () => token(seq("/*", /[^*]*\*+([^/*][^*]*\*+)*/, "/")),

    // --- names and holes ---
    identifier: () => token(new RustRegex("[_\\p{ID_Start}][\\p{ID_Continue}]*")),
    // `self` names the current module only; `Self` works in types and values
    path: $ => seq(
      field("head", choice($.identifier, alias("self", $.self), alias("Self", $.self_type))),
      repeat(seq(token.immediate("::"), field("segment", $.identifier))),
    ),
    // One-argument lambda hole, scoped to the innermost call argument whose
    // expected type is a function: `map(users, show($.name))`.
    placeholder: () => "$",
    // `xs |> map(__, $ * 2)`: every `|>` right side holds exactly one `__`
    pipe_hole: () => "__",
    wildcard: () => "_",

    // --- factored punctuation (mask-50): one hidden rule per `token + newlines` ---
    _arrow_nl: $ => seq("=>", nl($)),
    _thin_arrow_nl: $ => seq("->", nl($)),
    _if_nl: $ => seq("if", nl($)),
    _then_nl: $ => seq("then", nl($)),
    _while_nl: $ => seq("while", nl($)),
    _in_nl: $ => seq("in", nl($)),
    _nl_rparen: $ => seq(nl($), ")"),
    _nl_rsquare: $ => seq(nl($), "]"),
  },
});
