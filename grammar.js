// Kippy grammar (Sketch D): left-all layout partition + mask-50 factoring.
// Tree-sitter, no external scanner, no declared conflicts.
//
// Newlines are tokens. A rule whose right edge can absorb a newline gap has a
// hidden `_g_` variant that ends in that gap; the plain rule never does, so
// where a statement ends is decided without GLR. Line-leading operators (`.`,
// `@`, `|>`, `case`, `else`, `and`, `or`, `then`) are ordinary tokens that
// follow the gap. Item lists are left-recursive, which keeps incremental
// re-parsing fast: do not turn them back into repeat().
//
// Layout: a newline ends a statement unless the line ends in an operator,
// opener or comma, or the next line starts with `.`, `@`, `|>`, `case`,
// `else`, `and`, `or` or `then`. Inside `{}` a newline or `,` separates items
// (`;` only between statements); inside `()` and `[]` commas are required.
//
// Values: `name [: Type] = expr` (no let). `^x = e` updates a binding; `@`
// resolves methods. A block's result is its final expression unless followed
// by `;` (decided by the CST consumer).
//
// Rule order matters: reordering rules can change node-types.json.

const RESERVED = [
	"pub",
	"rec",
	"law",
	"if",
	"then",
	"else",
	"case",
	"module",
	"fn",
	"or",
	"and",
	"not",
	"mod",
	"xor",
	"as",
	"in",
	"self",
	"Self",
	"while",
	"return",
	"is",
];
// Declaration words that stay usable as value names.
const CONTEXTUAL = [
	"use",
	"record",
	"choice",
	"shape",
	"impl",
	"alias",
	"distinct",
	"tag",
	"intrinsic",
	"derive",
	"test",
	"type",
];
const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "&=", "|=", "<<=", ">>="];
const MODULE_ITEMS = [
	"use_statement",
	"binding",
	"function_declaration",
	"type_declaration",
	"implementation_declaration",
	"law_declaration",
	"derive_declaration",
	"test_declaration",
];
const STATEMENTS = [
	"local_binding",
	"update_statement",
	"loop_statement",
	"expect_statement",
	"local_function",
];
const SHAPE_MEMBERS = [
	"shape_method",
	"shape_value",
	"associated_type",
	"shape_law",
];
const IMPL_MEMBERS = [
	"implementation_method",
	"implementation_value",
	"implementation_type",
	"implementation_law",
];

// ---------------------------------------------------------------------------
// Numeric and text regex pieces
// ---------------------------------------------------------------------------

// Digit runs may contain underscores but not start or end with one.
const digits = (cls) => `${cls}(?:[${cls.slice(1, -1)}_]*${cls})?`;
const DEC = digits("[0-9]");
const HEX = digits("[0-9a-fA-F]");
const OCT = digits("[0-7]");
const BIN = digits("[01]");
const INT_SUFFIX = "(?:U8|U16|U32|U64|I8|I16|I32|I64)?";
const FLOAT_SUFFIX = "(?:F32|F64)";
const EXPONENT = `(?:[eE][+-]?${DEC})`;
const DEC_POINT = `${DEC}\\.${DEC}`; // `1.5` only: no `1.` (would eat `1..<n`), no `.5`
const ESCAPE_BODY =
	`(?:[ntrbfv0'"{}\\\\]|x[0-9A-Fa-f]{2}|u\\([0-9A-Fa-f]{1,8}\\))`; // `\u(1F600)`

// ---------------------------------------------------------------------------
// Newlines and gap variants
//
// Every rule that can end in an expression comes in two variants:
//   name      ends at its last token
//   _g_name   ends in a newline gap (one or more newline tokens)
// A builder receives `gapped` (true for the `_g_` variant) and passes it on to
// whatever sits at the rule's right edge.
// ---------------------------------------------------------------------------

const newlines = ($) => repeat($._newline); // zero or more
const gap = ($) => $._gap; // one or more, at a right edge
const gapName = (name) => "_g_" + name;

// Defines `name` and `_g_name` from one builder.
const gapVariants = (name, build) => ({
	[name]: ($) => build($, false),
	[gapName(name)]: ($) => build($, true),
});

// Rules that end at a token (name, delimiter, type): the gap variant is just
// the rule followed by a gap, so the visible node is already inside it.
const TRAILING_GAP = new Set();
const trailingGap = (name) => {
	TRAILING_GAP.add(name);
	return { [gapName(name)]: ($) => seq($[name], gap($)) };
};

// The plain or gap variant of a rule, as is (for hidden rules).
const variant = ($, name, gapped) => $[gapped ? gapName(name) : name];

// The plain or gap variant of a visible rule, still shown as `name`.
const visibleVariant = ($, name, gapped) => {
	if (!gapped) return $[name];
	if (TRAILING_GAP.has(name)) return $[gapName(name)];
	return alias($[gapName(name)], $[name]);
};

// One of several visible rules, all in the same variant.
const anyOf = ($, names, gapped) =>
	choice(...names.map((name) => visibleVariant($, name, gapped)));

// Either variant: for a position followed by a token that may start a line.
const eitherVariant = ($, name) => choice($[name], $[gapName(name)]);

const expr = ($, gapped) => variant($, "expression", gapped);

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

const comma = ($) => seq(",", newlines($));
const semicolon = ($) => seq(";", newlines($));

// `a, b, c` with optional newlines after each separator.
const separated = ($, item, sep = ",") =>
	seq(item, repeat(seq(sep, newlines($), item)));

// `(a, b,)`: possibly empty, trailing comma allowed.
const bracketList = ($, open, close, item) =>
	seq(
		open,
		newlines($),
		optional(seq(separated($, item), optional(","), newlines($))),
		close,
	);

// `[a, b]`: at least one item. `closeRule` is a `_nl_*` rule (newlines + delimiter).
const nonEmptyList = ($, open, closeRule, item) =>
	seq(open, newlines($), separated($, item), optional(","), closeRule);

// `{ ... }` around a list rule built by `newlineList` or `commaList`.
const bracketed = ($, open, close, listRule) =>
	seq(open, newlines($), optional($[listRule]), close);

