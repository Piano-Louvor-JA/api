import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { secretKey } from "../palco/relay.js";

const NAME_RE = /^[\p{L}\p{M}'’.\- ]+$/u;

/** Nome e sobrenome, com espaços e acentos normalizados; null = inválido. */
export function cleanName(raw: string): string | null {
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length > 80 || !NAME_RE.test(name)) return null;
  const words = name.split(" ").filter((word) => /\p{L}/u.test(word));
  if (words.length < 2 || words.join("").length < 4) return null;
  return name;
}

/** Mesmo nome com outra caixa, acento ou espaço dá a mesma chave. */
export function nameKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, " ")
    .trim();
}

/**
 * Celular em formato único (E.164 sem o "+"); null = inválido. Sem "+" é
 * brasileiro: DDD + 9 dígitos, com ou sem 0 e 55 na frente.
 */
export function normalizePhone(raw: string): string | null {
  const text = raw.trim();
  let digits = text.replace(/\D/g, "");
  if (/(\d)\1{7}$/.test(digits)) return null;
  if (text.startsWith("+") && !digits.startsWith("55")) {
    return digits.length >= 8 && digits.length <= 15 ? digits : null;
  }
  digits = digits.replace(/^0+/, "");
  if (digits.length === 13 && digits.startsWith("55")) digits = digits.slice(2);
  return /^[1-9][1-9]9\d{8}$/.test(digits) ? `55${digits}` : null;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Código irreversível do dado pessoal, diferente em cada sorteio. */
export function personalHash(kind: string, code: string, value: string) {
  return createHmac("sha256", secretKey())
    .update(`raffle:${kind}:${code}:${value}`)
    .digest("hex");
}

export function matchesHash(token: string, expected: string): boolean {
  return timingSafeEqual(Buffer.from(sha256(token)), Buffer.from(expected));
}
