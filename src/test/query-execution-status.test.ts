import * as assert from 'assert';
import * as vscode from 'vscode';
import {
  formatExecutionTime,
  truncateSql,
  QueryExecutionManager,
  ActiveQueryExecution,
  parseLiveStatementRow,
  formatCompactCount,
  formatLiveRecordProgress,
  formatLiveRecordTooltip,
  LIVE_PROGRESS_MIN_ELAPSED_MS,
} from '../shared/query-execution-status';
import { PooledClient } from '../shared/connection-pool';
import { Driver } from '../shared/driver';
import { currentAttachmentIdQuery, liveStatementProgressQuery } from '../shared/queries';

suite('Query Execution Status – formatExecutionTime', () => {
  test('formats seconds under a minute', () => {
    assert.strictEqual(formatExecutionTime(0), '0s');
    assert.strictEqual(formatExecutionTime(5), '5s');
    assert.strictEqual(formatExecutionTime(59), '59s');
    assert.strictEqual(formatExecutionTime(14.8), '14s');
    assert.strictEqual(formatExecutionTime(-3), '0s');
  });

  test('formats minutes and seconds', () => {
    assert.strictEqual(formatExecutionTime(60), '1m 00s');
    assert.strictEqual(formatExecutionTime(65), '1m 05s');
    assert.strictEqual(formatExecutionTime(125), '2m 05s');
    assert.strictEqual(formatExecutionTime(3599), '59m 59s');
  });

  test('formats hours, minutes, and seconds', () => {
    assert.strictEqual(formatExecutionTime(3600), '1h 00m 00s');
    assert.strictEqual(formatExecutionTime(3665), '1h 01m 05s');
    assert.strictEqual(formatExecutionTime(7325), '2h 02m 05s');
  });
});

suite('Query Execution Status – truncateSql', () => {
  test('returns fallback for empty or whitespace-only sql', () => {
    assert.strictEqual(truncateSql(''), 'Query');
    assert.strictEqual(truncateSql('   '), 'Query');
  });

  test('flattens newlines and extra spaces', () => {
    const sql = `SELECT\n  id,\n  name\nFROM\n  users`;
    assert.strictEqual(truncateSql(sql, 50), 'SELECT id, name FROM users');
  });

  test('truncates strings longer than maxLength with ellipsis', () => {
    const sql = 'SELECT id, first_name, last_name, email, created_at FROM system_users WHERE active = 1';
    const truncated = truncateSql(sql, 30);
    assert.ok(truncated.endsWith('…'));
    assert.ok(truncated.length <= 30);
  });

  test('keeps short strings unchanged', () => {
    const sql = 'SELECT 1 FROM RDB$DATABASE';
    assert.strictEqual(truncateSql(sql, 50), sql);
  });
});

