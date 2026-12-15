import { join } from "node:path";

/**
 * Root de mídia servido pelo `/file` (compat.ts) e espelhado pelo sync
 * (sync-admin.service.ts). Mesmo processo ⇒ mesmo cwd ⇒ mesmo diretório por
 * construção (SPEC sync-fixes v1.1.1, D19). Não ler env MEDIA_DIR aqui: é dead
 * config e mudaria o comportamento do /file.
 */
export function getMediaDir(): string {
  return join(process.cwd(), "media");
}