// Left-recursive item lists. `item($, gapped)` builds one item; `head` holds
// every item but the last, each followed by its separator.
const leftList = (name, unit, last) => {
	const head = name + "_speed_prefix";
	return {
		[head]: ($) => choice(unit($), seq($[head], unit($))),
		[name]: ($) => choice(last($), seq($[head], optional(last($)))),
	};
};

// Items separated by `separator` or by a newline gap (statements, `{}` lists).
const newlineList = (name, item, separator) =>
	leftList(
		name,
		($) => choice(seq(item($, false), separator($)), item($, true)),
		($) => item($, false),
	);

// Items separated by commas only; the last item may end in a gap.
const commaList = (name, item) =>
	leftList(
		name,
		($) => seq(item($, false), comma($)),
		($) => choice(item($, false), item($, true)),
	);

// `(a, b, ...)` in types and patterns: two or more elements.
const tupleRules = (name, itemRule) => {
	const tail = "_" + name + "_tail";
	const head = tail + "_speed_prefix";
	const element = ($) => field("element", $[itemRule]);
	return {
		[name]: ($) =>
			seq("(", newlines($), element($), ",", newlines($), $[tail], ")"),
		[tail]: ($) =>
			choice(
				seq(element($), newlines($)),
				seq($[head], optional(seq(element($), newlines($)))),
			),
		[head]: ($) =>
			choice(
				seq(element($), ",", newlines($)),
				seq($[head], element($), ",", newlines($)),
			),
	};
};

// ---------------------------------------------------------------------------
// Small shared pieces
// ---------------------------------------------------------------------------

const visibility = () => field("visibility", optional("pub"));
const recModifier = () => field("modifier", optional("rec"));
const typeParams = ($) => optional(field("type_params", $.type_parameter_list));
const attributes = ($) =>
	repeat(seq(field("attribute", $.attribute), newlines($)));
const afterColon = ($, name, rule) => seq(":", newlines($), field(name, rule)); // `: T`
const afterEquals = ($, name, rule) => seq("=", newlines($), field(name, rule)); // `= e`

// An optional `= e` at the right edge.
const optionalDefault = ($, name, gapped) =>
	gapped
		? choice(gap($), afterEquals($, name, $._g_expression))
		: optional(afterEquals($, name, $.expression));

// An optional function body at the right edge.
const optionalBody = ($, gapped) =>
	gapped ? choice(gap($), $._g__function_body) : optional($._function_body);

const binary = ($, lhs, op, rhs) =>
	seq(field("lhs", lhs), field("op", op), newlines($), field("rhs", rhs));

const updateRule = ($, value) =>
	seq(
		optional($._attributes),
		"^",
		field("target", $._postfix_level),
		field("op", choice(...ASSIGN_OPS)),
		newlines($),
		field("value", value),
	);

const lambdaRule = ($, body) =>
	prec.right(seq(
		field("params", $.bar_parameters),
		optional(seq($._return_annotation, "=>")),
		newlines($),
		field("body", body),
	));

const ifHead = ($) =>
	seq(
		$._if_nl,
		field("condition", eitherVariant($, "_pipe_level")),
		$._then_nl,
	);
const elsePart = ($) => seq("else", newlines($));

const lawSignature = ($, gapped) =>
	seq(
		"law",
		field("name", $.identifier),
		typeParams($),
		field("params", $.law_parameters),
		$._arrow_nl,
		field("body", expr($, gapped)),
	);

// One level of the binary-operator ladder: `level` is the hidden level rule,
// `node` the operator node, `tighter` the next level down.
//   assoc:   left-associative (otherwise both operands are `tighter`)
//   visible: the node kind the operator node is shown as
//   leading: a keyword operator that may also start the next line
const binaryLevel = ({
	level,
	node,
	tighter,
	ops,
	assoc = true,
	visible = "binary_expression",
	leading = false,
}) => {
	const op = ops.length > 1 ? choice(...ops) : ops[0];
	return {
		...gapVariants(node, ($, gapped) =>
			leading
				? seq(
					field("lhs", eitherVariant($, level)),
					field("op", op),
					newlines($),
					field("rhs", variant($, tighter, gapped)),
				)
				: binary(
					$,
					$[assoc ? level : tighter],
					op,
					variant($, tighter, gapped),
				)),
		...gapVariants(level, ($, gapped) =>
			choice(
				node === visible && !gapped
					? $[node]
					: alias(variant($, node, gapped), $[visible]),
				variant($, tighter, gapped),
			)),
	};
};

