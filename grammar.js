// Kippy grammar, Sketch D revision 8. Tree-sitter, no external scanner.
//
// Layout: newline is a real token, not an extra. A newline ends a statement
// unless the next line starts with a continuation (`.`, `@`, `|>`, `case`,
// `else`), which the lexer reads as one compound token. Comment-only lines may
// sit before a continuation; the parser keeps both readings (GLR) until the
// next real token and prefers the continuation.
//
// Declarations: fn, record, choice, shape, impl, law, alias, distinct, tag,
// intrinsic, derive, test. Values: `name [: Type] = expr` (no let). A block's
// result is its final expression unless followed by `;` (decided by the CST
// consumer). `^x = e` updates a binding; `@` resolves methods.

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

// --- numeric and text building blocks ---------------------------------------
// digit runs may contain underscores but not start or end with one
const digits = (c) => `${c}(?:[${c.slice(1, -1)}_]*${c})?`;
const DEC = digits("[0-9]");
const HEX = digits("[0-9a-fA-F]");
const OCT = digits("[0-7]");
const BIN = digits("[01]");
const INT_SUFFIX = "(?:U8|U16|U32|U64|I8|I16|I32|I64)?";
const FLOAT_SUFFIX = "(?:F32|F64)";
const EXPONENT = `(?:[eE][+-]?${DEC})`;
const DEC_POINT = `${DEC}\\.${DEC}`; // `1.5` only: no `1.` (would eat `1..<n`), no `.5`
const ESCAPE_BODY = // `\u(1F600)` is the only unicode form
  `(?:[ntrbfv0'"{}\\\\]|x[0-9A-Fa-f]{2}|u\\([0-9A-Fa-f]{1,8}\\))`;

// --- layout helpers ---------------------------------------------------------
const lines = ($) => repeat($._newline);

// A continuation operator in three forms: same line; newline(s) + operator as
// one compound token; or newline tokens (with comments between them) and then
// the compound token. Keywords also accept newlines + the plain keyword: the
// `word` token keeps `elsewhere` an identifier, so `else{` needs no lookahead.
// `wrap` puts a field on the operator alone, so `op` never holds newlines.
const NEWLINE_RUN = "(?:\\r?\\n[ \\t]*)+";
const KEYWORD_END = "(?:[ \\t]+|\\r?\\n)";
const leading = ($, op, { word = false, wrap = (x) => x } = {}) => {
  const escaped = op.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const compound = alias(token(new RegExp(NEWLINE_RUN + escaped + (word ? KEYWORD_END : ""))), op);
  return choice(
    wrap(op), wrap(compound),
    prec.dynamic(1, seq(repeat1($._newline), word ? choice(compound, op) : wrap(compound))),
  );
};

// --- list helpers -----------------------------------------------------------
// Newlines are allowed after a separator, never instead of one.
const sep1 = ($, rule, sep = ",") => seq(rule, repeat(seq(sep, lines($), rule)));
const separated1 = ($, rule, sep = ",") => seq(sep1($, rule, sep), optional(sep));
const collection = ($, open, close, item) =>
  seq(open, lines($), optional(seq(separated1($, item), lines($))), close);
const braced = ($, item) => collection($, "{", "}", item);
const nonempty = ($, open, close, item) =>
  seq(open, lines($), separated1($, item), lines($), close);
// 2+ items
const tuple = ($, item) => seq(
  "(", lines($), field("element", item),
  repeat1(seq(",", lines($), field("element", item))),
  optional(","), lines($), ")",
);
const withRest = ($, open, close, item, rest) => seq(
  open, lines($),
  optional(seq(choice(seq(sep1($, item), optional(seq(",", lines($), rest))), rest), lines($))),
  close,
);
// Items split by explicit separators. A final `;` stays visible in the CST.
const layoutBody = ($, item, separator) => seq(
  "{", lines($), optional(seq(item, repeat(seq(separator, item)), optional(separator))), "}",
);

// --- small shapes used across rules -----------------------------------------
const binary = ($, lhs, op, rhs) =>
  seq(field("lhs", lhs), field("op", op), lines($), field("rhs", rhs));
