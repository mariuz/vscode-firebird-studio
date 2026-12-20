/**
 * VS Code CodeLensProvider for Firebird SQL editors. Delegates lens generation to
 * code-lens-model.ts and refreshes when settings or active/editor connections change.
 */

import {
  CodeLens,
  CodeLensProvider as VSCodeLensProvider,
  Event,
  EventEmitter,
  Range,
  TextDocument,
} from "vscode";
import { computeSqlCodeLenses } from "./code-lens-model";

export class SqlCodeLensProvider implements VSCodeLensProvider {
  private readonly changeEmitter = new EventEmitter<void>();
  public readonly onDidChangeCodeLenses: Event<void> = this.changeEmitter.event;

  constructor(
    private readonly isEnabled: () => boolean,
    private readonly getConnectionLabel: (doc: TextDocument) => string | undefined
  ) {}

  public refresh(): void {
    this.changeEmitter.fire();
  }

  public provideCodeLenses(document: TextDocument): CodeLens[] {
    const specs = computeSqlCodeLenses(document.getText(), {
      enabled: this.isEnabled(),
      connectionLabel: this.getConnectionLabel(document),
      documentUri: document.uri.toString(),
    });

    return specs.map(spec => {
      const pos = document.positionAt(spec.offset);
      const range = new Range(pos, pos);
      return new CodeLens(range, {
        title: spec.title,
        tooltip: spec.tooltip,
        command: spec.command,
        arguments: spec.arguments,
      });
    });
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}