module.exports = grammar({
	name: "kippy",
	word: ($) => $.identifier,
	// Field names reserve nothing (`a.if`); the resolver rejects a reserved pun.
	reserved: { global: () => [...RESERVED, "_"], field: () => [] },
	extras: ($) => [/[ \t\f]+/, $.doc_comment, $.line_comment, $.block_comment],
	conflicts: () => [],
	supertypes: ($) => [$.expression, $.type_constructor],

	rules: {
		// --- source structure ---
		source_file: ($) =>
			seq(
				newlines($),
				optional(choice(
					$._module_items,
					seq(
						$.module_declaration,
						optional(seq(semicolon($), optional($._module_items))),
					),
					seq($._g_module_declaration, optional($._module_items)),
				)),
			),
		// A run of blank lines is one token, so long gaps stay cheap.
		_newline: () => /\r?\n(?:[ \t\f]*\r?\n)*/,
		_gap: ($) => repeat1($._newline),
		...newlineList(
			"_module_items",
			($, gapped) => visibleVariant($, "module_item", gapped),
			semicolon,
		),
		module_declaration: ($) => seq("module", field("name", $.path)),
		...trailingGap("module_declaration"),
		...gapVariants(
			"module_item",
			($, gapped) => seq(attributes($), anyOf($, MODULE_ITEMS, gapped)),
		),

		// `use ui { core { Ui }, layout as l }`; `pub use` re-exports
		use_statement: ($) =>
			seq(
				visibility(),
				"use",
				field("module", $.path),
				optional(seq("as", field("alias", $.identifier))),
				optional(field("imports", $.import_set)),
			),
		...trailingGap("use_statement"),
		import_set: ($) => bracketed($, "{", "}", "_import_items"),
		...newlineList(
			"_import_items",
			($, gapped) => visibleVariant($, "import_item", gapped),
			comma,
		),
		...trailingGap("import_item"),
		import_item: ($) =>
			seq(
				field("name", $.identifier),
				optional(seq("as", field("alias", $.identifier))),
				optional(field("imports", $.import_set)),
			),

		// --- declarations ---
		// An uninitialized binding requires #extern or #lang (resolver).
		...gapVariants("binding", ($, gapped) => {
			const type = afterColon($, "type", $.type_expression);
			return seq(
				visibility(),
				recModifier(),
				field(
					"name",
					choice($.identifier, alias(choice(...CONTEXTUAL), $.identifier)),
				),
				typeParams($),
				choice(
					gapped ? seq(type, gap($)) : type, // `x: T` (no value)
					seq(optional(type), afterEquals($, "value", expr($, gapped))),
				),
			);
		}),
		// A bodyless signature is valid only in a shape or with an attribute (resolver).
		...gapVariants("function_declaration", ($, gapped) =>
			seq(
				visibility(),
				recModifier(),
				"fn",
				field("name", $.identifier),
				typeParams($),
				field("params", $.lambda_parameters),
				optional($._return_annotation),
				optionalBody($, gapped),
			)),
		_return_annotation: ($) =>
			seq(
				field("arrow", choice("->", "->!")),
				newlines($),
				field("return_type", $.type_expression),
			),
		...gapVariants("_function_body", ($, gapped) =>
			choice(
				gapped
					? seq(field("body", $.block_expression), gap($))
					: field("body", $.block_expression),
				afterEquals($, "body", expr($, gapped)),
			)),

		type_declaration: ($) =>
			seq(visibility(), field("constructor", $.type_constructor)),
		...trailingGap("type_declaration"),
		type_constructor: ($) =>
			choice(
				$.alias_constructor,
				$.distinct_constructor,
				$.tag_constructor,
				$.intrinsic_constructor,
				$.record_constructor,
				$.choice_constructor,
				$.shape_constructor,
			),
		_type_decl_name: ($) => seq(field("name", $.identifier), typeParams($)),
		alias_constructor: ($) =>
			seq(
				"alias",
				$._type_decl_name,
				afterEquals($, "body", $.type_expression),
			),
		distinct_constructor: ($) =>
			seq(
				"distinct",
				$._type_decl_name,
				afterEquals($, "body", $.type_expression),
			),
		tag_constructor: ($) => seq("tag", $._type_decl_name),
		intrinsic_constructor: ($) => seq("intrinsic", $._type_decl_name),
		record_constructor: ($) =>
			seq("record", $._type_decl_name, field("body", $.record_type)),
		choice_constructor: ($) =>
			seq(
				"choice",
				$._type_decl_name,
				field("body", bracketed($, "{", "}", "_variant_items")),
			),
		...newlineList(
			"_variant_items",
			($, gapped) => visibleVariant($, "choice_variant", gapped),
			comma,
		),
		...trailingGap("choice_variant"),
		choice_variant: ($) =>
			seq(
				attributes($),
				field("name", $.identifier),
				optional(choice(
					nonEmptyList(
						$,
						"(",
						$._nl_rparen,
						field("payload", $.type_expression),
					),
					field("payload", $.record_type),
				)),
			),

		// --- shapes ---
		shape_constructor: ($) =>
			seq(
				"shape",
				$._type_decl_name,
				optional(afterColon($, "parents", $.constraint_sum)),
				field("members", $.shape_body),
			),
		shape_body: ($) => bracketed($, "{", "}", "_shape_items"),
		...newlineList(
			"_shape_items",
			($, gapped) => visibleVariant($, "shape_member", gapped),
			comma,
		),
		...gapVariants(
			"shape_member",
			($, gapped) => anyOf($, SHAPE_MEMBERS, gapped),
		),
		...gapVariants("shape_method", ($, gapped) =>
			seq(
				attributes($),
				"fn",
				field("name", $.identifier),
				typeParams($),
				field("params", $.lambda_parameters),
				$._return_annotation,
				optionalBody($, gapped),
			)),
		...gapVariants("shape_value", ($, gapped) =>
			seq(
				attributes($),
				field("name", choice($.identifier, alias("type", $.identifier))),
				typeParams($),
				afterColon($, "type_ann", $.type_expression),
				optionalDefault($, "default", gapped),
			)),
		shape_law: ($) =>
			seq(
				attributes($),
				$._law_signature,
				optional(afterEquals($, "default", $.expression)),
			),
		_g_shape_law: ($) =>
			seq(
				attributes($),
				choice(
					$._g__law_signature,
					seq($._law_signature, afterEquals($, "default", $._g_expression)),
				),
			),
		// `type Output`, `type Item : Eq`, `type Output = Self`
		associated_type: ($) =>
			seq(
				attributes($),
				"type",
				field("name", $.identifier),
				optional(afterColon($, "bounds", $.constraint_sum)),
				optional(afterEquals($, "default", $.type_expression)),
			),
		...trailingGap("associated_type"),

		// --- impls ---
		// No `pub`: an inherent member carries its own `pub`; a shape impl is as
		// visible as its type and shape.
		// `impl Point { ... }` adds members; `impl List[T: Eq]: Eq { ... }` proves a
		// shape. Blocks are the only way to declare associated members: there is no
		// `fn Point::origin()` declaration (`Point::origin()` is only a use).
		implementation_declaration: ($) =>
			seq(
				"impl",
				field("name", $.identifier),
				typeParams($),
				optional(afterColon($, "shape", $.path_or_applied)),
				field("body", $.implementation_body),
			),
		...trailingGap("implementation_declaration"),
		implementation_body: ($) => bracketed($, "{", "}", "_impl_items"),
		...newlineList(
			"_impl_items",
			($, gapped) => visibleVariant($, "implementation_member", gapped),
			comma,
		),
		...gapVariants(
			"implementation_member",
			($, gapped) => anyOf($, IMPL_MEMBERS, gapped),
		),
		...gapVariants(
			"implementation_method",
			($, gapped) =>
				seq(attributes($), visibleVariant($, "function_declaration", gapped)),
		),
		...gapVariants(
			"implementation_value",
			($, gapped) => seq(attributes($), visibleVariant($, "binding", gapped)),
		),
		implementation_type: ($) =>
			seq(
				attributes($),
				"type",
				field("name", $.identifier),
				afterEquals($, "type", $.type_expression),
			),
		...trailingGap("implementation_type"),
		...gapVariants(
			"implementation_law",
			($, gapped) =>
				seq(
					attributes($),
					"law",
					field("name", $.identifier),
					afterEquals($, "proof", expr($, gapped)),
				),
		),

		// --- laws: proof required at top level, optional for shape obligations (resolver) ---
		law_declaration: ($) =>
			seq(
				visibility(),
				$._law_signature,
				optional(afterEquals($, "proof", $.expression)),
			),
		_g_law_declaration: ($) =>
			seq(
				visibility(),
				choice(
					seq($._law_signature, afterEquals($, "proof", $._g_expression)),
					$._g__law_signature,
				),
			),
		...gapVariants("_law_signature", lawSignature),
		law_parameters: ($) =>
			bracketList($, "(", ")", field("param", $.law_parameter)),
		law_parameter: ($) =>
			seq(
				field("name", $.identifier),
				afterColon($, "type_ann", $.type_expression),
			),

		// `[T, U: Eq, T::Item: Ord]`: parameters and projection bounds in one list.
		// An associated type is fixed through the shape output: `T: Iterator -> Int`.
		type_parameter_list: ($) =>
			nonEmptyList(
				$,
				"[",
				$._nl_rsquare,
				choice($.type_parameter, $.projection_constraint),
			),
		type_parameter: ($) =>
			seq(
				field("name", $.identifier),
				optional(afterColon($, "constraint", $.constraint_sum)),
			),
		projection_constraint: ($) =>
			seq(
				field(
					"subject",
					choice(alias($._qualified_path, $.path), $.projection_type),
				),
				afterColon($, "constraint", $.constraint_sum),
			),
		// `derive UserId : Eq + Ord + Hash`
		derive_declaration: ($) =>
			seq(
				"derive",
				typeParams($),
				field("type", $._concrete_type_head),
				afterColon($, "shape", $.constraint_sum),
			),
		...trailingGap("derive_declaration"),

		// --- attributes ---
		// A `(` right after the path is always its argument list.
		attribute: ($) =>
			prec.right(
				seq(
					"#",
					field("path", $.path),
					optional(field("args", $.attribute_arguments)),
				),
			),
		attribute_arguments: ($) => bracketed($, "(", ")", "_attribute_items"),
		...commaList(
			"_attribute_items",
			($, gapped) => visibleVariant($, "attribute_argument", gapped),
		),
		...gapVariants(
			"attribute_argument",
			($, gapped) =>
				choice(
					expr($, gapped),
					seq(
						field("name", $.identifier),
						afterEquals($, "value", expr($, gapped)),
					),
				),
		),
		// shared prefix, so attributes on a loop and on a binding never conflict
		_attributes: ($) =>
			repeat1(seq(field("attribute", $.attribute), newlines($))),

		// --- tests ---
		test_declaration: ($) =>
			seq("test", field("name", $.static_text), field("body", $.test_body)),
		...trailingGap("test_declaration"),
		test_body: ($) => bracketed($, "{", "}", "_block_items"),
		// valid in any statement position; the resolver rejects it outside tests
		...gapVariants(
			"expect_statement",
			($, gapped) =>
				seq("expect", newlines($), field("value", expr($, gapped))),
		),

		// --- statements ---
		block_expression: ($) => bracketed($, "{", "}", "_block_items"),
		...newlineList(
			"_block_items",
			($, gapped) => field("item", variant($, "_statement", gapped)),
			semicolon,
		),
		...gapVariants(
			"_statement",
			($, gapped) =>
				choice(variant($, "_nonexpression_statement", gapped), expr($, gapped)),
		),
		...gapVariants(
			"_nonexpression_statement",
			($, gapped) => anyOf($, STATEMENTS, gapped),
		),
		// Cover grammar: the target parses as an expression; the resolver checks it
		// is an irrefutable pattern (`(a, b) = p`, `User { name, .. } = u`).
		...gapVariants("local_binding", ($, gapped) =>
			seq(
				optional($._attributes),
				recModifier(),
				field("target", $._postfix_level),
				optional(afterColon($, "type_ann", $.type_expression)),
				"=",
				newlines($),
				field("value", expr($, gapped)),
			)),
		...gapVariants(
			"local_function",
			($, gapped) =>
				seq(
					optional($._attributes),
					visibleVariant($, "function_declaration", gapped),
				),
		),
		// `^total += x`, `^xs[i] = v`: a successive value, not shared mutable storage
		...gapVariants(
			"update_statement",
			($, gapped) =>
				choice(
					variant($, "_closed_update", gapped),
					variant($, "_open_update", gapped),
				),
		),
		...gapVariants(
			"_closed_update",
			($, gapped) => updateRule($, variant($, "_closed_expression", gapped)),
		),
		...gapVariants(
			"_open_update",
			($, gapped) => updateRule($, variant($, "_open_expression", gapped)),
		),
		// `x in xs => body`, `x in xs while c => body`, `while c => body`.
		// Loops are `()`; `#shrinking(m)` names the termination measure.
		...gapVariants("loop_statement", ($, gapped) =>
			seq(
				optional($._attributes),
				choice(
					seq(
						field("pattern", $._postfix_level),
						$._in_nl,
						field("iterable", $._pipe_level),
						optional(seq($._while_nl, field("condition", $._pipe_level))),
					),
					seq($._while_nl, field("condition", $._pipe_level)),
				),
				$._arrow_nl,
				field("body", variant($, "_statement", gapped)),
			)),

		// --- expressions ---
		// Dangling else is settled by the grammar: `else` may only follow a closed
		// branch (one whose right edge is not an else-less `if`), so it belongs to
		// the innermost `if`. Without `else` the then-branch must be `()`.
		...gapVariants(
			"expression",
			($, gapped) =>
				choice(
					variant($, "_closed_expression", gapped),
					variant($, "_open_expression", gapped),
				),
		),
		...gapVariants("_closed_expression", ($, gapped) =>
			choice(
				alias(variant($, "_matched_if", gapped), $.if_expression),
				alias(variant($, "_matched_return", gapped), $.return_expression),
				alias(variant($, "_matched_lambda", gapped), $.lambda_expression),
				variant($, "_pipe_level", gapped),
			)),
		...gapVariants("_open_expression", ($, gapped) =>
			choice(
				alias(variant($, "_unmatched_if", gapped), $.if_expression),
				alias(variant($, "_unmatched_return", gapped), $.return_expression),
				alias(variant($, "_unmatched_lambda", gapped), $.lambda_expression),
			)),
		if_expression: ($) => $._unmatched_if,
		...gapVariants("_matched_if", ($, gapped) =>
			seq(
				ifHead($),
				field("then_value", eitherVariant($, "_closed_branch")),
				elsePart($),
				field("else_value", variant($, "_closed_branch", gapped)),
			)),
		...gapVariants("_unmatched_if", ($, gapped) =>
			choice(
				seq(ifHead($), field("then_value", variant($, "_branch", gapped))),
				seq(
					ifHead($),
					field("then_value", eitherVariant($, "_closed_branch")),
					elsePart($),
					field("else_value", variant($, "_open_branch", gapped)),
				),
			)),
		...gapVariants(
			"_branch",
			($, gapped) =>
				choice(
					variant($, "_closed_branch", gapped),
					variant($, "_open_branch", gapped),
				),
		),
		...gapVariants("_closed_branch", ($, gapped) =>
			choice(
				variant($, "_closed_expression", gapped),
				alias(variant($, "_closed_update", gapped), $.update_statement),
			)),
		...gapVariants("_open_branch", ($, gapped) =>
			choice(
				variant($, "_open_expression", gapped),
				alias(variant($, "_open_update", gapped), $.update_statement),
			)),
		// leaves the innermost `fn`; no value means `()`
		return_expression: ($) => $._matched_return,
		...gapVariants("_matched_return", ($, gapped) =>
			choice(
				gapped ? seq("return", gap($)) : "return",
				seq("return", field("value", variant($, "_closed_expression", gapped))),
			)),
		...gapVariants(
			"_unmatched_return",
			($, gapped) =>
				seq("return", field("value", variant($, "_open_expression", gapped))),
		),
		lambda_expression: ($) => $._matched_lambda,
		...gapVariants(
			"_matched_lambda",
			($, gapped) => lambdaRule($, variant($, "_closed_expression", gapped)),
		),
		...gapVariants(
			"_unmatched_lambda",
			($, gapped) => lambdaRule($, variant($, "_open_expression", gapped)),
		),

		// Postfix at pipe level: `xs |> f($) case { ... } |> g($)`.
		// Operator subjects need parens: `(a + b) case { ... }`.
		case_expression: ($) =>
			seq(
				field("subject", eitherVariant($, "_case_subject")),
				"case",
				newlines($),
				field("body", $._case_arms),
			),
		...trailingGap("case_expression"),
		...gapVariants("_case_subject", ($, gapped) =>
			choice(
				alias(variant($, "pipe_binary", gapped), $.binary_expression),
				variant($, "case_expression", gapped),
				variant($, "_postfix_level", gapped),
			)),
		_case_arms: ($) => bracketed($, "{", "}", "_match_items"),
		...newlineList(
			"_match_items",
			($, gapped) => visibleVariant($, "match_arm", gapped),
			comma,
		),
		// `.. =>` (the remaining variants) is deliberate incompleteness, not `_ =>`:
		// the totality checker names the variants it covers. A guard belongs to the
		// whole arm.
		...gapVariants("match_arm", ($, gapped) =>
			seq(
				choice(
					seq(
						field("pattern", $._pattern),
						optional(seq($._if_nl, field("guard", $.expression))),
					),
					"..",
				),
				$._arrow_nl,
				field("value", expr($, gapped)),
			)),

		// --- operator ladder; levels are hidden ---
		...gapVariants("_pipe_level", ($, gapped) =>
			choice(
				alias(variant($, "pipe_binary", gapped), $.binary_expression),
				visibleVariant($, "case_expression", gapped),
				variant($, "_or_level", gapped),
			)),
		...gapVariants("pipe_binary", ($, gapped) =>
			seq(
				field("lhs", eitherVariant($, "_pipe_level")),
				field("op", "|>"),
				newlines($),
				field("rhs", variant($, "_or_level", gapped)),
			)),
		...binaryLevel({
			level: "_or_level",
			node: "or_binary",
			tighter: "_and_level",
			ops: ["or"],
			leading: true,
		}),
		...binaryLevel({
			level: "_and_level",
			node: "and_binary",
			tighter: "_compare_level",
			ops: ["and"],
			leading: true,
		}),
		// non-associative: `a < b < c` does not parse
		...gapVariants("_compare_level", ($, gapped) =>
			choice(
				alias(variant($, "compare_binary", gapped), $.binary_expression),
				visibleVariant($, "is_expression", gapped),
				variant($, "_range_level", gapped),
			)),
		...gapVariants("compare_binary", ($, gapped) =>
			binary(
				$,
				$._range_level,
				choice("==", "!=", "<", ">", "<=", ">="),
				variant($, "_range_level", gapped),
			)),
		// `stack is [..rest, top]`: its names scope over the rest of an `and`
		// chain, the `then` branch, or a loop body
		is_expression: ($) =>
			seq(
				field("value", $._range_level),
				"is",
				newlines($),
				field("pattern", $._pattern),
			),
		...trailingGap("is_expression"),
		// `a..<b`, `a..=b`: non-associative, both ends required
		...binaryLevel({
			level: "_range_level",
			node: "range_expression",
			tighter: "_bit_level",
			ops: ["..<", "..="],
			assoc: false,
			visible: "range_expression",
		}),
		// tighter than comparison: `a & m == 0` is `(a & m) == 0`; mixing needs parens (resolver)
		...binaryLevel({
			level: "_bit_level",
			node: "bit_binary",
			tighter: "_add_level",
			ops: ["&", "|", "xor", "<<", ">>"],
		}),
		...binaryLevel({
			level: "_add_level",
			node: "add_binary",
			tighter: "_mul_level",
			ops: ["+", "-"],
		}),
		...binaryLevel({
			level: "_mul_level",
			node: "mul_binary",
			tighter: "_unary_level",
			ops: ["*", "/", "mod"],
		}),
		// `not a == b` is `(not a) == b`
		...gapVariants(
			"_unary_level",
			($, gapped) =>
				choice(
					visibleVariant($, "unary_expression", gapped),
					variant($, "_postfix_level", gapped),
				),
		),
		...gapVariants("unary_expression", ($, gapped) =>
			seq(
				field("op", choice("-", "not", "~")),
				newlines($),
				field("operand", variant($, "_unary_level", gapped)),
			)),

		// --- postfix chain ---
		// Suffixes stay flat. After a newline gap only `.` and `@` continue the
		// chain; `x⏎.f` is one expression (prec 1), so a separate `.f` statement
		// (an inferred field) needs a `;` before it.
		_postfix_level: ($) => choice($._primary, $.postfix_expression),
		postfix_expression: ($) => $._chain,
		_same_suffix: ($) =>
			choice(
				$.record_body,
				$.call_suffix,
				$.index_suffix,
				$._line_suffix,
				$.try_suffix,
			),
		_line_suffix: ($) =>
			choice(
				$.update_suffix,
				$.field_suffix,
				$.tuple_index_suffix,
				$.method_suffix,
			),
		field_suffix: ($) => seq(".", field("field", $.field_name)),
		// `t.0.1`
		tuple_index_suffix: ($) => seq(".", field("index", $.tuple_index)),
		tuple_index: () => token.immediate(/0|[1-9][0-9]*/),
		// `x@len()`; `x@Shape::method` picks between two shapes' methods
		method_suffix: ($) => seq("@", field("method", $.path)),
		_base_gap: ($) => seq($._primary, gap($)),
		_chain: ($) =>
			choice(
				seq(field("base", $._primary), $._same_suffix),
				prec(1, seq(field("base", $._base_gap), $._line_suffix)),
				seq($._chain, $._same_suffix),
				prec(1, seq($._chain_gap, $._line_suffix)),
			),
		_chain_gap: ($) => seq($._chain, gap($)),
		_g__postfix_level: ($) =>
			choice($._base_gap, alias($._chain_gap, $.postfix_expression)),
		try_suffix: () => "?",
		call_suffix: ($) => bracketed($, "(", ")", "_call_items"),
		...commaList(
			"_call_items",
			($, gapped) =>
				field(
					"arg",
					choice(expr($, gapped), visibleVariant($, "inout_argument", gapped)),
				),
		),
		// `f(^cache, 1)`
		...gapVariants(
			"inout_argument",
			($, gapped) =>
				seq("^", field("target", variant($, "_postfix_level", gapped))),
		),
		// type application (`id[Int](x)`) or indexing (`xs[i]`); the resolver decides
		index_suffix: ($) => seq("[", newlines($), $._index_items, "]"),
		...commaList(
			"_index_items",
			($, gapped) => field("index", expr($, gapped)),
		),
		field_name: ($) => reserved("field", $.identifier),

		// --- primary ---
		_primary: ($) =>
			choice(
				$.block_expression,
				$._literal,
				$.path,
				$.pipe_hole,
				$.wildcard, // binding target or `_ { ... }` only
				$.unit,
				$.list_expression,
				$.map_expression,
				$.tuple_expression,
				$.parenthesized_expression,
				$.inferred_field,
				$.inferred_update,
			),
		// `bind(m, .level)`, `map(pairs, .0)`: a field or tuple element of a type the checker
		// infers
		inferred_field: ($) =>
			seq(
				".",
				choice(
					field("field", $.field_name),
					field("index", $.tuple_index),
				),
			),
		unit: ($) => seq("(", $._nl_rparen),
		parenthesized_expression: ($) =>
			seq(
				"(",
				newlines($),
				field("value", eitherVariant($, "expression")),
				")",
			),
		tuple_expression: ($) =>
			seq(
				"(",
				newlines($),
				field("element", $.expression),
				",",
				newlines($),
				$._tuple_items,
				")",
			),
		...commaList(
			"_tuple_items",
			($, gapped) => field("element", expr($, gapped)),
		),
		list_expression: ($) => bracketed($, "[", "]", "_list_items"),
		...commaList(
			"_list_items",
			($, gapped) =>
				choice(expr($, gapped), visibleVariant($, "spread_element", gapped)),
		),
		// `..base` in lists; a bare `..` only in binding targets.
		spread_element: ($) => seq("..", optional(field("base", $.expression))),
		_g_spread_element: ($) =>
			choice(seq("..", gap($)), seq("..", field("base", $._g_expression))),
		map_expression: ($) => bracketed($, "#[", "]", "_map_items"),
		...commaList(
			"_map_items",
			($, gapped) => visibleVariant($, "map_entry", gapped),
		),
		...gapVariants(
			"map_entry",
			($, gapped) =>
				seq(
					field("key", $.expression),
					$._arrow_nl,
					field("value", expr($, gapped)),
				),
		),
		// Construction only. Resolve the name as a constructor in the type checker.
		record_body: ($) => bracketed($, "{", "}", "_record_items"),
		...newlineList(
			"_record_items",
			($, gapped) => visibleVariant($, "record_field", gapped),
			comma,
		),
		...gapVariants("record_field", ($, gapped) => {
			const name = field("name", $.field_name);
			return choice(
				seq(
					name,
					field("op", choice(...ASSIGN_OPS)),
					newlines($),
					field("value", expr($, gapped)),
				),
				gapped ? seq(name, gap($)) : name,
				gapped
					? seq(alias("..", $.spread_element), gap($))
					: alias("..", $.spread_element),
			);
		}),

		// Both forms have identical path syntax and line continuation rules.
		inferred_update: ($) => seq(".", $.update_body),
		update_suffix: ($) => seq(".", $.update_body),
		update_body: ($) => seq("{", newlines($), $._update_items, "}"),
		...newlineList(
			"_update_items",
			($, gapped) => visibleVariant($, "update_field", gapped),
			comma,
		),
		...gapVariants("update_field", ($, gapped) =>
			seq(
				field("target", $.update_path),
				field("op", choice(...ASSIGN_OPS)),
				newlines($),
				field("value", expr($, gapped)),
			)),
		update_path: ($) => seq($.field_name, repeat(seq(".", $.field_name))),

		// --- functions ---
		// Parameters may be any irrefutable pattern; in `|...|` lambdas an
		// or-pattern needs parens, since `|` closes the list.
		lambda_parameters: ($) =>
			bracketList($, "(", ")", field("param", $.lambda_parameter)),
		lambda_parameter: ($) =>
			seq(
				optional(field("inout", alias("^", $.inout))),
				field("pattern", $._pattern),
				optional(afterColon($, "type_ann", $.type_expression)),
			),
		bar_parameters: ($) =>
			choice(
				"||",
				seq(
					"|",
					newlines($),
					separated($, field("param", $.bar_parameter)),
					optional(","),
					newlines($),
					"|",
				),
			),
		bar_parameter: ($) =>
			seq(
				optional(field("inout", alias("^", $.inout))),
				field("pattern", $._as_level),
				optional(afterColon($, "type_ann", $.type_expression)),
			),

		// --- patterns ---
		_pattern: ($) => choice($.or_pattern, $._as_level),
		_as_level: ($) => choice($.as_pattern, $._atomic_pattern),
		or_pattern: ($) =>
			seq(
				field("alternative", $._as_level),
				repeat1(seq("|", newlines($), field("alternative", $._as_level))),
			),
		as_pattern: ($) =>
			seq(
				field("pattern", $._atomic_pattern),
				"as",
				field("binding", $.identifier),
			),
		_atomic_pattern: ($) =>
			choice(
				$.range_pattern,
				$._pattern_literal,
				$.negative_literal,
				$.unit,
				$.wildcard,
				$.path_pattern,
				$.list_pattern,
				$.tuple_pattern,
				$.record_pattern,
				$.parenthesized_pattern,
			),
		// `Some(x)`, `Move { dx, dy }`, `User { name, .. }`, `x`
		path_pattern: ($) =>
			seq(
				field("constructor", $.path),
				optional(choice(
					seq(
						"(",
						newlines($),
						choice(
							seq(
								separated($, field("payload", $._pattern)),
								optional(seq(",", newlines($), $.rest_pattern)),
							),
							$.rest_pattern,
						),
						$._nl_rparen,
					),
					field("fields", $.record_pattern),
				)),
			),
		// no interpolation in patterns
		_pattern_literal: ($) =>
			choice(
				$.percent_literal,
				$.int_literal,
				$.float_literal,
				$.char_literal,
				$.static_text,
				$.raw_text,
			),
		negative_literal: ($) =>
			seq(
				"-",
				field(
					"value",
					choice($.int_literal, $.float_literal, $.percent_literal),
				),
			),
		// `'a'..='z'`, `0..<10`, `-5..=5`
		range_pattern: ($) =>
			seq(
				field("start", $._range_bound),
				field("op", choice("..<", "..=")),
				field("end", $._range_bound),
			),
		_range_bound: ($) =>
			choice($.int_literal, $.negative_literal, $.char_literal),
		// `[first, ..mid, last]`: at most one rest, anywhere
		list_pattern: ($) =>
			seq(
				"[",
				newlines($),
				optional(seq(
					choice(
						seq(
							separated($, $._pattern),
							optional(
								seq(
									",",
									newlines($),
									$.rest_pattern,
									repeat(seq(",", newlines($), $._pattern)),
								),
							),
						),
						seq($.rest_pattern, repeat(seq(",", newlines($), $._pattern))),
					),
					newlines($),
				)),
				"]",
			),
		...tupleRules("tuple_pattern", "_pattern"),
		parenthesized_pattern: ($) =>
			seq("(", newlines($), field("value", $._pattern), $._nl_rparen),
		// nameless: the type comes from the scrutinee
		record_pattern: ($) =>
			seq(
				"{",
				newlines($),
				optional(seq(
					choice(
						seq(
							separated($, $.record_pattern_field),
							optional(seq(",", newlines($), "..")),
						),
						"..",
					),
					newlines($),
				)),
				"}",
			),
		record_pattern_field: ($) =>
			choice(
				seq(
					field("name", $.field_name),
					"=",
					newlines($),
					field("value", $._pattern),
				),
				field("name", $.field_name),
			),
		rest_pattern: ($) => seq("..", optional(field("binding", $.identifier))), // last only

		// --- types ---
		// `T::Output` is a plain path; the resolver makes it a projection when T is
		// a type parameter. projection_type disambiguates between several impls.
		type_expression: ($) =>
			choice(
				$.function_type,
				$.wildcard,
				$.projection_type,
				$._concrete_type_head,
			),
		// `T@Mul::Output`, `T@std::ops::Mul::Output`, `T@Mul[F32]::Output`. Without
		// shape args the last segment is the member (resolver splits the path).
		projection_type: ($) =>
			seq(
				field("self", $.path_or_applied),
				"@",
				choice(
					seq(
						field("shape", $.path),
						field("args", $.type_argument_list),
						token.immediate("::"),
						field("name", $.identifier),
					),
					field("member_path", alias($._qualified_path, $.path)),
				),
			),
		// a path with at least one `::` segment
		_qualified_path: ($) =>
			seq(
				field("head", $.identifier),
				repeat1(seq(token.immediate("::"), field("segment", $.identifier))),
			),
		variadic_type: ($) => seq("...", field("item", $.type_expression)), // parameters and type args only
		inout_type: ($) => seq("^", field("type", $.type_expression)), // `fn(^Lru, Int) -> Int`
		// no record_type here: records are nominal
		_concrete_type_head: ($) =>
			choice($.path_or_applied, $.unit, $.tuple_type, $.parenthesized_type),
		path_or_applied: ($) =>
			seq(
				field("constructor", $.path),
				optional(field("args", $.type_argument_list)),
			),
		type_argument_list: ($) =>
			nonEmptyList(
				$,
				"[",
				$._nl_rsquare,
				choice($.type_expression, $.variadic_type),
			),
		// `->` and `->!` stay distinct for the effect checker; the arrow is required.
		function_type: ($) =>
			seq(
				"fn",
				bracketList(
					$,
					"(",
					")",
					field(
						"param",
						choice($.type_expression, $.variadic_type, $.inout_type),
					),
				),
				field("arrow", choice("->", "->!")),
				newlines($),
				field("result", $.type_expression),
			),
		record_type: ($) => bracketed($, "{", "}", "_record_type_items"),
		...newlineList(
			"_record_type_items",
			($, gapped) => visibleVariant($, "record_type_field", gapped),
			comma,
		),
		// `count : Int = 0`: a field a literal may omit
		...gapVariants("record_type_field", ($, gapped) =>
			seq(
				attributes($),
				field("name", $.field_name),
				afterColon($, "type_ann", $.type_expression),
				optionalDefault($, "default", gapped),
			)),
		...tupleRules("tuple_type", "type_expression"),
		parenthesized_type: ($) =>
			seq("(", newlines($), field("value", $.type_expression), $._nl_rparen),

		// --- constraints ---
		// `T : Eq + Into[Int]`; also derive and shape parents
		constraint_sum: ($) =>
			prec.left(
				separated(
					$,
					field("shape", choice($.path_or_applied, $.shape_output)),
					"+",
				),
			),
		// `Add[T] -> O` binds the shape's associated type; tighter than `+`
		shape_output: ($) =>
			seq(
				field("shape", $.path_or_applied),
				$._thin_arrow_nl,
				choice(
					field("output", $._output_type),
					field("bindings", $.associated_bindings),
				),
			),
		_output_type: ($) => choice($.wildcard, $._concrete_type_head),
		// `(Item = Int, Key = Text)`
		associated_bindings: ($) =>
			nonEmptyList($, "(", $._nl_rparen, $.associated_binding),
		associated_binding: ($) =>
			seq(
				field("name", $.identifier),
				afterEquals($, "type", $.type_expression),
			),

		// --- literals ---
		_literal: ($) =>
			choice(
				$.percent_literal,
				$.int_literal,
				$.float_literal,
				$.char_literal,
				$.text,
				$.multiline_text,
				$.raw_text,
			),
		// `1.5%`, `1.5` and `1` share a prefix, so these three rules stay in this order.
		percent_literal: () =>
			token(new RustRegex(`(?:${DEC_POINT}|${DEC})${EXPONENT}?%`)),
		// without a point, an exponent or suffix is required: `1e9`, `1F32`
		float_literal: () =>
			token(
				new RustRegex(
					`(?:(?:${DEC_POINT}${EXPONENT}?|${DEC}${EXPONENT})${FLOAT_SUFFIX}?|${DEC}${FLOAT_SUFFIX})`,
				),
			),
		int_literal: () =>
			token(
				new RustRegex(
					`(?:0[bB]${BIN}|0[oO]${OCT}|0[xX]${HEX}|${DEC})${INT_SUFFIX}`,
				),
			),
		char_literal: () =>
			token(new RustRegex(`'(?:[^'\\\\\\r\\n]|\\\\${ESCAPE_BODY})'`)),

		// Text tokens are immediate: no comments or newlines inside. `{` starts an
		// interpolation (`"a {x}"`); `\{` is a literal brace. static_text has none.
		text: ($) =>
			seq(
				'"',
				repeat(choice($.text_content, $.escape_sequence, $.interpolation)),
				token.immediate('"'),
			),
		text_content: () => token.immediate(prec(2, /[^"\\\r\n{]+/)),
		static_text: ($) =>
			seq(
				'"',
				repeat(
					choice(
						alias($.text_content, $.static_text_content),
						$.escape_sequence,
					),
				),
				token.immediate('"'),
			),
		// `"""` ends its line and the closing `"""` starts its own (resolver), which
		// also strips the closing indentation.
		// The first line break is part of the opening token: between two tokens a comment
		// could stand, and none may here. `""` is the empty text.
		multiline_text: ($) =>
			seq(
				alias(token(/"""[ \t]*\r?\n[ \t]*/), '"""'),
				repeat(
					choice(
						$.multiline_content,
						$._multiline_newline,
						$.escape_sequence,
						$.interpolation,
					),
				),
				token.immediate('"""'),
			),
		_multiline_newline: () => token.immediate(/\r?\n[ \t]*/),
		multiline_content: () =>
			choice(token.immediate(prec(2, /[^"\\\r\n{]+/)), token.immediate(/""?/)),
		// `#"C:\dir\file"#`: no escapes or interpolation; cannot contain `"#`
		raw_text: () => token(/#"(?:[^"]|"+[^"#])*"+#/),
		interpolation: ($) =>
			seq(
				token.immediate("{"),
				newlines($),
				field("value", eitherVariant($, "expression")),
				"}",
			),
		escape_sequence: () => token.immediate(new RustRegex(`\\\\${ESCAPE_BODY}`)),

		// --- comments ---
		// Block comments do not nest: `/* a /* b */ c */` ends at the first `*/`.
		// `////` is a line comment; `/// x` is a doc comment.
		doc_comment: () => token(/\/\/\/(?:[^/\n][^\n]*)?/),
		line_comment: () => token(/\/\/[^\n]*/),
		block_comment: () => token(seq("/*", /[^*]*\*+([^/*][^*]*\*+)*/, "/")),

		// --- names and holes ---
		identifier: () =>
			token(new RustRegex("[_\\p{ID_Start}][\\p{ID_Continue}]*")),
		// `self` names the current module only; `Self` works in types and values
		path: ($) =>
			seq(
				field(
					"head",
					choice(
						$.identifier,
						alias("self", $.self),
						alias("Self", $.self_type),
					),
				),
				repeat(seq(token.immediate("::"), field("segment", $.identifier))),
			),
		// `xs |> map($, |x| x * 2)`: every `|>` right side holds exactly one `$`
		pipe_hole: () => "$",
		wildcard: () => "_",

		// --- factored punctuation (mask-50): one hidden rule per `token + newlines` ---
		_arrow_nl: ($) => seq("=>", newlines($)),
		_thin_arrow_nl: ($) => seq("->", newlines($)),
		_if_nl: ($) => seq("if", newlines($)),
		_then_nl: ($) => seq("then", newlines($)),
		_while_nl: ($) => seq("while", newlines($)),
		_in_nl: ($) => seq("in", newlines($)),
		_nl_rparen: ($) => seq(newlines($), ")"),
		_nl_rsquare: ($) => seq(newlines($), "]"),
	},
});
