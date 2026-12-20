import { Disposable, languages, TextDocument, workspace } from "vscode";
import { CompletionProvider } from "./completionProvider";
import { HoverProvider } from "./hoverProvider";
import { SqlDocumentSymbolProvider } from "./documentSymbolProvider";
import { SqlDefinitionProvider, DdlDocumentProvider } from "./definitionProvider";
import { SqlFormattingProvider } from "./formattingProvider";
import { SqlSignatureHelpProvider } from "./signatureHelpProvider";
import { SqlCodeLensProvider } from "./codeLensProvider";
import { DDL_SCHEME } from "./definition-model";
import { FirebirdSchema, Schema } from "../interfaces";

export default class LanguageServer implements Disposable {
  private subscriptions: Disposable[];
  private schemaHandler?: (doc: TextDocument) => Thenable<FirebirdSchema>;
  private connectionLabelHandler?: (doc: TextDocument) => string | undefined;
  private completionProvider: CompletionProvider;
  private hoverProvider: HoverProvider;
  private signatureHelpProvider: SqlSignatureHelpProvider;
  private codeLensProvider: SqlCodeLensProvider;

  constructor() {
    this.subscriptions = [];

    this.completionProvider = new CompletionProvider(
      {
        provideSchema: doc => {
          if (this.schemaHandler) {
            return this.schemaHandler(doc);
          } else {
            return Promise.resolve({} as Schema.Database);
          }
        }
      },
      // Read per call, so changing the setting applies to the next keystroke.
      () => workspace.getConfiguration("firebird").get("intelliSense.completionTimeoutMs")
    );

    // Shares the completion provider's schema handler: one cache, two providers, no extra queries.
    this.hoverProvider = new HoverProvider({
      provideSchema: doc =>
        this.schemaHandler ? this.schemaHandler(doc) : Promise.resolve({} as Schema.Database),
    });

    this.signatureHelpProvider = new SqlSignatureHelpProvider({
      provideSchema: doc =>
        this.schemaHandler ? this.schemaHandler(doc) : Promise.resolve({} as Schema.Database),
    });

    this.codeLensProvider = new SqlCodeLensProvider(
      () => workspace.getConfiguration("firebird").get<boolean>("editor.codeLens.enabled", true),
      doc => (this.connectionLabelHandler ? this.connectionLabelHandler(doc) : undefined)
    );

    // enable completion, hover, signature help, symbols, definition for file, untitled, and notebook cells
    const documentSelector = [
      { scheme: "file", language: "sql" },
      { scheme: "untitled", language: "sql" },
      { scheme: "vscode-notebook-cell", language: "sql" },
    ];
    this.subscriptions.push(languages.registerCompletionItemProvider(documentSelector, this.completionProvider, "*", "."));
    this.subscriptions.push(languages.registerHoverProvider(documentSelector, this.hoverProvider));
    this.subscriptions.push(languages.registerSignatureHelpProvider(documentSelector, this.signatureHelpProvider, "(", ","));
    // CodeLens applies to .sql / untitled editors (notebook cells already have native Run buttons).
    const editorSelector = [
      { scheme: "file", language: "sql" },
      { scheme: "untitled", language: "sql" },
    ];
    this.subscriptions.push(languages.registerCodeLensProvider(editorSelector, this.codeLensProvider));
    this.subscriptions.push(this.codeLensProvider);
    // Needs no schema and no connection — pure text analysis over the statement splitter.
    this.subscriptions.push(languages.registerDocumentSymbolProvider(documentSelector, new SqlDocumentSymbolProvider()));

    // F12 on a table name opens its generated DDL. The content provider is what gives those
    // generated documents a stable identity, so pressing F12 twice reuses one editor.
    this.subscriptions.push(languages.registerDefinitionProvider(documentSelector, new SqlDefinitionProvider({
      provideSchema: doc =>
        this.schemaHandler ? this.schemaHandler(doc) : Promise.resolve({} as Schema.Database),
    })));
    this.subscriptions.push(workspace.registerTextDocumentContentProvider(DDL_SCHEME, new DdlDocumentProvider()));

    // Formatting. Needs no schema and no connection either -- formatSQL() is pure text. Registered
    // for both whole-document and range so Shift+Alt+F, Format Selection, format-on-save and
    // format-on-type all work; the notebook-cell selector in the list above means a .fbnb cell
    // formats too, which the firebird.formatSql command could never do.
    const formattingProvider = new SqlFormattingProvider(
      () => workspace.getConfiguration("firebird").get("format.keywordCase"),
      () => workspace.getConfiguration("firebird").get("format.commaPlacement"),
      () => workspace.getConfiguration("firebird").get("format.clauseIndentation")
    );
    this.subscriptions.push(languages.registerDocumentFormattingEditProvider(documentSelector, formattingProvider));
    this.subscriptions.push(languages.registerDocumentRangeFormattingEditProvider(documentSelector, formattingProvider));
  }

  setSchemaHandler(schemaHandler: (doc: TextDocument) => Thenable<FirebirdSchema>) {
    this.schemaHandler = schemaHandler;
  }

  setConnectionLabelHandler(handler: (doc: TextDocument) => string | undefined) {
    this.connectionLabelHandler = handler;
  }

  refreshCodeLenses() {
    this.codeLensProvider.refresh();
  }

  dispose() {
    Disposable.from(...this.subscriptions).dispose();
  }
}
