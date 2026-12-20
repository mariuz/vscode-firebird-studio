/**
 * Pure, VS-Code-free SQL signature-help engine for Firebird built-in functions and connected
 * database stored procedures/UDFs. Keeps parsing and catalog lookup completely unit-testable
 * without an Extension Host.
 */

import { Schema } from "../interfaces";

export interface FunctionParameterSpec {
  label: string;
  documentation?: string;
}

export interface FunctionSignatureSpec {
  name: string;
  label: string;
  documentation: string;
  parameters: FunctionParameterSpec[];
  /** When true, extra comma-separated arguments stay highlighted on the last parameter. */
  variadic?: boolean;
}

export interface ActiveCall {
  /** Normalized function/procedure name (may include a schema prefix like `SALES.CALC_TAX`). */
  name: string;
  /** Zero-based parameter index based on top-level commas inside the call. */
  activeParameter: number;
}

export interface ResolvedSignatureHelp {
  signatures: FunctionSignatureSpec[];
  activeSignature: number;
  activeParameter: number;
}

function sig(
  name: string,
  params: Array<[string, string?]>,
  returns: string,
  documentation: string,
  variadic = false
): FunctionSignatureSpec {
  const paramSpecs: FunctionParameterSpec[] = params.map(([label, doc]) =>
    doc ? { label, documentation: doc } : { label }
  );
  const paramList = paramSpecs.map(p => p.label).join(", ");
  return {
    name,
    label: `${name}(${paramList})${returns ? ` -> ${returns}` : ""}`,
    documentation,
    parameters: paramSpecs,
    variadic,
  };
}

