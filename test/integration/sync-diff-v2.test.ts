import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// DB temporário dedicado ANTES de qualquer import (mesmo padrão sync-operator-state).
const tmpDir = mkdtempSync(join(tmpdir(), "plj-sync-diff-"));
process.env.DB_PATH = join(tmpDir, "sync-diff.db");

const { closeDb, getDb, initDb } = await import("../../src/db/connection.js");
const {
  OperatorStateSchema,
  SyncRequestSchema,
  buildCatalogManifest,
  runSync,
} = await import("../../src/v1/custom/sync.service.js");
const { registerUser } = await import("./helpers/custom-auth-helpers.js");

type OperatorStateRow = {
  client_uuid: string;
  namespace: string;
  key: string;
  value_json: string;
  updated_at_ms: number;
  deleted_at: number | null;
};

type SyncResp = {
  server_time: number;
  applied: { created: number; updated: number };
  conflicts: Array<{ client_uuid: string; resolution: string }>;
  collections: unknown[];
  operator_state?: OperatorStateRow[];
  cursor?: string;
  item_errors?: Array<{ client_uuid: string; error: string }>;
};

/**
 * PG-054 sync v2 — diff incremental (RF-010/RF-011, §5.5, D6) + Emenda 1 §15.
 *
 * Cursor: `since` (string opaca, decimal server-side `seq` por usuário).
 *   - sem `since`  ⇒ resposta integral byte-compatível (A7/RF-016).
 *   - `since` presente ⇒ só itens com seq > cursor + `cursor` novo (A6/C-05).
 *   - cursor malformado ⇒ 400 canônico via validação Zod (C-04).
 *   - cursor futuro ⇒ resposta vazia + cursor atual (A6).
 * Tombstones INTEGRAM o diff (propagação de exclusão, RF-015/C-03) — no
 * pull integral permanecem filtrados (comportamento legado preservado).
 */
