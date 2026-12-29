/**
 * Retenção LGPD da moderação (SPEC-F5 §Privacidade; review R3).
 * Após `months` (padrão 24) da decisão: apaga o TEXTO LIVRE (reason/note/justificativa)
 * e mantém os fatos (contagens, categorias, decisões) que alimentam transparência,
 * limiar e escada de strikes. Casos sem decisão nunca são tocados. Idempotente.
 */
import type { Database } from "better-sqlite3";

export const RETENTION_MARK = "[removido por retenção]";

export interface PurgeResult {
  cases: number;
}

export function purgeModerationRetention(
  db: Database,
  opts: { now?: Date; months?: number } = {},
): PurgeResult {
  const now = opts.now ?? new Date();
  const months = opts.months ?? 24;
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  const cut = cutoff.toISOString();

  const run = db.transaction((): PurgeResult => {
    // só casos decididos há mais de `months`, ainda com texto a apagar (idempotência)
    const cases = db
      .prepare(
        `SELECT id FROM moderation_cases
          WHERE decided_at IS NOT NULL AND decided_at < ?
            AND (EXISTS (SELECT 1 FROM content_reports r WHERE r.case_id = moderation_cases.id AND r.reason IS NOT NULL)
              OR EXISTS (SELECT 1 FROM moderation_opinions o WHERE o.case_id = moderation_cases.id AND o.note <> ?))`,
      )
      .all(cut, RETENTION_MARK) as { id: number }[];
    const rep = db.prepare(
      `UPDATE content_reports SET reason = NULL, decision_note = NULL WHERE case_id = ?`,
    );
    const op = db.prepare(
      `UPDATE moderation_opinions SET note = ? WHERE case_id = ?`,
    );
    for (const { id } of cases) {
      rep.run(id);
      op.run(RETENTION_MARK, id);
    }
    return { cases: cases.length };
  });
  return run();
}