suite('Query Execution Status – QueryExecutionManager', () => {
  let manager: QueryExecutionManager;

  setup(() => {
    manager = QueryExecutionManager.getInstance();
    manager.dispose();
    manager.setEnabled(true);
  });

  teardown(() => {
    manager.dispose();
  });

  test('registers execution and tracks active count', () => {
    assert.strictEqual(manager.getActiveCount(), 0);

    let cancelCalled = false;
    const execution: ActiveQueryExecution = {
      id: 'exec-1',
      sql: 'SELECT 1 FROM RDB$DATABASE',
      startedAt: Date.now(),
      cancel: async () => { cancelCalled = true; }
    };

    const reg = manager.registerExecution(execution);
    assert.strictEqual(manager.getActiveCount(), 1);
    assert.strictEqual(manager.getActiveExecutions().length, 1);
    assert.strictEqual(manager.getActiveExecutions()[0].id, 'exec-1');

    reg.dispose();
    assert.strictEqual(manager.getActiveCount(), 0);
    assert.strictEqual(cancelCalled, false);
  });

  test('cancelLatest cancels the most recent execution', async () => {
    let cancel1 = false;
    let cancel2 = false;

    const exec1: ActiveQueryExecution = {
      id: 'exec-1',
      sql: 'SELECT 1',
      startedAt: Date.now(),
      cancel: async () => { cancel1 = true; }
    };
    const exec2: ActiveQueryExecution = {
      id: 'exec-2',
      sql: 'SELECT 2',
      startedAt: Date.now(),
      cancel: async () => { cancel2 = true; }
    };

    const reg1 = manager.registerExecution(exec1);
    const reg2 = manager.registerExecution(exec2);

    const cancelled = await manager.cancelLatest();
    assert.strictEqual(cancelled, true);
    assert.strictEqual(cancel1, false);
    assert.strictEqual(cancel2, true);

    reg1.dispose();
    reg2.dispose();
  });

  test('cancelLatest returns false when no query is running', async () => {
    const cancelled = await manager.cancelLatest();
    assert.strictEqual(cancelled, false);
  });

  test('cancelAll cancels all running executions', async () => {
    let cancel1 = false;
    let cancel2 = false;

    const reg1 = manager.registerExecution({
      id: 'exec-1',
      sql: 'SELECT 1',
      startedAt: Date.now(),
      cancel: async () => { cancel1 = true; }
    });
    const reg2 = manager.registerExecution({
      id: 'exec-2',
      sql: 'SELECT 2',
      startedAt: Date.now(),
      cancel: async () => { cancel2 = true; }
    });

    await manager.cancelAll();
    assert.strictEqual(cancel1, true);
    assert.strictEqual(cancel2, true);

    reg1.dispose();
    reg2.dispose();
  });

  test('respects setEnabled(false)', () => {
    manager.setEnabled(false);
    const reg = manager.registerExecution({
      id: 'exec-1',
      sql: 'SELECT 1',
      startedAt: Date.now(),
      cancel: async () => {}
    });

    // Still registered in registry even if status bar display is disabled
    assert.strictEqual(manager.getActiveCount(), 1);
    reg.dispose();
    assert.strictEqual(manager.getActiveCount(), 0);
  });

  test('live statement progress: skips sub-2s queries, polls after threshold, updates status bar, and swallows poll errors', async () => {
    let pollCalls = 0;
    const start = Date.now() - (LIVE_PROGRESS_MIN_ELAPSED_MS + 500);
    const reg = manager.registerExecution({
      id: 'exec-live',
      sql: 'SELECT * FROM BIG_LEDGER',
      startedAt: Date.now(), // < 2s initially
      cancel: async () => {},
    });

    manager.updateExecution('exec-live', {
      attachmentId: 42,
      pollProgress: async () => {
        pollCalls++;
        if (pollCalls === 2) { throw new Error('transient monitor error'); }
        return { seqReads: 2_100_000, idxReads: 450, inserts: 0, updates: 0, deletes: 0 };
      },
    });

    // Under 2s threshold: zero monitor round trips
    await manager.pollLatestProgress(Date.now());
    assert.strictEqual(pollCalls, 0);

    // Move startedAt past threshold and poll
    manager.getActiveExecutions()[0].startedAt = start;
    await manager.pollLatestProgress(Date.now());
    assert.strictEqual(pollCalls, 1);

    const sb: any = (manager as any).statusBarItem;
    assert.ok(sb.text.includes('2.1M records read'), `unexpected status bar text: ${sb.text}`);
    assert.ok(sb.tooltip.includes('Attachment ID: #42'), `unexpected tooltip: ${sb.tooltip}`);
    assert.ok(sb.tooltip.includes('2,100,000 sequential'), `unexpected tooltip: ${sb.tooltip}`);

    // Second poll throws — non-fatal, preserves previous live stats
    await manager.pollLatestProgress(Date.now());
    assert.strictEqual(pollCalls, 2);
    assert.ok(sb.text.includes('2.1M records read'));

    reg.dispose();
  });
});

