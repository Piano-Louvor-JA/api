import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { closeDb, getDb, initDb } from "../../src/db/connection.js";
import { normalizePhone } from "../../src/v1/raffles/raffles.identity.js";
import { purgeExpiredRaffles } from "../../src/v1/raffles/raffles.service.js";

const TEST_DB = "./data/test-raffles.db";
let app: ReturnType<typeof createApp>;

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
) {
  const response = await app.request(`/v1/raffles${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

let deviceCount = 0;
const person = (name: string, phone: string, extra = {}) => ({
  name,
  phone,
  device: `aparelho-de-teste-${++deviceCount}`,
  elapsedMs: 5_000,
  ...extra,
});

async function open(body = {}) {
  const created = await call("POST", "", { body: { title: "JA", ...body } });
  expect(created.status).toBe(201);
  return created.body as { code: string; hostToken: string; joinPath: string };
}

const wipe = () => {
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(TEST_DB + suffix, { force: true });
};

beforeEach(() => {
  wipe();
  process.env.DB_PATH = TEST_DB;
  process.env.PALCO_RELAY_KEY = "chave-de-teste";
  initDb();
  app = createApp();
});
afterEach(() => {
  closeDb();
  delete process.env.PALCO_RELAY_KEY;
  wipe();
});

describe("sorteio online", () => {
  it("o mesmo celular, escrito de qualquer jeito, só entra uma vez", async () => {
    expect(normalizePhone("(71) 98765-1234")).toBe("5571987651234");
    expect(normalizePhone("+55 71 98765 1234")).toBe("5571987651234");
    expect(normalizePhone("071987651234")).toBe("5571987651234");
    expect(normalizePhone("7133334444")).toBeNull();
    expect(normalizePhone("71999999999")).toBeNull();

    const { code, hostToken } = await open();
    const results = await Promise.all(
      ["(71) 98765-1234", "+5571987651234", "071 98765 1234"].map((phone) =>
        call("POST", `/${code}/entries`, { body: person("Ana Souza", phone) }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const list = await call("GET", `/${code}/entries`, { token: hostToken });
    expect(list.body).toMatchObject({
      total: 1,
      entries: [{ name: "Ana Souza", last4: "1234", holderId: null }],
    });
    expect(
      JSON.stringify(getDb().prepare("SELECT * FROM raffle_entries").all()),
    ).not.toContain("71987651234");
  });

  it("um titular por aparelho, a não ser que o operador libere", async () => {
    const { code, hostToken } = await open();
    const device = "mesmo-aparelho-de-teste";
    const send = (phone: string) =>
      call("POST", `/${code}/entries`, {
        body: person("José Silva", phone, { device }),
      });
    expect((await send("71987651111")).status).toBe(201);
    expect((await send("71987652222")).body.error).toBe("device_registered");
    await call("PATCH", `/${code}`, {
      token: hostToken,
      body: { onePerDevice: false },
    });
    // O primeiro já ficou marcado com o aparelho; o novo não colide com ele.
    expect((await send("71987652222")).status).toBe(201);
    expect((await send("71987653333")).status).toBe(201);
  });

  it("criança e pessoa sem celular entram pelo responsável, com limite", async () => {
    const { code, hostToken } = await open({ maxCompanions: 2 });
    const holder = await call("POST", `/${code}/entries`, {
      body: person("José Silva", "71987651234"),
    });
    const token = holder.body.holderToken;
    const include = (name: string) =>
      call("POST", `/${code}/companions`, { token, body: { name } });

    const same = await Promise.all([
      include("Ana Silva"),
      include("ANA  sílva"),
    ]);
    expect(same.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await include("josé silva")).body.error).toBe(
      "companion_duplicate",
    );
    const last = await Promise.all([
      include("Bia Silva"),
      include("Leo Silva"),
    ]);
    expect(last.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      (
        await call("POST", `/${code}/companions`, {
          body: { name: "Eu Mesmo" },
        })
      ).body.error,
    ).toBe("holder_not_found");

    const view = await call("GET", `/${code}`, { token });
    expect(view.body.me.companions).toHaveLength(2);
    const list = await call("GET", `/${code}/entries`, { token: hostToken });
    expect(list.body.entries[1]).toMatchObject({
      holderId: list.body.entries[0].id,
      last4: "1234",
    });
  });

  it("sem a chave do organizador ninguém lê, muda ou encerra", async () => {
    const { code } = await open();
    await call("POST", `/${code}/entries`, {
      body: person("Ana Souza", "71987651234"),
    });
    for (const token of [undefined, "chave-errada"]) {
      expect((await call("GET", `/${code}/entries`, { token })).status).toBe(
        404,
      );
      expect(
        (await call("PATCH", `/${code}`, { token, body: { status: "closed" } }))
          .status,
      ).toBe(404);
      expect(
        (await call("DELETE", `/${code}/entries/1`, { token })).status,
      ).toBe(404);
      expect((await call("DELETE", `/${code}`, { token })).status).toBe(404);
    }
    const publicView = await call("GET", `/${code}`);
    expect(JSON.stringify(publicView.body)).not.toContain("Ana");
  });

  it("fecha e reabre; removido aparece no cursor e não volta", async () => {
    const { code, hostToken: token } = await open();
    const ana = person("Ana Souza", "71987651234");
    const holder = await call("POST", `/${code}/entries`, { body: ana });
    await call("POST", `/${code}/companions`, {
      token: holder.body.holderToken,
      body: { name: "Bia Souza" },
    });
    await call("PATCH", `/${code}`, { token, body: { status: "closed" } });
    const late = person("Leo Lima", "71987650000");
    expect(
      (await call("POST", `/${code}/entries`, { body: late })).body.error,
    ).toBe("closed");
    await call("PATCH", `/${code}`, { token, body: { status: "open" } });
    expect(
      (await call("POST", `/${code}/entries`, { body: late })).status,
    ).toBe(201);

    const first = (await call("GET", `/${code}/entries`, { token })).body;
    const id = first.entries[0].id;
    await call("DELETE", `/${code}/entries/${id}?companions=1`, { token });
    const next = (
      await call("GET", `/${code}/entries?after=${first.cursor}`, { token })
    ).body;
    expect(next.total).toBe(1);
    expect(next.entries.map((e: { removed: boolean }) => e.removed)).toEqual([
      true,
      true,
    ]);
    expect(
      (await call("POST", `/${code}/entries`, { body: ana })).body.error,
    ).toBe("already_registered");
  });

  it("encerrado ou vencido não deixa dado pessoal no banco", async () => {
    const count = () =>
      (
        getDb().prepare("SELECT count(*) AS n FROM raffle_entries").get() as {
          n: number;
        }
      ).n;
    const first = await open();
    const second = await open();
    for (const { code } of [first, second])
      await call("POST", `/${code}/entries`, {
        body: person("Ana Souza", "71987651234"),
      });
    await call("DELETE", `/${first.code}`, { token: first.hostToken });
    expect(count()).toBe(1);
    expect((await call("GET", `/${first.code}`)).status).toBe(404);
    purgeExpiredRaffles(Date.now() + 25 * 60 * 60 * 1000);
    expect(count()).toBe(0);
  });

  it("robô é recusado e a migration pode rodar de novo", async () => {
    const { code, joinPath } = await open();
    for (const trap of [{ website: "x" }, { elapsedMs: 10 }])
      expect(
        (
          await call("POST", `/${code}/entries`, {
            body: person("Ana Souza", "71987651234", trap),
          })
        ).status,
      ).toBe(400);
    closeDb();
    initDb();
    expect((await call("GET", `/${code}`)).status).toBe(200);

    const page = await app.request(joinPath);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    const script = await app.request("/sorteio/assets/sorteio.js");
    expect(script.headers.get("content-type")).toContain("javascript");
  });
});