describe("sync v2 — diff incremental (since/seq/manifest)", () => {
  let user: { id_user: number; token: string };
  const T0 = 1_700_000_000_000;

  const item = (
    clientUuid: string,
    namespace: string,
    key: string,
    value: string,
    updated: number,
    deletedAt?: number,
  ) => ({
    client_uuid: clientUuid,
    namespace,
    key,
    value_json: value,
    updated_at: updated,
    ...(deletedAt !== undefined ? { deleted_at: deletedAt } : {}),
  });

  const push = (items: unknown[], since?: string): SyncResp =>
    runSync(user.id_user, {
      collections: [],
      operator_state: items as never,
      ...(since !== undefined ? { since } : {}),
    }) as SyncResp;

  beforeAll(() => {
    initDb();
    user = registerUser("sync-diff@test.local", "S3nh@F0rte");
  });
  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("RF-010: aplica lote, devolve diff com since e cursor monotônico", () => {
    push([
      item(
        "diff-a-0000001",
        "prefs",
        "values",
        '{"v":1,"data":{"theme":"dark"}}',
        T0,
      ),
      item(
        "diff-b-0000001",
        "liturgy",
        "pt",
        '{"v":1,"data":{"weekdays":{}}}',
        T0,
      ),
    ]);
    const first = push([], "0");
    expect(first.operator_state).toHaveLength(2);
    expect(first.cursor).toBeDefined();
    const c1 = Number(first.cursor);

    push([
      item("diff-c-0000001", "scheduled", "items", '{"v":1,"data":{}}', T0 + 1),
    ]);
    const second = push([], String(c1));
    expect(second.operator_state ?? []).toHaveLength(1);
    expect(second.operator_state?.[0].client_uuid).toBe("diff-c-0000001");
    expect(Number(second.cursor)).toBeGreaterThan(c1);
  });

  it("A6/C-02: since repetido devolve itens repetidos e estado idempotente", () => {
    const r1 = push([], "0");
    const state1 = JSON.stringify(r1.operator_state);
    const r2 = push([], "0");
    expect(JSON.stringify(r2.operator_state)).toBe(state1);
    expect(r2.cursor).toBe(r1.cursor);
  });

  it("A6: since futuro ⇒ resposta vazia + cursor atual", () => {
    const r = push([], "999999999");
    expect(r.operator_state).toEqual([]);
    expect(r.cursor).toBeDefined();
  });

  it("A7/RF-016: sem since a resposta é byte-compatível (sem campo novo)", () => {
    const r = push([], undefined);
    expect(r).not.toHaveProperty("cursor");
    // shape legado exato — nenhum campo novo (seq NUNCA vaza no payload)
    for (const row of r.operator_state ?? []) {
      expect(Object.keys(row).sort()).toEqual([
        "client_uuid",
        "deleted_at",
        "key",
        "namespace",
        "updated_at_ms",
        "value_json",
      ]);
    }
  });

  it("C-04: cursor inválido é rejeitado pelo schema (400 canônico)", () => {
    for (const bad of ["abc", "-1", "1.5", "", "0x10", "1e3", " "]) {
      const parsed = SyncRequestSchema.safeParse({
        collections: [],
        operator_state: [],
        since: bad,
      });
      expect(parsed.success, `since="${bad}" deve falhar`).toBe(false);
    }
    const ok = SyncRequestSchema.safeParse({
      collections: [],
      operator_state: [],
      since: "42",
    });
    expect(ok.success).toBe(true);
  });

  it("C-05: full pull sob demanda (sem since) devolve estado integral", () => {
    const r = push([], undefined);
    expect((r.operator_state ?? []).length).toBeGreaterThanOrEqual(3);
    expect(
      (r.operator_state ?? []).every((row) => row.deleted_at === null),
    ).toBe(true);
  });

  it("C-01: dois dispositivos na mesma key — resolução LWW determinística e estável", () => {
    const devA = item(
      "c01-a-00000001",
      "prefs",
      "values",
      '{"v":1,"data":{"uiZoom":1}}',
      T0 + 5_000,
    );
    const devB = item(
      "c01-b-00000001",
      "prefs",
      "values",
      '{"v":1,"data":{"uiZoom":2}}',
      T0 + 1_000,
    );
    push([devA]);
    push([devB]); // mais velho: server_wins
    const stable = push([devB], undefined);
    const row = (stable.operator_state ?? []).find(
      (r) => r.client_uuid === "c01-a-00000001",
    );
    expect(row?.value_json).toContain('uiZoom":1');
    // re-push do perdedor: estado final permanece (estável)
    const again = push([devB], undefined);
    const rowAgain = (again.operator_state ?? []).find(
      (r) => r.client_uuid === "c01-a-00000001",
    );
    expect(rowAgain?.value_json).toContain('uiZoom":1');
    expect(
      again.conflicts.find((c) => c.client_uuid === "c01-b-00000001"),
    ).toMatchObject({ resolution: "server_wins" });
  });

  it("C-02: reenvio do mesmo lote ⇒ mesmo estado final (aplicação idempotente)", () => {
    const batch = [
      item(
        "c02-a-00000001",
        "liturgy",
        "en",
        '{"v":1,"data":{"weekdays":{}}}',
        T0 + 2_000,
      ),
    ];
    const first = push(batch, undefined);
    const stateFirst = first.operator_state?.find(
      (r) => r.client_uuid === "c02-a-00000001",
    );
    const second = push(batch, undefined);
    const stateSecond = second.operator_state?.find(
      (r) => r.client_uuid === "c02-a-00000001",
    );
    expect(stateSecond?.value_json).toBe(stateFirst?.value_json);
    expect(stateSecond?.updated_at_ms).toBe(stateFirst?.updated_at_ms);
  });

  it("C-06: falha de item isolada — demais aplicados, sem estado parcial", () => {
    getDb().exec(`
      CREATE TRIGGER trg_sync_diff_boom
      BEFORE INSERT ON operator_state
      WHEN NEW.key = 'boom'
      BEGIN SELECT RAISE(ABORT, 'boom'); END;
    `);
    try {
      const r = push([
        item(
          "c06-good-000001",
          "prefs",
          "values",
          '{"v":1,"data":{"language":"pt"}}',
          T0 + 3_000,
        ),
        item("c06-boom-000001", "prefs", "boom", "{}", T0 + 3_000),
      ]);
      expect(r.item_errors ?? []).toEqual([
        { client_uuid: "c06-boom-000001", error: "boom" },
      ]);
      expect(r.applied.created).toBe(1);
      const full = push([], undefined);
      expect(
        (full.operator_state ?? []).find(
          (r) => r.client_uuid === "c06-good-000001",
        ),
      ).toBeDefined();
      expect(
        (full.operator_state ?? []).find((r) => r.key === "boom"),
      ).toBeUndefined();
    } finally {
      getDb().exec("DROP TRIGGER trg_sync_diff_boom");
    }
  });

  it("C-03/RF-015: tombstone integra o diff (propaga exclusão) e não revive", () => {
    push([
      item(
        "c03-a-00000001",
        "scheduled",
        "items",
        '{"v":1,"data":{}}',
        T0 + 4_000,
      ),
    ]);
    const before = push([], "0");
    const tomb = item(
      "c03-a-00000001",
      "scheduled",
      "items",
      '{"v":1,"data":{}}',
      T0 + 9_000,
      T0 + 9_000,
    );
    const after = push([tomb], "0");
    const row = (after.operator_state ?? []).find(
      (r) => r.client_uuid === "c03-a-00000001",
    );
    expect(row?.deleted_at).toBe(T0 + 9_000);
    // item mais velho não revive o tombstone (LWW)
    const revive = push(
      [
        item(
          "c03-a-00000001",
          "scheduled",
          "items",
          '{"v":1,"data":{"x":1}}',
          T0 + 5_000,
        ),
      ],
      "0",
    );
    const rowAfter = (revive.operator_state ?? []).find(
      (r) => r.client_uuid === "c03-a-00000001",
    );
    expect(rowAfter?.deleted_at).toBe(T0 + 9_000);
    expect(
      before.operator_state?.find((r) => r.client_uuid === "c03-a-00000001"),
    ).toBeTruthy();
  });

  it("D6/§9: backfill preguiçoso — linha legada sem seq ganha seq no próximo apply", () => {
    getDb()
      .prepare(
        `INSERT INTO operator_state (id_user, namespace, key, value_json, client_uuid, updated_at_ms)
       VALUES (?, 'prefs', 'legacy', '{}', 'legacy-00000001', ?)`,
      )
      .run(user.id_user, T0 - 10_000);
    const diff = push([], "0");
    // sem apply vencedor, linha legada fica fora do diff (seq NULL)
    expect(
      (diff.operator_state ?? []).find(
        (r) => r.client_uuid === "legacy-00000001",
      ),
    ).toBeUndefined();
    // apply vencedor atribui seq
    push([
      item(
        "legacy-00000001",
        "prefs",
        "legacy",
        '{"v":1,"data":{}}',
        T0 + 20_000,
      ),
    ]);
    const diff2 = push([], "0");
    expect(
      (diff2.operator_state ?? []).find(
        (r) => r.client_uuid === "legacy-00000001",
      ),
    ).toBeDefined();
  });

  it("C-11/A5: seq/cursor isolados por usuário", () => {
    const other = registerUser("sync-diff-other@test.local", "S3nh@F0rte");
    const r = runSync(other.id_user, {
      collections: [],
      operator_state: [],
      since: "0",
    });
    expect(r.operator_state).toEqual([]);
    expect(Number(r.cursor)).toBe(0);
  });

  it("A7: since presente sem operator_state no request ⇒ diff + cursor", () => {
    const r = runSync(user.id_user, { collections: [], since: "0" });
    expect(r).toHaveProperty("cursor");
    expect(Array.isArray(r.operator_state)).toBe(true);
  });
});