/** Curated Firebird SQL built-in function signatures. */
export const FIREBIRD_BUILTIN_SIGNATURES: ReadonlyMap<string, FunctionSignatureSpec[]> = (() => {
  const list: FunctionSignatureSpec[] = [
    // Aggregate
    sig("COUNT", [["* | [DISTINCT] expr", "Rows or non-NULL values to count"]], "BIGINT", "Counts rows or non-NULL expression values."),
    sig("SUM", [["[DISTINCT] expr", "Numeric expression to sum"]], "NUMERIC", "Returns the sum of non-NULL values."),
    sig("AVG", [["[DISTINCT] expr", "Numeric expression to average"]], "NUMERIC", "Returns the arithmetic mean of non-NULL values."),
    sig("MIN", [["expr", "Comparable expression"]], "SAME", "Returns the minimum non-NULL value."),
    sig("MAX", [["expr", "Comparable expression"]], "SAME", "Returns the maximum non-NULL value."),
    sig("LIST", [
      ["[DISTINCT] expr", "Value to concatenate from each row"],
      ["separator", "Optional delimiter string (default ',')"],
    ], "BLOB SUB_TYPE TEXT", "Concatenates non-NULL values from a group into a single string."),

    // Conditional & null-handling
    sig("COALESCE", [
      ["expr1", "First candidate expression"],
      ["expr2", "Fallback expression if previous arguments are NULL"],
      ["...", "Additional fallback expressions"],
    ], "SAME", "Returns the first non-NULL argument.", true),
    sig("NULLIF", [
      ["expr1", "Primary expression"],
      ["expr2", "Value to compare against"],
    ], "SAME", "Returns NULL if expr1 = expr2, otherwise returns expr1."),
    sig("IIF", [
      ["condition", "Boolean search condition"],
      ["true_value", "Result when condition evaluates to TRUE"],
      ["false_value", "Result when condition evaluates to FALSE or UNKNOWN"],
    ], "SAME", "Inline conditional expression (shorthand for CASE WHEN ... THEN ... ELSE ... END)."),
    sig("DECODE", [
      ["expr", "Expression to compare"],
      ["search1", "First match value"],
      ["result1", "Result returned if expr = search1"],
      ["... [, default]", "Additional search/result pairs and optional default value"],
    ], "SAME", "Compares expr against search values and returns the matching result (or default/NULL).", true),
    sig("MAXVALUE", [
      ["expr1", "First expression"],
      ["expr2", "Second expression"],
      ["...", "Additional expressions"],
    ], "SAME", "Returns the greatest value among the given arguments.", true),
    sig("MINVALUE", [
      ["expr1", "First expression"],
      ["expr2", "Second expression"],
      ["...", "Additional expressions"],
    ], "SAME", "Returns the smallest value among the given arguments.", true),

    // String
    sig("SUBSTRING", [
      ["str FROM start [FOR length]", "Source string, 1-based start position, and optional length (or SIMILAR pattern)"],
    ], "VARCHAR", "Extracts a substring from a string or text BLOB."),
    sig("TRIM", [
      ["[[LEADING | TRAILING | BOTH] [chars] FROM] str", "Characters to remove (default space) and target string"],
    ], "VARCHAR", "Removes leading and/or trailing characters from a string."),
    sig("UPPER", [["str", "Input string"]], "VARCHAR", "Converts a string to uppercase."),
    sig("LOWER", [["str", "Input string"]], "VARCHAR", "Converts a string to lowercase."),
    sig("CHAR_LENGTH", [["str", "Input string"]], "INTEGER", "Returns the length of a string in characters."),
    sig("CHARACTER_LENGTH", [["str", "Input string"]], "INTEGER", "Returns the length of a string in characters."),
    sig("OCTET_LENGTH", [["str", "Input string"]], "INTEGER", "Returns the length of a string in bytes."),
    sig("BIT_LENGTH", [["str", "Input string"]], "INTEGER", "Returns the length of a string in bits."),
    sig("POSITION", [
      ["substr", "Substring to search for"],
      ["str", "String to search within"],
      ["start_pos", "Optional 1-based starting position"],
    ], "INTEGER", "Returns the 1-based position of substr in str, or 0 if not found."),
    sig("REPLACE", [
      ["str", "Source string"],
      ["find", "Substring to search for"],
      ["replacement", "Replacement string"],
    ], "VARCHAR", "Replaces all occurrences of find in str with replacement."),
    sig("LPAD", [
      ["str", "Source string"],
      ["length", "Target total character length"],
      ["pad_str", "Optional padding string (default space)"],
    ], "VARCHAR", "Left-pads str to length characters using pad_str."),
    sig("RPAD", [
      ["str", "Source string"],
      ["length", "Target total character length"],
      ["pad_str", "Optional padding string (default space)"],
    ], "VARCHAR", "Right-pads str to length characters using pad_str."),
    sig("LEFT", [
      ["str", "Source string"],
      ["length", "Number of leftmost characters"],
    ], "VARCHAR", "Returns the leftmost length characters of str."),
    sig("RIGHT", [
      ["str", "Source string"],
      ["length", "Number of rightmost characters"],
    ], "VARCHAR", "Returns the rightmost length characters of str."),
    sig("OVERLAY", [
      ["str PLACING replacement FROM start [FOR length]", "Replaces a slice of str starting at 1-based start"],
    ], "VARCHAR", "Replaces a portion of a string with another string."),
    sig("REVERSE", [["str", "Input string"]], "VARCHAR", "Reverses the characters of a string."),
    sig("ASCII_VAL", [["ch", "Single-character string"]], "SMALLINT", "Returns the ASCII code of the first character."),
    sig("ASCII_CHAR", [["code", "ASCII code (0-255)"]], "CHAR(1)", "Returns the single ASCII character for the given code."),
    sig("UNICODE_VAL", [["ch", "Single-character string"]], "INTEGER", "Returns the Unicode code point of the first character (Firebird 4+)."),
    sig("UNICODE_CHAR", [["code", "Unicode code point"]], "CHAR(1)", "Returns the character for a Unicode code point (Firebird 4+)."),
    sig("BASE64_ENCODE", [["val", "String or binary BLOB"]], "VARCHAR", "Encodes data as Base64 (Firebird 4+)."),
    sig("BASE64_DECODE", [["str", "Base64-encoded string"]], "VARBINARY", "Decodes a Base64 string (Firebird 4+)."),
    sig("HEX_ENCODE", [["val", "String or binary data"]], "VARCHAR", "Encodes binary data as uppercase hexadecimal (Firebird 4+)."),
    sig("HEX_DECODE", [["str", "Hexadecimal string"]], "VARBINARY", "Decodes a hexadecimal string into bytes (Firebird 4+)."),

    // Date & time
    sig("DATEADD", [
      ["amount", "Signed numeric interval to add (or `unit amount TO timestamp` syntax)"],
      ["unit", "YEAR, MONTH, WEEK, DAY, HOUR, MINUTE, SECOND, or MILLISECOND"],
      ["datetime", "Base DATE, TIME, or TIMESTAMP"],
    ], "DATE/TIME/TIMESTAMP", "Adds a signed interval to a date/time value. Also accepts DATEADD(amount unit TO datetime)."),
    sig("DATEDIFF", [
      ["unit", "YEAR, MONTH, WEEK, DAY, HOUR, MINUTE, SECOND, or MILLISECOND"],
      ["start_datetime", "Start DATE, TIME, or TIMESTAMP"],
      ["end_datetime", "End DATE, TIME, or TIMESTAMP"],
    ], "BIGINT", "Returns the number of unit boundaries crossed between start_datetime and end_datetime."),
    sig("EXTRACT", [
      ["part FROM datetime", "YEAR, MONTH, WEEK, DAY, WEEKDAY, YEARDAY, HOUR, MINUTE, SECOND, MILLISECOND, or TIMEZONE_HOUR/MINUTE"],
    ], "NUMERIC", "Extracts a date/time component from a DATE, TIME, or TIMESTAMP."),
    sig("FIRST_DAY", [
      ["OF unit FROM date", "WEEK, MONTH, or YEAR (Firebird 4+)"],
    ], "DATE", "Returns the first day of the given week, month, or year."),
    sig("LAST_DAY", [
      ["OF unit FROM date", "WEEK, MONTH, or YEAR (Firebird 4+)"],
    ], "DATE", "Returns the last day of the given week, month, or year."),

    // Math
    sig("ABS", [["n", "Numeric expression"]], "NUMERIC", "Returns the absolute value of n."),
    sig("ROUND", [
      ["n", "Numeric expression"],
      ["scale", "Optional decimal places (negative rounds left of decimal point)"],
    ], "NUMERIC", "Rounds n to the specified number of decimal places."),
    sig("TRUNC", [
      ["n", "Numeric expression"],
      ["scale", "Optional decimal places (default 0)"],
    ], "NUMERIC", "Truncates n toward zero to the specified number of decimal places."),
    sig("MOD", [
      ["dividend", "Integer dividend"],
      ["divisor", "Integer divisor"],
    ], "BIGINT", "Returns the remainder of dividend divided by divisor."),
    sig("POWER", [
      ["base", "Base value"],
      ["exponent", "Exponent value"],
    ], "DOUBLE PRECISION", "Raises base to the power of exponent."),
    sig("SQRT", [["n", "Non-negative number"]], "DOUBLE PRECISION", "Returns the square root of n."),
    sig("CEIL", [["n", "Numeric expression"]], "BIGINT", "Returns the smallest integer greater than or equal to n."),
    sig("CEILING", [["n", "Numeric expression"]], "BIGINT", "Returns the smallest integer greater than or equal to n."),
    sig("FLOOR", [["n", "Numeric expression"]], "BIGINT", "Returns the largest integer less than or equal to n."),
    sig("EXP", [["n", "Exponent"]], "DOUBLE PRECISION", "Returns e raised to the power of n."),
    sig("LN", [["n", "Positive number"]], "DOUBLE PRECISION", "Returns the natural logarithm of n."),
    sig("LOG", [
      ["base", "Logarithm base"],
      ["n", "Positive number"],
    ], "DOUBLE PRECISION", "Returns the base-logarithm of n."),
    sig("LOG10", [["n", "Positive number"]], "DOUBLE PRECISION", "Returns the base-10 logarithm of n."),
    sig("SIGN", [["n", "Numeric expression"]], "SMALLINT", "Returns -1, 0, or 1 depending on the sign of n."),
    sig("RAND", [], "DOUBLE PRECISION", "Returns a pseudo-random number between 0 and 1."),

    // Type conversion, sequences, UUID, hashing & Firebird context
    sig("CAST", [
      ["expr AS data_type", "Expression and target Firebird SQL data type (e.g. CAST(x AS VARCHAR(50)))"],
    ], "data_type", "Explicitly converts an expression to another Firebird SQL data type."),
    sig("GEN_ID", [
      ["generator_name", "Name of the generator/sequence"],
      ["step", "Increment step (0 reads current value without incrementing)"],
    ], "BIGINT", "Increments a Firebird generator/sequence by step and returns the new value."),
    sig("GEN_UUID", [], "CHAR(16) CHARACTER SET OCTETS", "Generates a random RFC 4122 version 4 UUID."),
    sig("UUID_TO_CHAR", [["uuid", "16-byte OCTETS UUID"]], "CHAR(36)", "Formats a 16-byte binary UUID as a 36-character hex string."),
    sig("CHAR_TO_UUID", [["uuid_str", "36-character UUID string"]], "CHAR(16) CHARACTER SET OCTETS", "Converts a 36-character UUID string to a 16-byte binary UUID."),
    sig("HASH", [
      ["val", "Input value to hash"],
      ["algorithm", "Optional algorithm (e.g. MD5, SHA1, SHA256, SHA512 on Firebird 4+)"],
    ], "BIGINT | VARBINARY", "Computes a hash value for the given input."),
    sig("CRYPT_HASH", [
      ["val USING algorithm", "Input and hash algorithm: MD5, SHA1, SHA256, or SHA512 (Firebird 4+)"],
    ], "VARBINARY", "Computes a cryptographic digest using the specified algorithm."),
    sig("RDB$GET_CONTEXT", [
      ["namespace", "'SYSTEM', 'USER_SESSION', or 'USER_TRANSACTION'"],
      ["variable", "Context variable name (e.g. 'ENGINE_VERSION', 'CLIENT_ADDRESS')"],
    ], "VARCHAR(255)", "Reads a Firebird session, transaction, or system context variable."),
    sig("RDB$SET_CONTEXT", [
      ["namespace", "'USER_SESSION' or 'USER_TRANSACTION'"],
      ["variable", "Context variable name"],
      ["value", "String value to store (NULL deletes the variable)"],
    ], "INTEGER", "Sets or clears a Firebird user context variable (returns 1 if it existed, 0 otherwise)."),
    sig("RDB$ROLE_IN_USE", [["role_name", "Role name to check"]], "BOOLEAN", "Returns TRUE if the named role is active in the current session (Firebird 4+)."),
    sig("BIN_AND", [["n1", "First integer"], ["n2", "Second integer"], ["...", "Additional integers"]], "BIGINT", "Bitwise AND of integer arguments.", true),
    sig("BIN_OR", [["n1", "First integer"], ["n2", "Second integer"], ["...", "Additional integers"]], "BIGINT", "Bitwise OR of integer arguments.", true),
    sig("BIN_XOR", [["n1", "First integer"], ["n2", "Second integer"], ["...", "Additional integers"]], "BIGINT", "Bitwise XOR of integer arguments.", true),
    sig("BIN_NOT", [["n", "Integer value"]], "BIGINT", "Bitwise NOT of an integer."),
    sig("BIN_SHL", [["n", "Integer value"], ["shift", "Number of bits to shift left"]], "BIGINT", "Bitwise left shift."),
    sig("BIN_SHR", [["n", "Integer value"], ["shift", "Number of bits to shift right"]], "BIGINT", "Bitwise right shift."),
  ];

  const map = new Map<string, FunctionSignatureSpec[]>();
  for (const item of list) {
    const key = item.name.toUpperCase();
    const existing = map.get(key);
    if (existing) {
      existing.push(item);
    } else {
      map.set(key, [item]);
    }
  }
  return map;
})();

