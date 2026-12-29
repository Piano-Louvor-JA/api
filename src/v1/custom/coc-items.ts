/**
 * Lista fechada de itens do Código de Conduta v1.0 (frozen) citáveis em
 * pareceres e strikes. Chaves estáveis (a UI traduz); `2.*` = tabela "O que não
 * é permitido". BD-4: Ezequias valida o texto final no Release.
 */
export const COC_ITEMS = [
  "1.1", // glorifica a Deus
  "1.2", // o nobre e o melhor
  "1.3", // mensagem espiritual genuína
  "1.4", // equilíbrio e autenticidade
  "1.5", // diversidade cultural
  "1.6", // respeito entre membros
  "2.doutrina",
  "2.improprio",
  "2.copyright",
  "2.spam",
  "2.conduta",
] as const;
export type CocItem = (typeof COC_ITEMS)[number];

export const isCocItem = (v: unknown): v is CocItem =>
  typeof v === "string" && (COC_ITEMS as readonly string[]).includes(v);

/** Item sugerido pelo Código a partir da categoria do report (RF-2.2). */
export const SUGGESTED_COC: Record<string, CocItem> = {
  doutrina: "2.doutrina",
  improprio: "2.improprio",
  copyright: "2.copyright",
  spam: "2.spam",
  outro: "1.6",
};
