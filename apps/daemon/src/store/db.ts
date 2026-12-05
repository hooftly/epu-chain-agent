import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ActionKind,
  type ActivityEntry,
  type ActivitySource,
  type ActivityType,
  type Address,
  AppError,
  type ChatMessage,
  type Conversation,
  InferenceSource,
  type PendingAction,
  PendingAction as PendingActionSchema,
  type PendingActionStatus,
  Policy,
  type ToolRecord,
  toJson,
} from "@epu-chain/shared";
import { SCHEMA_V1, SCHEMA_VERSION } from "./schema.ts";

export interface KeystoreRow {
  name: string;
  path: string;
  address: Address;
  forkOnly: boolean;
  active: boolean;
}

interface ConversationRow {
  id: string;
  title: string;
  harness: Conversation["harness"];
  source: string;
  native_id: string | null;
  created_at: number;
  updated_at: number;
}

/** True when `text` contains any non-trivial secret value. */
export function containsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((s) => s.length >= 8 && text.includes(s));
}

/**
 * The App database. It holds no Secrets: activity details are checked against the vault's values
 * before they are written.
 */
export class Store {
  readonly db: Database;
  #secrets: () => readonly string[] = () => [];

  private constructor(db: Database) {
    this.db = db;
  }

  /**
   * Open or create the database. A new file gets schema version 1 in one transaction. An existing
   * file with any other version is refused with reset instructions; nothing is ever deleted.
   */
  static open(path: string): Store {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fresh = path === ":memory:" || !existsSync(path);
    const db = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    if (fresh || Store.#isEmpty(db)) {
      db.transaction(() => {
        db.exec(SCHEMA_V1);
        db.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
      })();
    } else {
      const row = Store.#version(db);
      if (row !== SCHEMA_VERSION) {
        db.close();
        throw new AppError(
          "BadRequest",
          `database ${path} has schema version ${row ?? "unknown"}, this build needs ${SCHEMA_VERSION}. ` +
            "Development data is not migrated: move or delete that file yourself to start fresh " +
            "(your keystores and vault are separate files and are not affected).",
        );
      }
    }
    return new Store(db);
  }

