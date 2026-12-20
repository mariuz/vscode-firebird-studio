/**
 * VS Code SignatureHelpProvider for Firebird SQL built-in functions and connected stored
 * procedures/UDFs. Delegates parsing and catalog lookup to signature-model.ts.
 */

import {
  MarkdownString,
  ParameterInformation,
  Position,
  Range,
  SignatureHelp,
  SignatureHelpProvider as VSSignatureHelpProvider,
  SignatureInformation,
  TextDocument,
} from "vscode";
import { FirebirdSchema } from "../interfaces";
import { resolveSignatureHelp } from "./signature-model";

export class SqlSignatureHelpProvider implements VSSignatureHelpProvider {
  constructor(
    private readonly schemaProvider?: { provideSchema: (doc: TextDocument) => Thenable<FirebirdSchema> }
  ) {}

  public async provideSignatureHelp(
    document: TextDocument,
    position: Position
  ): Promise<SignatureHelp | undefined> {
    // Limit lookback to keep keystrokes fast even in huge SQL scripts.
    const startLine = Math.max(0, position.line - 40);
    const textBeforeCursor = document.getText(new Range(new Position(startLine, 0), position));

    let procedures;
    if (this.schemaProvider) {
      try {
        const schema = await this.schemaProvider.provideSchema(document);
        procedures = schema?.procedures;
      } catch {
        // Built-in Firebird function signatures still work without an active connection.
      }
    }

    const resolved = resolveSignatureHelp(textBeforeCursor, procedures);
    if (!resolved) {
      return undefined;
    }

    const help = new SignatureHelp();
    help.signatures = resolved.signatures.map(spec => {
      const info = new SignatureInformation(spec.label, new MarkdownString(spec.documentation));
      info.parameters = spec.parameters.map(
        p => new ParameterInformation(p.label, p.documentation ? new MarkdownString(p.documentation) : undefined)
      );
      return info;
    });
    help.activeSignature = resolved.activeSignature;
    help.activeParameter = resolved.activeParameter;
    return help;
  }
}
