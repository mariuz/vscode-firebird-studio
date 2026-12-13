import * as assert from "assert";
import * as vscode from "vscode";
import {
  buildConnectionGroupTree,
  collectGroupConnections,
  parseGroupPath,
} from "../shared/connection-groups";
import { NodeHost } from "../nodes/node-host";
import { NodeDatabase } from "../nodes/node-database";
import { Constants } from "../config/constants";
import { CredentialStore } from "../shared/credential-store";
import { createMockContext } from "./mocks/vscode";
import { ConnectionOptions } from "../interfaces";

function conn(id: string, database: string, extra: Partial<ConnectionOptions> = {}): ConnectionOptions {
  return { id, host: "localhost", port: 3050, database, user: "SYSDBA", role: null, ...extra };
}

suite("Nested connection groups (mssql 1.48.0)", function () {
  test("parseGroupPath() trims segments and drops empty slashes", function () {
    assert.deepStrictEqual(parseGroupPath(undefined), []);
    assert.deepStrictEqual(parseGroupPath(""), []);
    assert.deepStrictEqual(parseGroupPath("  / / "), []);
    assert.deepStrictEqual(parseGroupPath("Production"), ["Production"]);
    assert.deepStrictEqual(parseGroupPath("Clients / Acme / Prod"), ["Clients", "Acme", "Prod"]);
    assert.deepStrictEqual(parseGroupPath("/Leading//Trailing/"), ["Leading", "Trailing"]);
  });

  test("buildConnectionGroupTree() nests '/' paths while keeping flat groups and host buckets untouched", function () {
    const tree = buildConnectionGroupTree({
      c1: conn("c1", "/db/acme-prod.fdb", { group: "Clients/Acme/Production" }),
      c2: conn("c2", "/db/acme-stage.fdb", { group: "Clients/Acme/Staging" }),
      c3: conn("c3", "/db/clients-shared.fdb", { group: "Clients" }),
      c4: conn("c4", "/db/local.fdb"),
      c5: conn("c5", "/db/emb.fdb", { embedded: true }),
    });

    assert.deepStrictEqual(
      tree.map(n => ({ label: n.label, explicit: n.isExplicitGroup })),
      [
        { label: "Clients", explicit: true },
        { label: "localhost", explicit: false },
        { label: "(embedded)", explicit: false },
      ]
    );

    const clients = tree[0];
    assert.strictEqual(clients.connections.length, 1);
    assert.strictEqual(clients.connections[0].id, "c3");
    assert.strictEqual(clients.subgroups.length, 1);

    const acme = clients.subgroups[0];
    assert.strictEqual(acme.label, "Acme");
    assert.strictEqual(acme.fullPath, "Clients/Acme");
    assert.deepStrictEqual(acme.subgroups.map(s => s.label), ["Production", "Staging"]);
    assert.strictEqual(acme.subgroups[0].fullPath, "Clients/Acme/Production");
    assert.strictEqual(acme.subgroups[0].connections[0].id, "c1");
    assert.deepStrictEqual(collectGroupConnections(clients).map(c => c.id), ["c3", "c1", "c2"]);
  });

  test("NodeHost renders nested subgroups before direct databases and removes entire subtree on removeHost()", async function () {
    const ctx = createMockContext() as unknown as vscode.ExtensionContext;
    CredentialStore.setContext(ctx);
    const saved = {
      c1: conn("c1", "/db/p.fdb", { group: "Clients/Acme" }),
      c2: conn("c2", "/db/root.fdb", { group: "Clients" }),
      keep: conn("keep", "/db/keep.fdb"),
    };
    await ctx.globalState.update(Constants.ConectionsKey, { ...saved });
    await CredentialStore.storePassword("c1", "pw1");
    await CredentialStore.storePassword("c2", "pw2");
    await CredentialStore.storePassword("keep", "pwKeep");

    const leaf = new NodeHost("Acme", [saved.c1], [], "Clients/Acme", true);
    const root = new NodeHost("Clients", [saved.c2], [leaf], "Clients", true);

    const item = root.getTreeItem(ctx);
    assert.strictEqual(item.label, "Clients");
    assert.strictEqual(item.tooltip, "[GROUP] Clients");
    assert.strictEqual(leaf.getTreeItem(ctx).tooltip, "[GROUP] Clients/Acme");

    const children = await root.getChildren();
    assert.strictEqual(children.length, 2);
    assert.ok(children[0] instanceof NodeHost);
    assert.ok(children[1] instanceof NodeDatabase);

    let refreshed = false;
    await root.removeHost(ctx, { refresh: () => { refreshed = true; } } as any);
    assert.strictEqual(refreshed, true);

    const remaining = ctx.globalState.get<Record<string, ConnectionOptions>>(Constants.ConectionsKey)!;
    assert.deepStrictEqual(Object.keys(remaining), ["keep"]);
    assert.strictEqual(await CredentialStore.getPassword("c1"), undefined);
    assert.strictEqual(await CredentialStore.getPassword("c2"), undefined);
    assert.strictEqual(await CredentialStore.getPassword("keep"), "pwKeep");
  });

  test("NodeHost formats default host and embedded buckets and tolerates empty globalState on removeHost()", async function () {
    const ctx = createMockContext() as unknown as vscode.ExtensionContext;
    CredentialStore.setContext(ctx);

    const embeddedHost = new NodeHost("(embedded)", [conn("e1", "/db/e.fdb", { embedded: true })]);
    const embItem = embeddedHost.getTreeItem(ctx);
    assert.strictEqual(embItem.label, "Embedded");
    assert.strictEqual(embItem.tooltip, "[EMBEDDED] Local Firebird databases");

    const plainHost = new NodeHost("db.internal", [conn("h1", "/db/h.fdb")]);
    const hostItem = plainHost.getTreeItem(ctx);
    assert.strictEqual(hostItem.label, "db.internal");
    assert.strictEqual(hostItem.tooltip, "[HOST] db.internal");

    // When globalState has no saved connections entry yet, removeHost() still completes cleanly
    await plainHost.removeHost(ctx, { refresh: () => {} } as any);
  });
});
