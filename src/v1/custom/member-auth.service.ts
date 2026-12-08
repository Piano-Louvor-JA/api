/**
 * SPEC piano-site-area-membro v1.0.0 — A1/A4: operações Firebase Auth de
 * membro (criação de conta no primeiro acesso, link de definição de senha)
 * + envio do email de convite. Injetável para testes (override explícito).
 *
 * Regra dura (AC1b): a senha NUNCA viaja em texto — o acesso inicial usa
 * link "defina sua senha" (generatePasswordResetLink) do Firebase.
 */
import { getFirebaseApp } from "./firebase-auth.middleware.js";

export type MemberAuthAdmin = {
  getUserByEmail(email: string): Promise<{ uid: string }>;
  createUser(input: { email: string }): Promise<{ uid: string }>;
  generatePasswordResetLink(email: string): Promise<string>;
};

let adminOverride: MemberAuthAdmin | null = null;
let mailOverride:
  | ((
      to: string,
      subject: string,
      html: string,
      text: string,
    ) => Promise<boolean>)
  | null = null;

export function setMemberAdminForTests(admin: MemberAuthAdmin | null): void {
  adminOverride = admin;
}

export function setMemberMailForTests(
  mail:
    | ((
        to: string,
        subject: string,
        html: string,
        text: string,
      ) => Promise<boolean>)
    | null,
): void {
  mailOverride = mail;
}

async function getAdmin(): Promise<MemberAuthAdmin> {
  if (adminOverride) return adminOverride;
  const app = await getFirebaseApp();
  const { getAuth } = await import("firebase-admin/auth");
  return getAuth(app) as unknown as MemberAuthAdmin;
}

async function sendMail(
  to: string,
  subject: string,
  html: string,
  text: string,
): Promise<boolean> {
  if (mailOverride) return mailOverride(to, subject, html, text);
  const { sendEmail } = await import("./mail.service.js");
  return sendEmail(to, subject, html, text);
}

export function isUserNotFound(e: unknown): boolean {
  return (
    e instanceof Error &&
    ((e as Error & { code?: string }).code === "auth/user-not-found" ||
      e.message.includes("user-not-found") ||
      e.message.includes("no user record"))
  );
}

/** Anti-enumeration (A1/AC1b): existe conta Auth para este e-mail? */
export async function hasAuthUser(email: string): Promise<boolean> {
  const admin = await getAdmin();
  try {
    await admin.getUserByEmail(email.trim().toLowerCase());
    return true;
  } catch (e) {
    if (isUserNotFound(e)) return false;
    throw e;
  }
}

export type InviteResult = { email: string; ok: boolean; error?: string };

/**
 * Cria a conta Auth do membro (se ainda não existir) e envia o email
 * "Defina sua senha". Idempotente: conta existente → não recria, não reenvia.
 * Retorna { created: false } quando a conta já existia.
 */
export async function createMemberAccountWithInvite(
  email: string,
  siteUrl: string,
): Promise<{ created: boolean; emailSent: boolean }> {
  const admin = await getAdmin();
  const normalized = email.trim().toLowerCase();
  try {
    await admin.getUserByEmail(normalized);
    return { created: false, emailSent: false };
  } catch (e) {
    if (!isUserNotFound(e)) throw e;
  }
  await admin.createUser({ email: normalized });
  return {
    created: true,
    emailSent: await sendInviteEmail(normalized, siteUrl),
  };
}

/** Envia o email de definição de senha (link Firebase, uso único). */
export async function sendInviteEmail(
  email: string,
  siteUrl: string,
): Promise<boolean> {
  const admin = await getAdmin();
  const link = await admin.generatePasswordResetLink(email);
  const subject =
    "Defina sua senha e ative sua área de membro — PIANO Louvor JA";
  const html = renderInviteHtml(link, siteUrl);
  const text = `Defina sua senha para ativar sua área de membro: ${link}`;
  return sendMail(email, subject, html, text);
}

function renderInviteHtml(link: string, siteUrl: string): string {
  return `<!DOCTYPE html>
<html lang="pt-BR"><body style="font-family:Arial,sans-serif">
<p>Olá!</p>
<p>Você foi aprovado(a) na comunidade PIANO Louvor JA. Defina sua senha para
ativar sua área de membro:</p>
<p><a href="${link}">Definir minha senha</a></p>
<p>Depois de definir a senha, acesse sua área em
<a href="${siteUrl}/minha-area">${siteUrl}/minha-area</a>.</p>
<p>Se você não solicitou este email, ignore — o link é de uso único e expira.</p>
<p>— Equipe PIANO Louvor JA</p>
</body></html>`;
}