  static #isEmpty(db: Database): boolean {
    const n = db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'")
      .get();
    return (n?.n ?? 0) === 0;
  }

  static #version(db: Database): string | null {
    try {
      return (
        db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()
          ?.value ?? null
      );
    } catch {
      return null;
    }
  }

  /** Where to read vault values from when checking activity details. */
  setSecretSource(values: () => readonly string[]): void {
    this.#secrets = values;
  }

  close(): void {
    this.db.close();
  }

  // settings ---------------------------------------------------------------

  getSetting<T>(key: string): T | null {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?")
      .get(key);
    return row ? (JSON.parse(row.value) as T) : null;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .query(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, toJson(value));
  }

  getPolicy(): Policy | null {
    const raw = this.getSetting<unknown>("policy");
    return raw === null ? null : Policy.parse(raw);
  }

  setPolicy(policy: Policy): void {
    this.setSetting("policy", Policy.parse(policy));
  }

  // keystores --------------------------------------------------------------

  listKeystores(): KeystoreRow[] {
    return this.db
      .query<
        { name: string; path: string; address: string; fork_only: number; active: number },
        []
      >("SELECT name, path, address, fork_only, active FROM keystores ORDER BY name")
      .all()
      .map((r) => ({
        name: r.name,
        path: r.path,
        address: r.address as Address,
        forkOnly: r.fork_only === 1,
        active: r.active === 1,
      }));
  }

  activeKeystore(): KeystoreRow | null {
    return this.listKeystores().find((k) => k.active) ?? null;
  }

  addKeystore(row: Omit<KeystoreRow, "active">, active: boolean): void {
    this.db.transaction(() => {
      if (active) this.db.exec("UPDATE keystores SET active = 0");
      this.db
        .query(
          "INSERT INTO keystores (name, path, address, fork_only, active) VALUES (?, ?, ?, ?, ?)",
        )
        .run(row.name, row.path, row.address, row.forkOnly ? 1 : 0, active ? 1 : 0);
    })();
  }

  setActiveKeystore(name: string): void {
    this.db.transaction(() => {
      this.db.exec("UPDATE keystores SET active = 0");
      const r = this.db.query("UPDATE keystores SET active = 1 WHERE name = ?").run(name);
      if (r.changes !== 1) throw new AppError("BadRequest", `no keystore named "${name}"`);
    })();
  }

  // pending actions --------------------------------------------------------

  putAction(a: PendingAction, conversationId: string | null = null): void {
    // Validate before storing: a row that does not parse would break every later read of the
    // action list, and the values come partly from tokens an agent named.
    PendingActionSchema.parse(a);
    this.db
      .query(
        `INSERT INTO pending_actions (id, conversation_id, session_id, profile_id, account, kind, body, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET body = excluded.body, status = excluded.status`,
      )
      .run(
        a.id,
        conversationId,
        a.sessionId,
        a.profileId,
        a.account,
        a.kind,
        toJson(a),
        a.status,
        a.createdAt,
        a.expiresAt,
      );
  }

  getAction(id: string): PendingAction | null {
    const row = this.db
      .query<{ body: string }, [string]>("SELECT body FROM pending_actions WHERE id = ?")
      .get(id);
    return row ? PendingActionSchema.parse(JSON.parse(row.body)) : null;
  }

  listActions(status?: PendingActionStatus[]): PendingAction[] {
    const rows = status?.length
      ? this.db
          .query<{ body: string }, string[]>(
            `SELECT body FROM pending_actions WHERE status IN (${status.map(() => "?").join(",")}) ORDER BY created_at DESC`,
          )
          .all(...status)
      : this.db
          .query<{ body: string }, []>("SELECT body FROM pending_actions ORDER BY created_at DESC")
          .all();
    // A row that no longer parses is left out, so one bad row cannot stop the list or the sweep.
    return rows.flatMap((r) => {
      const parsed = PendingActionSchema.safeParse(JSON.parse(r.body));
      return parsed.success ? [parsed.data] : [];
    });
  }

  /**
   * A conversation's actions that still wait for the owner, and those with any logged event but
   * their preparation after `since`: what the agent may not know when the owner next writes.
   */
  actionUpdates(
    conversationId: string,
    since: number,
    now = Date.now(),
  ): { id: string; kind: ActionKind; status: PendingActionStatus }[] {
    const rows = this.db
      .query<{ body: string }, [string, number, number]>(
        `SELECT body FROM pending_actions WHERE conversation_id = ?1 AND (
           (status = 'awaiting_approval' AND expires_at > ?3)
           OR id IN (SELECT action_id FROM activity
                     WHERE at > ?2 AND type <> 'action.prepared' AND action_id IS NOT NULL))
         ORDER BY created_at, id`,
      )
      .all(conversationId, since, now);
    return rows.flatMap((r) => {
      const parsed = PendingActionSchema.safeParse(JSON.parse(r.body));
      return parsed.success
        ? [{ id: parsed.data.id, kind: parsed.data.kind, status: parsed.data.status }]
        : [];
    });
  }

  // conversations ------------------------------------------------------------

  createConversation(c: Conversation): void {
    this.db
      .query(
        "INSERT INTO conversations (id, title, harness, source, native_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        c.id,
        c.title,
        c.harness,
        JSON.stringify(c.source),
        c.nativeId,
        c.createdAt,
        c.updatedAt,
      );
  }

  #conversation(r: ConversationRow): Conversation {
    return {
      id: r.id,
      title: r.title,
      harness: r.harness,
      source: InferenceSource.parse(JSON.parse(r.source)),
      nativeId: r.native_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  getConversation(id: string): Conversation | null {
    const row = this.db
      .query<ConversationRow, [string]>("SELECT * FROM conversations WHERE id = ?")
      .get(id);
    return row ? this.#conversation(row) : null;
  }

  listConversations(): Conversation[] {
    return this.db
      .query<ConversationRow, []>("SELECT * FROM conversations ORDER BY updated_at DESC")
      .all()
      .map((r) => this.#conversation(r));
  }

  updateConversation(id: string, patch: { title?: string; nativeId?: string | null }): void {
    const now = Date.now();
    if (patch.title !== undefined) {
      this.db
        .query("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?")
        .run(patch.title, now, id);
    }
    if (patch.nativeId !== undefined) {
      this.db.query("UPDATE conversations SET native_id = ? WHERE id = ?").run(patch.nativeId, id);
    }
    if (patch.title === undefined) {
      this.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, id);
    }
  }

  addMessage(m: ChatMessage): void {
    if (containsSecret(m.text, this.#secrets())) {
      throw new AppError("BadRequest", "refusing to store a message that contains a secret");
    }
    this.db
      .query(
        "INSERT INTO messages (id, conversation_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(m.id, m.conversationId, m.role, m.text, m.createdAt);
  }

  listMessages(conversationId: string): ChatMessage[] {
    return this.db
      .query<
        {
          id: string;
          conversation_id: string;
          role: "user" | "assistant";
          text: string;
          created_at: number;
        },
        [string]
      >("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid")
      .all(conversationId)
      .map((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        role: r.role,
        text: r.text,
        createdAt: r.created_at,
      }));
  }

  // tool records -----------------------------------------------------------

  /** Store a Tool record. Input and data that contain a vault value are refused. */
  putToolRecord(r: ToolRecord): void {
    const input = toJson(r.input ?? null);
    const data = r.data === undefined ? null : toJson(r.data);
    if (containsSecret(`${input}\n${data ?? ""}\n${r.error ?? ""}`, this.#secrets())) {
      throw new AppError("BadRequest", "refusing to store a tool record that contains a secret");
    }
    this.db
      .query(
        `INSERT INTO tool_records (id, conversation_id, session_id, tool, input, status, data, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.conversationId,
        r.sessionId,
        r.tool,
        input,
        r.status,
        data,
        r.error ?? null,
        r.startedAt,
        r.finishedAt,
      );
  }

  listToolRecords(conversationId: string): ToolRecord[] {
    return this.db
      .query<
        {
          id: string;
          conversation_id: string;
          session_id: string;
          tool: string;
          input: string;
          status: "ok" | "error";
          data: string | null;
          error: string | null;
          started_at: number;
          finished_at: number;
        },
        [string]
      >("SELECT * FROM tool_records WHERE conversation_id = ? ORDER BY started_at, rowid")
      .all(conversationId)
      .map((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        sessionId: r.session_id,
        tool: r.tool,
        input: JSON.parse(r.input),
        status: r.status,
        data: r.data === null ? null : JSON.parse(r.data),
        ...(r.error === null ? {} : { error: r.error }),
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }));
  }

  // activity ---------------------------------------------------------------

  /** Append an Activity entry. A detail that contains a vault value is refused. */
  addActivity(e: {
    type: ActivityType;
    source: ActivitySource;
    detail?: Record<string, unknown>;
    actionId?: string | null;
    txHash?: string | null;
    usdOut?: number | null;
    at?: number;
  }): number {
    const detail = toJson(e.detail ?? {});
    if (containsSecret(detail, this.#secrets())) {
      throw new AppError("BadRequest", "refusing to log an activity detail that contains a secret");
    }
    const r = this.db
      .query(
        "INSERT INTO activity (at, type, source, action_id, tx_hash, usd_out, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        e.at ?? Date.now(),
        e.type,
        e.source,
        e.actionId ?? null,
        e.txHash ?? null,
        e.usdOut ?? null,
        detail,
      );
    return Number(r.lastInsertRowid);
  }

  listActivity(
    filter: { types?: ActivityType[]; since?: number; limit?: number } = {},
  ): ActivityEntry[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.types?.length) {
      where.push(`type IN (${filter.types.map(() => "?").join(",")})`);
      args.push(...filter.types);
    }
    if (filter.since !== undefined) {
      where.push("at >= ?");
      args.push(filter.since);
    }
    const sql = `SELECT id, at, type, source, action_id, tx_hash, usd_out, detail FROM activity
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`;
    args.push(Math.min(Math.max(filter.limit ?? 100, 1), 1000));
    return this.db
      .query<
        {
          id: number;
          at: number;
          type: ActivityType;
          source: ActivitySource;
          action_id: string | null;
          tx_hash: string | null;
          usd_out: number | null;
          detail: string;
        },
        (string | number)[]
      >(sql)
      .all(...args)
      .map((r) => ({
        id: r.id,
        at: r.at,
        type: r.type,
        source: r.source,
        actionId: r.action_id,
        txHash: r.tx_hash as ActivityEntry["txHash"],
        usdOut: r.usd_out,
        detail: JSON.parse(r.detail),
      }));
  }

  /**
   * USD value of outflows broadcast since `since`, for the daily cap. Counted at submission, so
   * in-flight and failed transactions count too; that errs toward the cap.
   */
  spentSince(since: number): number {
    const row = this.db
      .query<{ total: number | null }, [number]>(
        "SELECT sum(usd_out) AS total FROM activity WHERE type = 'action.submitted' AND at >= ?",
      )
      .get(since);
    return row?.total ?? 0;
  }

  /**
   * USD value of liquidity deposits broadcast since `since`, for the Autopilot deposit limit:
   * the `depositUsd` of each deposit's last submitted step, counted as `spentSince` counts.
   */
  depositedSince(since: number): number {
    const row = this.db
      .query<{ total: number | null }, [number]>(
        "SELECT sum(json_extract(detail, '$.depositUsd')) AS total FROM activity WHERE type = 'action.submitted' AND at >= ?",
      )
      .get(since);
    return row?.total ?? 0;
  }
}
