import { randomBytes } from "node:crypto";
import { getDb } from "../../db/connection.js";
import { secretKey } from "../palco/relay.js";
import {
  cleanName,
  matchesHash,
  nameKey,
  normalizePhone,
  personalHash,
  sha256,
} from "./raffles.identity.js";

export const RAFFLE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_RAFFLES = 2_000;
export const MAX_ENTRIES = 5_000;
export const PAGE_SIZE = 500;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface RaffleSession {
  id: number;
  code: string;
  host_hash: string;
  title: string;
  status: "open" | "closed";
  one_per_device: number;
  max_companions: number;
  last_seq: number;
  expires_at: number;
}

interface EntryRow {
  id: number;
  session_id: number;
  holder_id: number | null;
  phone_last4: string;
  name: string;
  seq: number;
  removed_at: number | null;
}

export type RaffleError =
  | "not_found"
  | "closed"
  | "full"
  | "invalid_name"
  | "invalid_phone"
  | "already_registered"
  | "device_registered"
  | "holder_not_found"
  | "companion_duplicate"
  | "companion_limit";

type Result<T> = ({ ok: true } & T) | { ok: false; error: RaffleError };

const fail = (error: RaffleError) => ({ ok: false as const, error });

function makeCode(): string {
  return Array.from(randomBytes(8))
    .map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length])
    .join("");
}

export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Apaga sessões vencidas com todos os inscritos. Devolve quantas saíram. */
export function purgeExpiredRaffles(now = Date.now()): number {
  const db = getDb();
  return db.transaction(() => {
    db.prepare(
      "DELETE FROM raffle_entries WHERE session_id IN (SELECT id FROM raffle_sessions WHERE expires_at <= ?)",
    ).run(now);
    return db
      .prepare("DELETE FROM raffle_sessions WHERE expires_at <= ?")
      .run(now).changes;
  })();
}

export function createRaffle(input: {
  title: string;
  onePerDevice: boolean;
  maxCompanions: number;
}): { session: RaffleSession; hostToken: string } | null {
  // Sem a chave do servidor o código do celular seria previsível: não abre.
  if (!secretKey()) return null;
  purgeExpiredRaffles();
  const db = getDb();
  const { total } = db
    .prepare("SELECT count(*) AS total FROM raffle_sessions")
    .get() as { total: number };
  if (total >= MAX_ACTIVE_RAFFLES) return null;

  const now = Date.now();
  const hostToken = randomBytes(32).toString("base64url");
  const code = makeCode();
  db.prepare(
    `INSERT INTO raffle_sessions
       (code, host_hash, title, one_per_device, max_companions, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    code,
    sha256(hostToken),
    input.title,
    input.onePerDevice ? 1 : 0,
    input.maxCompanions,
    now,
    now + RAFFLE_TTL_MS,
  );
  return { session: findRaffle(code) as RaffleSession, hostToken };
}

export function findRaffle(code: string): RaffleSession | null {
  const row = getDb()
    .prepare("SELECT * FROM raffle_sessions WHERE code = ? AND expires_at > ?")
    .get(normalizeCode(code), Date.now()) as RaffleSession | undefined;
  return row ?? null;
}

/** Sessão só para quem a criou. Chave errada e código errado são iguais por fora. */
export function findHostedRaffle(
  code: string,
  hostToken: string,
): RaffleSession | null {
  const session = findRaffle(code);
  return session && matchesHash(hostToken, session.host_hash) ? session : null;
}

function nextSeq(sessionId: number): number {
  const row = getDb()
    .prepare(
      "UPDATE raffle_sessions SET last_seq = last_seq + 1 WHERE id = ? RETURNING last_seq",
    )
    .get(sessionId) as { last_seq: number };
  return row.last_seq;
}

function activeCount(sessionId: number): number {
  const row = getDb()
    .prepare(
      "SELECT count(*) AS total FROM raffle_entries WHERE session_id = ? AND removed_at IS NULL",
    )
    .get(sessionId) as { total: number };
  return row.total;
}

/** Sessão que aceita inscrição agora (relida dentro da transação). */
function openRaffle(code: string): Result<{ session: RaffleSession }> {
  const session = findRaffle(code);
  if (!session) return fail("not_found");
  if (session.status !== "open") return fail("closed");
  if (activeCount(session.id) >= MAX_ENTRIES) return fail("full");
  return { ok: true, session };
}

/** Titular: um por celular e, se a sessão pedir, um por aparelho. */
export function registerHolder(
  code: string,
  input: { name: string; phone: string; device: string },
): Result<{ entryId: number; name: string; holderToken: string }> {
  const name = cleanName(input.name);
  if (!name) return fail("invalid_name");
  const phone = normalizePhone(input.phone);
  if (!phone) return fail("invalid_phone");

  const db = getDb();
  return db
    .transaction((): ReturnType<typeof registerHolder> => {
      const open = openRaffle(code);
      if (!open.ok) return open;
      const { session } = open;
      const phoneHash = personalHash("phone", session.code, phone);
      const deviceHash = personalHash("device", session.code, input.device);
      const taken = (column: "phone_hash" | "device_hash", value: string) =>
        db
          .prepare(
            `SELECT 1 FROM raffle_entries WHERE session_id = ? AND ${column} = ?`,
          )
          .get(session.id, value) !== undefined;
      if (taken("phone_hash", phoneHash)) return fail("already_registered");
      if (session.one_per_device && taken("device_hash", deviceHash))
        return fail("device_registered");

      const holderToken = randomBytes(24).toString("base64url");
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO raffle_entries
             (session_id, holder_token_hash, phone_hash, phone_last4, device_hash, name, name_key, seq, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          sha256(holderToken),
          phoneHash,
          phone.slice(-4),
          session.one_per_device ? deviceHash : null,
          name,
          nameKey(name),
          nextSeq(session.id),
          Date.now(),
        );
      return { ok: true, entryId: Number(lastInsertRowid), name, holderToken };
    })
    .immediate();
}

function findHolder(session: RaffleSession, token: string): EntryRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM raffle_entries
       WHERE session_id = ? AND holder_token_hash = ? AND removed_at IS NULL`,
    )
    .get(session.id, sha256(token)) as EntryRow | undefined;
  return row ?? null;
}