suite('Live Statement Progress – formatters, PooledClient attachment IDs, and Driver polling', () => {
  test('formatCompactCount, parseLiveStatementRow, formatLiveRecordProgress, and formatLiveRecordTooltip', () => {
    assert.strictEqual(formatCompactCount(0), '0');
    assert.strictEqual(formatCompactCount(-5), '0');
    assert.strictEqual(formatCompactCount(950), '950');
    assert.strictEqual(formatCompactCount(14_200), '14.2K');
    assert.strictEqual(formatCompactCount(250_000), '250K');
    assert.strictEqual(formatCompactCount(2_140_000), '2.1M');
    assert.strictEqual(formatCompactCount(125_000_000), '125M');

    assert.strictEqual(parseLiveStatementRow(undefined), undefined);
    const parsed = parseLiveStatementRow({
      SEQ_READS: '1200',
      IDX_READS: 300,
      RECORD_INSERTS: 10,
      RECORD_UPDATES: 5,
      RECORD_DELETES: null,
    });
    assert.deepStrictEqual(parsed, { seqReads: 1200, idxReads: 300, inserts: 10, updates: 5, deletes: 0 });
    assert.strictEqual(formatLiveRecordProgress(undefined), '');
    assert.strictEqual(formatLiveRecordProgress({ seqReads: 0, idxReads: 0, inserts: 0, updates: 0, deletes: 0 }), '');
    assert.strictEqual(formatLiveRecordProgress(parsed), '1.5K records read · 15 modified');
    assert.strictEqual(
      formatLiveRecordProgress({ seqReads: 0, idxReads: 0, inserts: 2500, updates: 0, deletes: 0 }),
      '2.5K records modified'
    );
    const tip = formatLiveRecordTooltip(parsed, 77);
    assert.ok(tip.includes('#77'));
    assert.ok(tip.includes('1,500'));
    assert.ok(tip.includes('10 inserted'));
  });

  test('PooledClient caches CURRENT_CONNECTION from checkout liveness probe and inner getAttachmentId()', async () => {
    let attachmentQueries = 0;
    const inner: any = {
      async createConnection() { return { handle: 1 }; },
      async queryPromise(_c: any, sql: string) {
        if (sql === currentAttachmentIdQuery()) {
          attachmentQueries++;
          return [{ ATTACHMENT_ID: 88 }];
        }
        return [];
      },
      async getAttachmentId(c: any) {
        const rows = await this.queryPromise(c, currentAttachmentIdQuery());
        return rows[0].ATTACHMENT_ID;
      },
      async detach() {},
    };
    const pool = new PooledClient<any>(inner, { maxSize: 4, idleTimeoutMs: 60000 });
    const opts: any = { id: 'p1', host: 'localhost', port: 3050, database: '/db/t.fdb', user: 'SYSDBA', role: null };

    const conn1 = await pool.createConnection(opts);
    await pool.detach(conn1);
    // Second checkout runs isAlive() using currentAttachmentIdQuery() and caches 88 on conn1
    const conn2 = await pool.createConnection(opts);
    assert.strictEqual(attachmentQueries, 1);
    assert.strictEqual(await pool.getAttachmentId(conn2), 88);
    // Cached — zero additional round trips!
    assert.strictEqual(await pool.getAttachmentId(conn2), 88);
    assert.strictEqual(attachmentQueries, 1);

    await pool.shutdown();
  });

  test('Driver.pollStatementProgress() queries MON$STATEMENTS (MON$STAT_GROUP = 3), skips embedded, and detaches monitor', async () => {
    const origClient = Driver.client;
    let detached = 0;
    let capturedArgs: any[] = [];
    try {
      Driver.client = {
        async createConnection() { return { mon: true }; },
        async queryPromise(_c: any, sql: string, args?: any[]) {
          assert.strictEqual(sql, liveStatementProgressQuery());
          capturedArgs = args ?? [];
          return [{ SEQ_READS: 5000, IDX_READS: 25, RECORD_INSERTS: 0, RECORD_UPDATES: 2, RECORD_DELETES: 0 }] as any;
        },
        async detach() { detached++; },
      } as any;

      const embeddedOpts: any = { id: 'e', host: '', port: 3050, database: '/db/e.fdb', user: 'SYSDBA', role: null, embedded: true };
      assert.strictEqual(await Driver.pollStatementProgress(embeddedOpts, 55), undefined);
      assert.strictEqual(detached, 0);

      const remoteOpts: any = { id: 'r', host: 'localhost', port: 3050, database: '/db/r.fdb', user: 'SYSDBA', role: null };
      const stats = await Driver.pollStatementProgress(remoteOpts, 55);
      assert.deepStrictEqual(capturedArgs, [55]);
      assert.deepStrictEqual(stats, { seqReads: 5000, idxReads: 25, inserts: 0, updates: 2, deletes: 0 });
      assert.strictEqual(detached, 1);
    } finally {
      Driver.client = origClient;
    }
  });
});
