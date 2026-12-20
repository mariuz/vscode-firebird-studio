import { ExtensionContext, TreeItem, TreeItemCollapsibleState, Uri } from "vscode";
import { join } from "path";
import { Constants } from "../config/constants";
import { getOptions } from "../config";
import { FirebirdTreeDataProvider } from "../firebirdTreeDataProvider";
import { NodeDatabase } from "./";
import { ConnectionOptions, FirebirdTree } from "../interfaces";
import { CredentialStore } from "../shared/credential-store";
import { logger } from "../logger/logger";

export class NodeHost implements FirebirdTree {
  constructor(
    private readonly host: string,
    private readonly dbList: Array<any>,
    private readonly subgroups: NodeHost[] = [],
    private readonly fullPath?: string,
    private readonly isExplicitGroup = false
  ) {}

  public getTreeItem(context: ExtensionContext): TreeItem {
    const isEmbedded = !this.isExplicitGroup && this.host === "(embedded)";
    const tooltipPrefix = this.isExplicitGroup ? "[GROUP]" : "[HOST]";
    const collapsibleState = getOptions().defaultGroupExpansion === "expanded"
      ? TreeItemCollapsibleState.Expanded
      : TreeItemCollapsibleState.Collapsed;
    return {
      label: isEmbedded ? "Embedded" : this.host,
      collapsibleState,
      contextValue: "host",
      tooltip: isEmbedded
        ? "[EMBEDDED] Local Firebird databases"
        : `${tooltipPrefix} ${this.fullPath ?? this.host}`,
      iconPath: {
        dark: Uri.file(join(context.extensionPath, "resources", "icons", "dark", isEmbedded ? "db-dark.svg" : "host-dark.svg")),
        light: Uri.file(join(context.extensionPath, "resources", "icons", "light", isEmbedded ? "db-light.svg" : "host-light.svg"))
      }
    };
  }

  public async getChildren(): Promise<FirebirdTree[]> {
    const dbNodes = this.dbList.map<NodeDatabase>(db => new NodeDatabase(db));
    return [...this.subgroups, ...dbNodes];
  }

  private collectAllDatabases(): Array<any> {
    const all = [...this.dbList];
    for (const sub of this.subgroups) {
      all.push(...sub.collectAllDatabases());
    }
    return all;
  }

  /* remove all databases on selected host/group (including nested subgroups) and refresh explorer view */
  public async removeHost(context: ExtensionContext, firebirdTreeDataProvider: FirebirdTreeDataProvider) {
    logger.info("Remove server start...");
    const connections = context.globalState.get<{ [key: string]: ConnectionOptions }>(Constants.ConectionsKey) || {};
    for (const db of this.collectAllDatabases()) {
      if (Object.keys(connections).indexOf(db.id) > -1) {
        delete connections[db.id];
        await CredentialStore.deletePassword(db.id);
        logger.debug(`Removed connection ${db.id}`);
      }
    }
    await context.globalState.update(Constants.ConectionsKey, connections);
    logger.info("Remove server end.");
    firebirdTreeDataProvider.refresh();
  }
}