function companionsOf(holderId: number): EntryRow[] {
  return getDb()
    .prepare(
      "SELECT * FROM raffle_entries WHERE holder_id = ? AND removed_at IS NULL ORDER BY id",
    )
    .all(holderId) as EntryRow[];
}

/** O que o próprio inscrito vê ao voltar ao QR. */
export function holderView(session: RaffleSession, token: string) {
  const holder = findHolder(session, token);
  if (!holder) return null;
  return {
    name: holder.name,
    companions: companionsOf(holder.id).map((entry) => entry.name),
  };
}

/** Criança ou pessoa sem celular, incluída por um titular. */
export function registerCompanion(
  code: string,
  holderToken: string,
  rawName: string,
): Result<{ name: string }> {
  const name = cleanName(rawName);
  if (!name) return fail("invalid_name");
  const db = getDb();
  return db
    .transaction((): ReturnType<typeof registerCompanion> => {
      const open = openRaffle(code);
      if (!open.ok) return open;
      const { session } = open;
      const holder = findHolder(session, holderToken);
      if (!holder) return fail("holder_not_found");
      const key = nameKey(name);
      // Removidos contam: o nome tirado pelo operador não volta.
      const repeated = db
        .prepare(
          "SELECT 1 FROM raffle_entries WHERE (holder_id = ? OR id = ?) AND name_key = ?",
        )
        .get(holder.id, holder.id, key);
      if (repeated) return fail("companion_duplicate");
      if (companionsOf(holder.id).length >= session.max_companions)
        return fail("companion_limit");

      db.prepare(
        `INSERT INTO raffle_entries
           (session_id, holder_id, phone_last4, name, name_key, seq, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        session.id,
        holder.id,
        holder.phone_last4,
        name,
        key,
        nextSeq(session.id),
        Date.now(),
      );
      return { ok: true, name };
    })
    .immediate();
}

/** Mudanças desde o cursor: inscritos novos e removidos. */
export function listChanges(session: RaffleSession, after: number) {
  const rows = getDb()
    .prepare(
      "SELECT * FROM raffle_entries WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?",
    )
    .all(session.id, after, PAGE_SIZE) as EntryRow[];
  return {
    status: session.status,
    title: session.title,
    onePerDevice: session.one_per_device === 1,
    maxCompanions: session.max_companions,
    expiresAt: new Date(session.expires_at).toISOString(),
    total: activeCount(session.id),
    entries: rows.map((row) => ({
      id: row.id,
      name: row.name,
      last4: row.phone_last4,
      holderId: row.holder_id,
      removed: row.removed_at !== null,
    })),
    cursor: rows.at(-1)?.seq ?? after,
    more: rows.length === PAGE_SIZE,
  };
}

export function updateRaffle(
  session: RaffleSession,
  patch: {
    status?: "open" | "closed";
    title?: string;
    onePerDevice?: boolean;
    maxCompanions?: number;
  },
): void {
  getDb()
    .prepare(
      `UPDATE raffle_sessions
       SET status = ?, title = ?, one_per_device = ?, max_companions = ? WHERE id = ?`,
    )
    .run(
      patch.status ?? session.status,
      patch.title ?? session.title,
      (patch.onePerDevice ?? session.one_per_device === 1) ? 1 : 0,
      patch.maxCompanions ?? session.max_companions,
      session.id,
    );
}

/** Remove (e bloqueia) o inscrito; do titular, também quem ele incluiu se pedido. */
export function removeEntry(
  session: RaffleSession,
  entryId: number,
  withCompanions: boolean,
): boolean {
  const db = getDb();
  return db
    .transaction(() => {
      const rows = db
        .prepare(
          `SELECT id FROM raffle_entries
           WHERE session_id = ? AND removed_at IS NULL AND (id = ? OR (? AND holder_id = ?))`,
        )
        .all(session.id, entryId, withCompanions ? 1 : 0, entryId) as Array<{
        id: number;
      }>;
      const mark = db.prepare(
        "UPDATE raffle_entries SET removed_at = ?, seq = ? WHERE id = ?",
      );
      for (const row of rows) mark.run(Date.now(), nextSeq(session.id), row.id);
      return rows.length > 0;
    })
    .immediate();
}

export function endRaffle(session: RaffleSession): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare("DELETE FROM raffle_entries WHERE session_id = ?").run(
      session.id,
    );
    db.prepare("DELETE FROM raffle_sessions WHERE id = ?").run(session.id);
  })();
}
