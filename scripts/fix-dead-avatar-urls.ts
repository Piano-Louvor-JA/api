/**
 * AC8 (SPEC piano-site-area-membro v1.0.0, review rodada 1):
 * data-fix idempotente de avatar_url externo morto → null.
 *
 * Membros migrados da sheet podem ter avatar_url apontando para hosts
 * externos (github.com etc.) que expiram/mudam. Avatar morto quebra a UI
 * da Área de Membro; o fix limpa avatar_url (null) para o membro fazer
 * upload novo via POST /v1/custom/members/me/avatar (F3).
 *
 * Regras:
 *  - somente tenant pianolouvorja, coleção `members`;
 *  - somente avatar_url EXTERNO (http/https fora de /media e /custom
 *    da própria API) que responde != 2xx (HEAD, timeout 5s);
 *  - idempotente: re-executar não muda nada (null não é URL externa);
 *  - DRY-RUN por padrão: `--apply` é obrigatório para escrever.
 *
 * Uso (com FIREBASE_SERVICE_ACCOUNT no env):
 *   npx tsx scripts/fix-dead-avatar-urls.ts           # dry-run + contadores
 *   npx tsx scripts/fix-dead-avatar-urls.ts --apply   # aplica null
 */

import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const TENANT = "pianolouvorja";
const APPLY = process.argv.includes("--apply");

/** avatar servido pela própria API (pipeline media/custom) — nunca mexe. */
function isOwnMedia(url: string): boolean {
  return (
    url.includes("/media/") ||
    url.includes("/custom/") ||
    url.startsWith("/media") ||
    url.startsWith("/custom")
  );
}

async function isDeadUrl(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
    });
    return !res.ok;
  } catch {
    // HEAD pode não ser suportado — tenta GET antes de declarar morto
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(5000),
      });
      return !res.ok;
    } catch {
      return true; // DNS/timeout/5xx → morto
    }
  }
}

async function main() {
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!serviceAccount) {
    console.error(
      "FIREBASE_SERVICE_ACCOUNT ausente — abortando (nunca rodar sem credencial).",
    );
    process.exit(1);
  }
  const sa =
    typeof serviceAccount === "string" && serviceAccount.trim().startsWith("{")
      ? JSON.parse(serviceAccount)
      : JSON.parse(Buffer.from(serviceAccount, "base64").toString("utf8"));
  if (getApps().length === 0) {
    initializeApp({ credential: cert(sa) });
  }
  const db = getFirestore();

  const snap = await db
    .collection("members")
    .where("tenant_id", "==", TENANT)
    .get();

  const counters = {
    docs: snap.size,
    externos: 0,
    vivos: 0,
    mortos: 0,
    nullificados: 0,
    jaNull: 0,
  };
  const dead: { id: string; email: string; url: string }[] = [];

  for (const doc of snap.docs) {
    const data = doc.data() as {
      email?: string;
      avatar_url?: string | null;
    };
    const url = data.avatar_url;
    if (!url) {
      counters.jaNull++;
      continue;
    }
    if (isOwnMedia(url)) continue;
    counters.externos++;
    if (await isDeadUrl(url)) {
      counters.mortos++;
      dead.push({
        id: doc.id,
        email: data.email ?? doc.id,
        url,
      });
    } else {
      counters.vivos++;
    }
  }

  console.log("== AC8 fix-dead-avatar-urls ==");
  console.log(`modo:            ${APPLY ? "APPLY" : "DRY-RUN"}`);
  console.log(`docs (tenant):   ${counters.docs}`);
  console.log(`avatar já null:  ${counters.jaNull}`);
  console.log(`avatar externo:  ${counters.externos}`);
  console.log(`  vivos:         ${counters.vivos}`);
  console.log(`  mortos:        ${counters.mortos}`);
  for (const d of dead) {
    console.log(`    ✗ ${d.email} — ${d.url}`);
    if (APPLY) {
      await db.collection("members").doc(d.id).update({ avatar_url: null });
      counters.nullificados++;
    }
  }
  if (APPLY) console.log(`nullificados:    ${counters.nullificados}`);
  else if (dead.length > 0)
    console.log("(dry-run — nada escrito; rode com --apply para aplicar)");
}

main().catch((err) => {
  console.error("falhou:", err);
  process.exit(1);
});