const attrs = ($) => repeat(seq(field("attribute", $.attribute), lines($)));
const typed = ($, name, rule) => seq(":", lines($), field(name, rule));     // `: T`
const assigned = ($, name, rule) => seq("=", lines($), field(name, rule)); // `= e`
// Bodies shared by an expression rule and its "closed" twin (see if_expression).
const updateOf = ($, value) => seq(
  optional($._attributes), "^", field("target", $._postfix_level),
  field("op", choice(...ASSIGN_OPS)), lines($), field("value", value),
);
const returnOf = (value) => prec.right(seq("return", optional(field("value", value))));
const lambdaOf = ($, body) => prec.right(seq(
  field("params", $.bar_parameters),
  optional(seq($._return_annotation, "=>")), lines($), field("body", body),
));

module.exports = grammar({
  name: "kippy",
  word: ($) => $.identifier,
  // Field names reserve nothing (`a.if`); the resolver rejects a reserved pun.
  reserved: {
    global: () => [...RESERVED, "__", "_"],
    field: () => [],
  },
  extras: ($) => [/[ \t\f]+/, $.doc_comment, $.line_comment, $.block_comment],
  // GLR points: a newline that may be followed by comments and a continuation.
  conflicts: ($) => [
    [$._closed_return, $.return_expression],
    [$._pipe_level, $.case_expression],
    [$.expression, $.pipe_binary],
    [$._unary_level, $.case_expression],
    [$._postfix_level, $.postfix_expression],
    [$.postfix_expression],
    [$._closed_expression, $.expression, $.pipe_binary],
    [$._closed_expression, $.pipe_binary],
  ],
  supertypes: ($) => [$.expression, $.type_constructor],

  rules: {
    // --- source structure ---
    source_file: ($) => seq(lines($), optional(seq(
      choice($.module_declaration, $.module_item),
      repeat(seq($._statement_separator, $.module_item)),
      optional($._statement_separator),
    ))),
    // A run of blank lines is one token, so long gaps stay cheap under GLR.
    _newline: () => /\r?\n(?:[ \t\f]*\r?\n)*/,
    _statement_separator: ($) => choice(seq(";", lines($)), repeat1($._newline)),
    _member_separator: ($) => choice(seq(choice(",", ";"), lines($)), repeat1($._newline)),
    module_declaration: ($) => seq("module", field("name", $.path)),
    module_item: ($) => seq(attrs($), choice(
      $.use_statement, $.binding, $.function_declaration, $.type_declaration,
      $.implementation_declaration, $.law_declaration, $.derive_declaration, $.test_declaration,
    )),

    // `use ui { core { Ui }, layout as l }`; `pub use` re-exports
    use_statement: ($) => seq(
      field("visibility", optional("pub")), "use", field("module", $.path),
      optional(seq("as", field("alias", $.identifier))),
      optional(field("imports", $.import_set)),
    ),
    import_set: ($) => braced($, $.import_item),
    import_item: ($) => seq(
      field("name", $.identifier),
      optional(seq("as", field("alias", $.identifier))),
      optional(field("imports", $.import_set)),
    ),

    // --- declarations ---
    // An uninitialized binding requires #extern or #lang (resolver).
    binding: ($) => seq(
      field("visibility", optional("pub")),
      field("modifier", optional("rec")),
      field("name", choice($.identifier, alias(choice(...CONTEXTUAL), $.identifier))),
      optional(seq(token.immediate("::"), field("associated", $.identifier))),
      optional(field("type_params", $.type_parameter_list)),
      choice(
        seq(typed($, "type", $.type_expression), optional(assigned($, "value", $.expression))),
        assigned($, "value", $.expression),
      ),
    ),
    // A bodyless signature is valid only in a shape or with an attribute (resolver).
    function_declaration: ($) => seq(
      field("visibility", optional("pub")),
      field("modifier", optional("rec")),
      "fn", field("name", $.identifier),
      optional(seq(token.immediate("::"), field("associated", $.identifier))),
      optional(field("type_params", $.type_parameter_list)),
      field("params", $.lambda_parameters),
      optional($._return_annotation),
      optional($._function_body),
    ),
    _return_annotation: ($) => seq(
      field("arrow", choice("->", "->!")), lines($), field("return_type", $.type_expression),
    ),
    _function_body: ($) => choice(field("body", $.block_expression), assigned($, "body", $.expression)),

    type_declaration: ($) =>
      seq(field("visibility", optional("pub")), field("constructor", $.type_constructor)),
    type_constructor: ($) => choice(
      $.alias_constructor, $.distinct_constructor, $.tag_constructor, $.intrinsic_constructor,
      $.record_constructor, $.choice_constructor, $.shape_constructor,
    ),
    _type_decl_name: ($) =>
      seq(field("name", $.identifier), optional(field("type_params", $.type_parameter_list))),
    alias_constructor: ($) => seq("alias", $._type_decl_name, assigned($, "body", $.type_expression)),
    distinct_constructor: ($) => seq("distinct", $._type_decl_name, assigned($, "body", $.type_expression)),
    tag_constructor: ($) => seq("tag", $._type_decl_name),
    intrinsic_constructor: ($) => seq("intrinsic", $._type_decl_name),
    record_constructor: ($) => seq("record", $._type_decl_name, field("body", $.record_type)),
    choice_constructor: ($) => seq("choice", $._type_decl_name, field("body", braced($, $.choice_variant))),
    shape_constructor: ($) => seq(
      "shape", $._type_decl_name,
      optional(typed($, "parents", $.constraint_sum)),
      field("members", $.shape_body),
    ),
    shape_body: ($) => layoutBody($, $.shape_member, $._member_separator),
    shape_member: ($) => choice($.shape_method, $.shape_value, $.associated_type, $.shape_law),

    // `impl List[T: Eq]: Eq { ... }`; no shape means an inherent impl.
    implementation_declaration: ($) => seq(
      field("visibility", optional("pub")), "impl", field("name", $.identifier),
      optional(field("type_params", $.type_parameter_list)),
      optional(typed($, "shape", $.path_or_applied)),
      field("body", $.implementation_body),
    ),
    implementation_body: ($) => layoutBody($, $.implementation_member, $._member_separator),
    implementation_member: ($) => choice(
      $.implementation_method, $.implementation_value, $.implementation_type, $.implementation_law,
    ),
    implementation_method: ($) => seq(attrs($), $.function_declaration),
    implementation_value: ($) => seq(attrs($), $.binding),
    implementation_type: ($) =>
      seq(attrs($), "type", field("name", $.identifier), assigned($, "type", $.type_expression)),
    implementation_law: ($) =>
      seq(attrs($), "law", field("name", $.identifier), assigned($, "proof", $.expression)),
    // The proof is required for top-level laws, optional for shape obligations (resolver).
    law_declaration: ($) => seq(
      field("visibility", optional("pub")), $._law_signature, optional(assigned($, "proof", $.expression)),
    ),
    _law_signature: ($) => seq(
      "law", field("name", $.identifier), optional(field("type_params", $.type_parameter_list)),
      field("params", $.law_parameters), "=>", lines($), field("body", $.expression),
    ),

    choice_variant: ($) => seq(
      attrs($), field("name", $.identifier),
      optional(choice(
        nonempty($, "(", ")", field("payload", $.type_expression)),
        field("payload", $.record_type),
      )),
    ),

    // `[T, U: Eq, T::Item: Ord]`: parameters and projection bounds in one list.
    // An associated type is fixed through the shape output: `T: Iterator -> Int`.
    type_parameter_list: ($) =>
      nonempty($, "[", "]", choice($.type_parameter, $.projection_constraint)),
    type_parameter: ($) =>
      seq(field("name", $.identifier), optional(typed($, "constraint", $.constraint_sum))),
    projection_constraint: ($) => seq(
      field("subject", choice(alias($._qualified_path, $.path), $.projection_type)),
      typed($, "constraint", $.constraint_sum),
    ),

    // --- shape members ---
    shape_method: ($) => seq(
      attrs($), "fn", field("name", $.identifier),
      optional(field("type_params", $.type_parameter_list)),
      field("params", $.lambda_parameters), $._return_annotation, optional($._function_body),
    ),
    shape_value: ($) => seq(
      attrs($), field("name", choice($.identifier, alias("type", $.identifier))),
      optional(field("type_params", $.type_parameter_list)),
      typed($, "type_ann", $.type_expression),
      optional(assigned($, "default", $.expression)),
    ),
    shape_law: ($) => seq(attrs($), $._law_signature, optional(assigned($, "default", $.expression))),
    // `type Output`, `type Item : Eq`, `type Output = Self`
    associated_type: ($) => seq(
      attrs($), "type", field("name", $.identifier),
      optional(typed($, "bounds", $.constraint_sum)),
      optional(assigned($, "default", $.type_expression)),
    ),
    // `derive UserId : Eq + Ord + Hash`
    derive_declaration: ($) => seq(
      "derive", optional(field("type_params", $.type_parameter_list)),
      field("type", $._concrete_type_head),
      typed($, "shape", $.constraint_sum),
    ),

    // --- attributes ---
    // A `(` right after the path is always its argument list, so `#a` before a
    // statement starting with `(` is never split. Arguments are expressions.
    attribute: ($) =>
      prec.right(seq("#", field("path", $.path), optional(field("args", $.attribute_arguments)))),
    attribute_arguments: ($) => collection($, "(", ")", $.attribute_argument),
    attribute_argument: ($) =>
      choice($.expression, seq(field("name", $.identifier), assigned($, "value", $.expression))),

    // --- tests ---
    test_declaration: ($) =>
      seq("test", field("name", $.static_text), field("body", $.test_body)),
    test_body: ($) => layoutBody($, field("item", $._statement), $._statement_separator),
    // valid in any statement position; the resolver rejects it outside tests
    expect_statement: ($) => seq("expect", lines($), field("value", $.expression)),

    field_name: ($) => reserved("field", $.identifier),

    // --- expressions ---
    expression: ($) =>
      choice($.lambda_expression, $.if_expression, $.return_expression, $._pipe_level),

    // Postfix at pipe level: `xs |> f(__) case { ... } |> g(__)`.
    // Operator subjects need parens: `(a + b) case { ... }`.
    case_expression: ($) => seq(
      field("subject", choice(
        alias($.pipe_binary, $.binary_expression), $.case_expression, $._postfix_level,
      )),
      leading($, "case", { word: true }), lines($),
      field("body", braced($, $.match_arm)),
    ),

    // `..base` in lists and record bodies; a bare `..` only in binding targets.
    spread_element: ($) => seq("..", optional(field("base", $.expression))),

    // --- operator ladder, loosest to tightest; levels are hidden ---
    _pipe_level: ($) =>
      choice(alias($.pipe_binary, $.binary_expression), $.case_expression, $._or_level),
    pipe_binary: ($) => seq(
      field("lhs", $._pipe_level),
      leading($, "|>", { wrap: (x) => field("op", x) }), lines($),
      field("rhs", $._or_level),
    ),
    _or_level: ($) => choice(alias($.or_binary, $.binary_expression), $._and_level),
    or_binary: ($) => binary($, $._or_level, "or", $._and_level),
    _and_level: ($) => choice(alias($.and_binary, $.binary_expression), $._compare_level),
    and_binary: ($) => binary($, $._and_level, "and", $._compare_level),
    // non-associative: `a < b < c` does not parse
    _compare_level: ($) =>
      choice(alias($.compare_binary, $.binary_expression), $.is_expression, $._range_level),
    // `stack is [..rest, top]`: its names scope over the rest of an `and`
    // chain, the `then` branch, or a loop body
    is_expression: ($) =>
      seq(field("value", $._range_level), "is", lines($), field("pattern", $._pattern)),
    compare_binary: ($) =>
      binary($, $._range_level, choice("==", "!=", "<", ">", "<=", ">="), $._range_level),
    // `a..<b`, `a..=b`: non-associative, both ends required
    _range_level: ($) => choice($.range_expression, $._bit_level),
    range_expression: ($) => binary($, $._bit_level, choice("..<", "..="), $._bit_level),
    // tighter than comparison: `a & m == 0` is `(a & m) == 0`; mixing needs parens (resolver)
    _bit_level: ($) => choice(alias($.bit_binary, $.binary_expression), $._add_level),
    bit_binary: ($) =>
      binary($, $._bit_level, choice("&", "|", "xor", "<<", ">>"), $._add_level),
    _add_level: ($) => choice(alias($.add_binary, $.binary_expression), $._mul_level),
    add_binary: ($) => binary($, $._add_level, choice("+", "-"), $._mul_level),
    _mul_level: ($) => choice(alias($.mul_binary, $.binary_expression), $._unary_level),
    mul_binary: ($) => binary($, $._mul_level, choice("*", "/", "mod"), $._unary_level),
    // `not a == b` is `(not a) == b`
    _unary_level: ($) => choice($.unary_expression, $._postfix_level),
    unary_expression: ($) =>
      seq(field("op", choice("-", "not", "~")), lines($), field("operand", $._unary_level)),

    // --- postfix chain ---
    _postfix_level: ($) => choice($.postfix_expression, $._primary),
    postfix_expression: ($) => seq(
      field("base", $._primary),
      repeat1(choice(
        $.record_body, $.call_suffix, $.index_suffix, $.field_suffix,
        $.tuple_index_suffix, $.try_suffix, $.method_suffix,
      )),
    ),
    call_suffix: ($) =>
      collection($, "(", ")", field("arg", choice($.expression, $.inout_argument))),
    inout_argument: ($) => seq("^", field("target", $._postfix_level)), // `f(^cache, 1)`
    // type application (`id[Int](x)`) or indexing (`xs[i]`); the resolver decides
    index_suffix: ($) => nonempty($, "[", "]", field("index", $.expression)),
    field_suffix: ($) => seq(leading($, "."), field("field", $.field_name)),
    // `t.0.1`
    tuple_index_suffix: ($) => seq(leading($, "."), field("index", $.tuple_index)),
    tuple_index: () => token.immediate(/0|[1-9][0-9]*/),
    try_suffix: () => "?",
    // `x@len()`; `x@Shape::method` picks between two shapes' methods
    method_suffix: ($) => seq(leading($, "@"), field("method", $.path)),

    // --- primary ---
    _primary: ($) => choice(
      $.block_expression, $._literal, $.path, $.placeholder, $.pipe_hole,
      $.wildcard, // binding target or `_ { ... }` only
      $.unit, $.list_expression, $.map_expression, $.tuple_expression,
      $.parenthesized_expression, $.inferred_field,
    ),
    // `bind(m, .level)`: a field whose record type the checker infers
    inferred_field: ($) => seq(".", field("field", $.field_name)),
    unit: ($) => seq("(", lines($), ")"),
    list_expression: ($) => collection($, "[", "]", choice($.expression, $.spread_element)),
    map_expression: ($) => collection($, "#[", "]", $.map_entry),
    map_entry: ($) =>
      seq(field("key", $.expression), "=>", lines($), field("value", $.expression)),
    tuple_expression: ($) => tuple($, $.expression),
    parenthesized_expression: ($) =>
      seq("(", lines($), field("value", $.expression), lines($), ")"),

    // A suffix only; a bare `{` is a block. Type base: construction; `_` base:
    // the expected type; value base: update, where `count += 1` is allowed.
    record_body: ($) => braced($, $.record_field),
    record_field: ($) => choice(
      seq(
        field("name", $.field_name), field("op", choice(...ASSIGN_OPS)),
        lines($), field("value", $.expression),
      ),
      field("name", $.field_name), // pun: `{ x }` is `{ x = x }`
      $.spread_element,
    ),

    // --- statements ---
    block_expression: ($) => layoutBody($, field("item", $._statement), $._statement_separator),
    // Cover grammar: the target parses as an expression and the resolver checks
    // it is an irrefutable pattern (`(a, b) = p`, `User { name, .. } = u`).
    local_binding: ($) => seq(
      optional($._attributes),
      field("modifier", optional("rec")),
      field("target", $._postfix_level),
      optional(typed($, "type_ann", $.type_expression)),
      "=", lines($), field("value", $.expression),
    ),
    // `^total += x`, `^xs[i] = v`: a successive value, not shared mutable storage
    update_statement: ($) => updateOf($, $.expression),
    _closed_update: ($) => updateOf($, $._closed_expression),
    _statement: ($) => choice($._nonexpression_statement, $.expression),
    _nonexpression_statement: ($) => choice(
      $.local_binding, $.update_statement, $.loop_statement, $.expect_statement, $.local_function,
    ),
    local_function: ($) => seq(optional($._attributes), $.function_declaration),
    // `x in xs => body`, `x in xs while c => body`, `while c => body`.
    // Loops are `()`; `#shrinking(m)` names the termination measure.
    loop_statement: ($) => seq(
      optional($._attributes),
      choice(
        seq(
          field("pattern", $._postfix_level), "in", lines($), field("iterable", $._pipe_level),
          optional(seq("while", lines($), field("condition", $._pipe_level))),
        ),
        seq("while", lines($), field("condition", $._pipe_level)),
      ),
      "=>", lines($), field("body", $._statement),
    ),
    // shared prefix, so attributes on a loop and on a binding never conflict
    _attributes: ($) => repeat1(seq(field("attribute", $.attribute), lines($))),

    // leaves the innermost `fn`; no value means `()`
    return_expression: ($) => returnOf($.expression),
    _closed_return: ($) => returnOf($._closed_expression),

    // Without `else` the then-branch must be `()`. Dangling else is settled by
    // the grammar: `else` may only follow a "closed" branch (one whose right
    // edge is not an else-less `if`), so it belongs to the innermost `if` and
    // each `if` chain adds at most one GLR version at a newline.
    if_expression: ($) => choice(
      seq($._if_head, field("then_value", $._branch)),
      seq($._if_head, field("then_value", $._closed_branch), $._else_head, field("else_value", $._branch)),
    ),
    _closed_if: ($) => seq(
      $._if_head, field("then_value", $._closed_branch), $._else_head, field("else_value", $._closed_branch),
    ),
    _if_head: ($) => seq("if", lines($), field("condition", $._pipe_level), "then", lines($)),
    _else_head: ($) => seq(leading($, "else", { word: true }), lines($)),
    _branch: ($) => choice($.expression, $.update_statement),
    _closed_branch: ($) => choice($._closed_expression, alias($._closed_update, $.update_statement)),
    _closed_expression: ($) => choice(
      alias($._closed_lambda, $.lambda_expression),
      alias($._closed_if, $.if_expression),
      alias($._closed_return, $.return_expression),
      $._pipe_level,
    ),

    // `else =>` is deliberate incompleteness, not `_ =>`: the totality checker
    // names the variants it covers. A guard belongs to the whole arm.
    match_arm: ($) => seq(
      choice(
        seq(field("pattern", $._pattern), optional(seq("if", lines($), field("guard", $.expression)))),
        "else",
      ),
      "=>", lines($), field("value", $.expression),
    ),

    // --- functions ---
    // Parameters may be any irrefutable pattern; in `|...|` lambdas an
    // or-pattern needs parens, since `|` closes the list.
    lambda_parameter: ($) => seq(
      optional(field("inout", alias("^", $.inout))), field("pattern", $._pattern),
      optional(typed($, "type_ann", $.type_expression)),
    ),
    lambda_parameters: ($) => collection($, "(", ")", field("param", $.lambda_parameter)),
    bar_parameter: ($) => seq(
      optional(field("inout", alias("^", $.inout))), field("pattern", $._as_level),
      optional(typed($, "type_ann", $.type_expression)),
    ),
    bar_parameters: ($) => choice("||", nonempty($, "|", "|", field("param", $.bar_parameter))),
    lambda_expression: ($) => lambdaOf($, $.expression),
    _closed_lambda: ($) => lambdaOf($, $._closed_expression),

    // --- patterns ---
    _pattern: ($) => choice($.or_pattern, $._as_level),
    _as_level: ($) => choice($.as_pattern, $._atomic_pattern),
    or_pattern: ($) => seq(
      field("alternative", $._as_level),
      repeat1(seq("|", lines($), field("alternative", $._as_level))),
    ),
    as_pattern: ($) => seq(field("pattern", $._atomic_pattern), "as", field("binding", $.identifier)),
    _atomic_pattern: ($) => choice(
      $.range_pattern, $._pattern_literal, $.negative_literal, $.unit, $.wildcard,
      $.path_pattern, $.list_pattern, $.tuple_pattern, $.record_pattern, $.parenthesized_pattern,
    ),
    // `Some(x)`, `Move { dx, dy }`, `User { name, .. }`, `x`
    path_pattern: ($) => seq(
      field("constructor", $.path),
      optional(choice(
        seq(
          "(", lines($),
          choice(
            seq(sep1($, field("payload", $._pattern)), optional(seq(",", lines($), $.rest_pattern))),
            $.rest_pattern,
          ),
          lines($), ")",
        ),
        field("fields", $.record_pattern),
      )),
    ),
    // no interpolation in patterns
    _pattern_literal: ($) => choice(
      $.percent_literal, $.int_literal, $.float_literal, $.char_literal, $.static_text, $.raw_text,
    ),
    negative_literal: ($) =>
      seq("-", field("value", choice($.int_literal, $.float_literal, $.percent_literal))),
    // `'a'..='z'`, `0..<10`, `-5..=5`
    range_pattern: ($) => seq(
      field("start", $._range_bound), field("op", choice("..<", "..=")), field("end", $._range_bound),
    ),
    _range_bound: ($) => choice($.int_literal, $.negative_literal, $.char_literal),
    // `[first, ..mid, last]`: at most one rest, anywhere
    list_pattern: ($) => seq(
      "[", lines($),
      optional(seq(
        choice(
          seq(
            sep1($, $._pattern),
            optional(seq(",", lines($), $.rest_pattern, repeat(seq(",", lines($), $._pattern)))),
          ),
          seq($.rest_pattern, repeat(seq(",", lines($), $._pattern))),
        ),
        lines($),
      )),
      "]",
    ),
    tuple_pattern: ($) => tuple($, $._pattern),
    parenthesized_pattern: ($) =>
      seq("(", lines($), field("value", $._pattern), lines($), ")"),
    // nameless: the type comes from the scrutinee
    record_pattern: ($) => withRest($, "{", "}", $.record_pattern_field, ".."),
    record_pattern_field: ($) => choice(
      seq(field("name", $.field_name), "=", lines($), field("value", $._pattern)),
      field("name", $.field_name),
    ),
    rest_pattern: ($) => seq("..", optional(field("binding", $.identifier))), // last only

    // --- types ---
    // `T::Output` is a plain path; the resolver makes it a projection when T is
    // a type parameter. projection_type disambiguates between several impls.
    type_expression: ($) =>
      choice($.function_type, $.wildcard, $.projection_type, $._concrete_type_head),
    law_parameters: ($) => collection($, "(", ")", field("param", $.law_parameter)),
    law_parameter: ($) => seq(field("name", $.identifier), typed($, "type_ann", $.type_expression)),
    // `T@Mul::Output`, `T@std::ops::Mul::Output`, `T@Mul[F32]::Output`. Without
    // shape args the last segment is the member (resolver splits the path).
    projection_type: ($) => seq(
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
    _qualified_path: ($) => seq(
      field("head", $.identifier),
      repeat1(seq(token.immediate("::"), field("segment", $.identifier))),
    ),
    // `...T`: parameters and type arguments only
    variadic_type: ($) => seq("...", field("item", $.type_expression)),
    inout_type: ($) => seq("^", field("type", $.type_expression)), // `fn(^Lru, Int) -> Int`
    // no record_type here: records are nominal
    _concrete_type_head: ($) =>
      choice($.path_or_applied, $.unit, $.tuple_type, $.parenthesized_type),
    path_or_applied: ($) =>
      seq(field("constructor", $.path), optional(field("args", $.type_argument_list))),
    type_argument_list: ($) => nonempty($, "[", "]", choice($.type_expression, $.variadic_type)),
    // `->` and `->!` stay distinct for the effect checker; the arrow is required.
    function_type: ($) => seq(
      "fn",
      collection($, "(", ")", field("param", choice(
        $.type_expression, $.variadic_type, $.inout_type,
      ))),
      field("arrow", choice("->", "->!")), lines($), field("result", $.type_expression),
    ),
    record_type: ($) => braced($, $.record_type_field),
    // `count : Int = 0`: a field a literal may omit
    record_type_field: ($) => seq(
      attrs($), field("name", $.field_name),
      typed($, "type_ann", $.type_expression),
      optional(assigned($, "default", $.expression)),
    ),
    tuple_type: ($) => tuple($, $.type_expression),
    parenthesized_type: ($) =>
      seq("(", lines($), field("value", $.type_expression), lines($), ")"),

    // --- constraints ---
    // `T : Eq + Into[Int]`; also derive and shape parents
    constraint_sum: ($) =>
      prec.left(sep1($, field("shape", choice($.path_or_applied, $.shape_output)), "+")),
    // `(Item = Int, Key = Text)`
    associated_bindings: ($) => nonempty($, "(", ")", $.associated_binding),
    associated_binding: ($) =>
      seq(field("name", $.identifier), assigned($, "type", $.type_expression)),
    // `Add[T] -> O` binds the shape's associated type; tighter than `+`
    shape_output: ($) => seq(
      field("shape", $.path_or_applied), "->", lines($),
      choice(field("output", $._output_type), field("bindings", $.associated_bindings)),
    ),
    _output_type: ($) => choice($.wildcard, $._concrete_type_head),

    // --- literals ---
    _literal: ($) => choice(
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
    text: ($) => seq(
      '"', repeat(choice($.text_content, $.escape_sequence, $.interpolation)), token.immediate('"'),
    ),
    text_content: () => token.immediate(prec(2, /[^"\\\r\n{]+/)),
    static_text: ($) => seq(
      '"',
      repeat(choice(alias($.text_content, $.static_text_content), $.escape_sequence)),
      token.immediate('"'),
    ),
    // `"""` ends its line and the closing `"""` starts its own (resolver), which
    // also strips the closing indentation.
    multiline_text: ($) => seq(
      alias(/"""[ \t]*/, '"""'),
      optional(seq(
        $._multiline_newline,
        repeat(choice($.multiline_content, $._multiline_newline, $.escape_sequence, $.interpolation)),
      )),
      token.immediate('"""'),
    ),
    _multiline_newline: () => token.immediate(/\r?\n[ \t]*/),
    multiline_content: () =>
      choice(token.immediate(prec(2, /[^"\\\r\n{]+/)), token.immediate(/""?/)),
    // `#"C:\dir\file"#`: no escapes or interpolation; cannot contain `"#`
    raw_text: () => token(/#"(?:[^"]|"+[^"#])*"+#/),
    interpolation: ($) =>
      seq(token.immediate("{"), lines($), field("value", $.expression), lines($), "}"),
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
    path: ($) => seq(
      field("head", choice($.identifier, alias("self", $.self), alias("Self", $.self_type))),
      repeat(seq(token.immediate("::"), field("segment", $.identifier))),
    ),
    // One-argument lambda hole, scoped to the innermost call argument whose
    // expected type is a function: `map(users, show($.name))`.
    placeholder: () => "$",
    // `xs |> map(__, $ * 2)`: every `|>` right side holds exactly one `__`
    pipe_hole: () => "__",
    wildcard: () => "_",
  },
});