/** SQL keywords that can precede a `(` without being a function or procedure call. */
const NON_CALL_KEYWORDS = new Set([
  "SELECT", "WHERE", "AND", "OR", "NOT", "IN", "ON", "FROM", "JOIN", "VALUES", "SET", "AS",
  "CASE", "WHEN", "THEN", "ELSE", "HAVING", "OVER", "PARTITION", "ORDER", "BY", "GROUP",
  "EXISTS", "ANY", "ALL", "SOME", "UNION", "EXCEPT", "INTERSECT", "INTO", "TABLE", "VIEW",
  "CHECK", "PRIMARY", "FOREIGN", "UNIQUE", "REFERENCES", "INDEX", "RETURNS", "PROCEDURE",
  "FUNCTION", "TRIGGER", "USING", "RETURNING", "WITH", "BEGIN", "IF", "WHILE",
]);

const IDENT_BEFORE_PAREN_RE = /((?:"(?:""|[^"])+"|[A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\.\s*(?:"(?:""|[^"])+"|[A-Za-z_$][A-Za-z0-9_$]*))?)\s*$/;

function normalizeCallName(raw: string): string {
  return raw
    .split(".")
    .map(part => {
      const t = part.trim();
      if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
        return t.slice(1, -1).replace(/""/g, '"').toUpperCase();
      }
      return t.toUpperCase();
    })
    .join(".");
}