describe("sync v2 — fixtures golden (RF-012/§8.3, cópia idêntica ao repo docs)", () => {
  const dir = join(import.meta.dirname, "..", "fixtures", "sync-v2");
  const WHITELIST = new Set([
    "theme",
    "blur",
    "accent",
    "accentCustom",
    "interaction",
    "autoBrightness",
    "bibleSelectedVersion",
    "projectionSettings",
    "homeLocation",
    "uiZoom",
    "clockConfig",
    "timerConfig",
    "countdownConfig",
    "sabbathSchoolConfig",
    "randomConfig",
    "language",
  ]);
  const FILES = [
    "liturgy-pt.json",
    "scheduled.json",
    "prefs.json",
    "tombstone.json",
    "envelope-v1-bare.json",
    "envelope-v2.json",
  ];

  it("todos os fixtures são itens de wire válidos (OperatorStateSchema)", () => {
    for (const f of FILES) {
      const raw = JSON.parse(readFileSync(join(dir, f), "utf-8"));
      const parsed = OperatorStateSchema.safeParse(raw);
      expect(parsed.success, `${f} deve validar`).toBe(true);
      if (parsed.success) {
        expect(() => JSON.parse(parsed.data.value_json)).not.toThrow();
      }
    }
  });

  it("liturgia pt: key idioma + envelope v2 + media_refs válidos (RF-002/RF-007)", () => {
    const raw = JSON.parse(readFileSync(join(dir, "liturgy-pt.json"), "utf-8"));
    expect(raw.key).toBe("pt");
    const payload = JSON.parse(raw.value_json);
    expect(payload.v).toBe(1);
    expect(payload.data.weekdays).toBeTypeOf("object");
    const refs = JSON.stringify(payload.data);
    const mediaRefs = payload.data.weekdays as Record<
      string,
      Array<{ media_refs?: unknown[] }>
    >;
    const allRefs = Object.values(mediaRefs)
      .flat()
      .flatMap((i) => i.media_refs ?? []);
    expect(allRefs.length).toBeGreaterThan(0);
    for (const ref of allRefs as Array<Record<string, unknown>>) {
      expect(ref.kind).toMatch(/^(video|audio|image)$/);
      expect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(String(ref.name).length).toBeGreaterThan(0);
    }
    // blob NUNCA no value_json (R1)
    expect(refs).not.toMatch(/"base64"|data:image|data:audio/);
  });

  it("scheduled: shape congelado (categories/items arrays, datas ISO sem fuso)", () => {
    const raw = JSON.parse(readFileSync(join(dir, "scheduled.json"), "utf-8"));
    expect(raw.namespace).toBe("scheduled");
    expect(raw.key).toBe("items");
    const payload = JSON.parse(raw.value_json);
    expect(Array.isArray(payload.data.categories)).toBe(true);
    expect(Array.isArray(payload.data.items)).toBe(true);
    for (const i of payload.data.items) {
      expect(i.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("prefs: só whitelist canônica §5.3 (RF-004)", () => {
    const raw = JSON.parse(readFileSync(join(dir, "prefs.json"), "utf-8"));
    const payload = JSON.parse(raw.value_json);
    for (const key of Object.keys(payload.data)) {
      expect(WHITELIST.has(key), `key "${key}" fora da whitelist`).toBe(true);
    }
  });

  it("tombstone: deleted_at presente (RF-015)", () => {
    const raw = JSON.parse(readFileSync(join(dir, "tombstone.json"), "utf-8"));
    expect(raw.deleted_at).toBeTypeOf("number");
  });

  it("envelope v1 bare: sem envelope (leitura tolerante, RF-003) e key 'week' legada", () => {
    const raw = JSON.parse(
      readFileSync(join(dir, "envelope-v1-bare.json"), "utf-8"),
    );
    const payload = JSON.parse(raw.value_json);
    expect(payload.v).toBeUndefined();
    expect(raw.key).toBe("week");
  });

  it("envelope v2 (stage::presets): shape §5.2 sem keys de dispositivo", () => {
    const raw = JSON.parse(
      readFileSync(join(dir, "envelope-v2.json"), "utf-8"),
    );
    expect(raw.namespace).toBe("stage");
    expect(raw.key).toBe("presets");
    const payload = JSON.parse(raw.value_json);
    expect(Array.isArray(payload.data.presets)).toBe(true);
    expect(["activePreset"]).toContain(
      "activePreset" in payload.data ? "activePreset" : null,
    );
    const str = JSON.stringify(payload.data);
    for (const deviceKey of [
      "targetDisplayIds",
      "declinedDisplayIds",
      "monitorArrangement",
      "openReturnScreen",
      "returnDisplayId",
      "openFullscreenOnPrimary",
      "disablePrimaryWhenExtended",
      "autoMinimizePlayer",
    ]) {
      expect(str).not.toContain(deviceKey);
    }
  });
});

describe("sync v2 — manifest de catálogo (RF-011)", () => {
  beforeAll(() => {
    initDb(); // o describe anterior fecha o DB no afterAll dele
  });
  afterAll(() => {
    closeDb();
  });

  it("devolve por idioma/recurso: count, max_id, sha256 — determinístico", () => {
    const m1 = buildCatalogManifest(getDb());
    const m2 = buildCatalogManifest(getDb());
    expect(m2.languages).toEqual(m1.languages);
    expect(m1.server_time).toBeTypeOf("number");
    expect(Object.keys(m1.languages).length).toBeGreaterThan(0);
    const pt = (m1.languages.pt ?? m1.languages.en) as Record<
      string,
      {
        sha256: string;
        count: number;
        max_id: number;
        updated_at: number | null;
      }
    >;
    expect(pt).toBeDefined();
    for (const res of ["albums", "musics", "bible_books", "bible_versions"]) {
      const entry = pt[res];
      expect(entry, `recurso ${res}`).toBeDefined();
      expect(entry.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(entry.count).toBeTypeOf("number");
      expect(entry.max_id).toBeTypeOf("number");
      expect(entry.updated_at).toBeNull(); // tabelas de catálogo não têm timestamp (hash é a detecção)
    }
  });

  it("hash muda quando o catálogo muda (detecção de delta)", () => {
    const before = buildCatalogManifest(getDb());
    getDb()
      .prepare(
        "INSERT INTO albums (name, id_language) VALUES ('album-pg054-test', 'pt')",
      )
      .run();
    const after = buildCatalogManifest(getDb());
    expect(after.languages.pt.albums.sha256).not.toBe(
      before.languages.pt.albums.sha256,
    );
    getDb().prepare("DELETE FROM albums WHERE name = 'album-pg054-test'").run();
    const restored = buildCatalogManifest(getDb());
    expect(restored.languages.pt.albums.sha256).toBe(
      before.languages.pt.albums.sha256,
    );
  });
});