/**
 * Finds the innermost unclosed SQL function/procedure call surrounding the end of
 * `textBeforeCursor`, ignoring parentheses and commas inside strings and comments.
 */
export function findActiveCall(textBeforeCursor: string): ActiveCall | undefined {
  interface Frame {
    name?: string;
    commaCount: number;
  }

  const stack: Frame[] = [];
  let i = 0;
  // Track non-comment text buffer so `FUNC /* comment */ (` still sees `FUNC` right before `(`.
  let codeSoFar = "";

  while (i < textBeforeCursor.length) {
    const ch = textBeforeCursor[i];

    // Single-quoted string literal
    if (ch === "'") {
      codeSoFar += " ";
      i++;
      while (i < textBeforeCursor.length) {
        if (textBeforeCursor[i] === "'") {
          if (textBeforeCursor[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      const start = i;
      i++;
      while (i < textBeforeCursor.length) {
        if (textBeforeCursor[i] === '"') {
          if (textBeforeCursor[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      codeSoFar += textBeforeCursor.slice(start, i);
      continue;
    }

    // Line comment
    if (ch === "-" && textBeforeCursor[i + 1] === "-") {
      const end = textBeforeCursor.indexOf("\n", i + 2);
      if (end === -1) { break; }
      codeSoFar += " ";
      i = end + 1;
      continue;
    }

    // Block comment
    if (ch === "/" && textBeforeCursor[i + 1] === "*") {
      const end = textBeforeCursor.indexOf("*/", i + 2);
      if (end === -1) { break; }
      codeSoFar += " ";
      i = end + 2;
      continue;
    }

    if (ch === "(") {
      const match = IDENT_BEFORE_PAREN_RE.exec(codeSoFar);
      let callName: string | undefined;
      if (match) {
        const normalized = normalizeCallName(match[1]);
        const bare = normalized.includes(".") ? normalized.split(".").pop()! : normalized;
        if (!NON_CALL_KEYWORDS.has(bare)) {
          callName = normalized;
        }
      }
      stack.push({ name: callName, commaCount: 0 });
      codeSoFar += "(";
      i++;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 0) {
        stack.pop();
      }
      codeSoFar += ")";
      i++;
      continue;
    }

    if (ch === ",") {
      if (stack.length > 0) {
        stack[stack.length - 1].commaCount++;
      }
      codeSoFar += ",";
      i++;
      continue;
    }

    // A top-level statement terminator resets any unclosed parens from an earlier broken statement.
    if (ch === ";" && stack.length === 0) {
      codeSoFar = "";
      i++;
      continue;
    }

    codeSoFar += ch;
    i++;
  }

  for (let idx = stack.length - 1; idx >= 0; idx--) {
    if (stack[idx].name) {
      return {
        name: stack[idx].name!,
        activeParameter: stack[idx].commaCount,
      };
    }
  }
  return undefined;
}

function procedureToSignature(proc: Schema.Procedure): FunctionSignatureSpec {
  const displayName = proc.schema ? `${proc.schema}.${proc.name}` : proc.name;
  const inputs: FunctionParameterSpec[] = (proc.inputs ?? []).map(p => ({
    label: p.type ? `${p.name} ${p.type}` : p.name,
    documentation: p.type ? `Input parameter \`${p.name}\` (${p.type})` : `Input parameter \`${p.name}\``,
  }));
  const returns = proc.outputs && proc.outputs.length > 0
    ? `RETURNS (${proc.outputs.map(o => (o.type ? `${o.name} ${o.type}` : o.name)).join(", ")})`
    : "";
  const paramList = inputs.map(p => p.label).join(", ");
  return {
    name: displayName,
    label: `${displayName}(${paramList})${returns ? ` ${returns}` : ""}`,
    documentation: proc.description ?? `Stored procedure / routine \`${displayName}\``,
    parameters: inputs,
  };
}

/**
 * Resolves signature-help items for the active SQL call before the cursor, combining Firebird
 * built-in functions with any database procedures present in the cached schema.
 */
export function resolveSignatureHelp(
  textBeforeCursor: string,
  procedures?: Schema.Procedure[]
): ResolvedSignatureHelp | undefined {
  const active = findActiveCall(textBeforeCursor);
  if (!active) {
    return undefined;
  }

  const signatures: FunctionSignatureSpec[] = [];

  // 1. Check connected database stored procedures/UDFs first (supports schema-qualified names).
  if (procedures && procedures.length > 0) {
    const hasQualifier = active.name.includes(".");
    for (const proc of procedures) {
      const bareUpper = proc.name.toUpperCase();
      const qualifiedUpper = proc.schema ? `${proc.schema.toUpperCase()}.${bareUpper}` : bareUpper;
      if (hasQualifier ? qualifiedUpper === active.name : bareUpper === active.name) {
        signatures.push(procedureToSignature(proc));
      }
    }
  }

  // 2. Check built-in Firebird SQL functions (unqualified or `RDB$...`).
  if (!active.name.includes(".")) {
    const builtins = FIREBIRD_BUILTIN_SIGNATURES.get(active.name);
    if (builtins) {
      signatures.push(...builtins);
    }
  }

  if (signatures.length === 0) {
    return undefined;
  }

  const primary = signatures[0];
  let activeParameter = active.activeParameter;
  if (primary.parameters.length === 0) {
    activeParameter = 0;
  } else if (primary.variadic && activeParameter >= primary.parameters.length) {
    activeParameter = primary.parameters.length - 1;
  } else if (activeParameter >= primary.parameters.length) {
    activeParameter = primary.parameters.length - 1;
  }

  return {
    signatures,
    activeSignature: 0,
    activeParameter,
  };
}
