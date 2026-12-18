import { z } from "zod";

// Custom Collections
export const CustomCollectionSchema = z.object({
  id_collection: z.number(),
  name: z.string(),
  description: z.string().nullable(),
  cover_url: z.string().nullable().optional(),
  owner_id: z.number().nullable().optional(),
  author_name: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  // campos do SELECT * (api#82/#24/#25) — opcionais p/ compat
  visibility: z.enum(["public", "private"]).optional(),
  client_uuid: z.string().nullable().optional(),
  deleted_at: z.number().nullable().optional(),
  updated_at_ms: z.number().nullable().optional(),
  is_owner: z.number().optional(),
  musics_count: z.number().optional(),
  // SPEC admin-conteudo-global v1.1.0 RF-03 (D6): aditivo, retro-compat.
  owner_name: z.string().nullable().optional(),
  tenant_id: z.string().openapi({ readOnly: true }).optional(),
  // t_c68a47ac: privacidade da capa (1 = só dono; resposta sempre 0/1)
  cover_private: z.number().optional(),
});

// SPEC admin-conteudo-global v1.1.0 (D2/D3): payloads admin congelados
export const AdminCollectionSchema = z.object({
  id_collection: z.number(),
  name: z.string(),
  description: z.string().nullable(),
  cover_url: z.string().nullable(),
  visibility: z.enum(["public", "private"]),
  owner_id: z.number().nullable(),
  author_name: z.string().nullable(),
  owner_name: z.string().nullable(),
  musics_count: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  // F5-3: estado da moderação (distinto de visibility). Nunca null: ausente = 'ativo'.
  moderation_state: z.enum(["ativo", "desativado"]),
  moderation_reason: z.string().nullable(),
});

export const AdminMusicSchema = z.object({
  id_music: z.number(),
  id_collection: z.number(),
  name: z.string().nullable(),
  lyric: z.string().nullable(),
  auxiliary_lyric: z.string().nullable(),
  id_file_audio: z.number().nullable(),
  id_file_instrumental: z.number().nullable(),
  id_file_image: z.number().nullable(),
  duration: z.number().nullable(),
  official_music_id: z.number().nullable(),
  owner_id: z.number().nullable(),
  client_uuid: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  owner_name: z.string().nullable(),
  collection_name: z.string(),
  collection_visibility: z.enum(["public", "private"]),
  audio_url: z.string().nullable(),
  instrumental_url: z.string().nullable(),
  image_url: z.string().nullable(),
  moderation_state: z.enum(["ativo", "desativado"]),
  moderation_reason: z.string().nullable(),
});

// D4: meta uniforme page (padrão do schema de coletâneas)
export const AdminListMetaSchema = z.object({
  total: z.number(),
  page: z.number(),
  per_page: z.number(),
  last_page: z.number(),
});

export const AdminCollectionsListResponseSchema = z.object({
  data: z.array(AdminCollectionSchema),
  meta: AdminListMetaSchema,
});

export const AdminMusicsListResponseSchema = z.object({
  data: z.array(AdminMusicSchema),
  meta: AdminListMetaSchema,
});

export const CustomCollectionsListResponseSchema = z.object({
  data: z.array(CustomCollectionSchema),
  meta: z.object({
    total: z.number(),
    page: z.number(),
    per_page: z.number(),
    last_page: z.number(),
  }),
});

export const CreateCustomCollectionSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  author_name: z.string().max(80).nullable().optional(),
  visibility: z.enum(["public", "private"]).optional(),
  cover_url: z.string().nullable().optional(),
  // t_c68a47ac: privacidade da capa (default 1 = só o dono vê cover_url)
  cover_private: z.boolean().optional(),
});

export const UpdateCustomCollectionSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
  cover_url: z.string().nullable().optional(),
  visibility: z.enum(["public", "private"]).optional(),
  cover_private: z.boolean().optional(),
});

// Custom Musics
export const CustomMusicSchema = z.object({
  id_music: z.number(),
  id_collection: z.number(),
  // 020: name nullable (música pode ser só link p/ hino oficial)
  name: z.string().nullable(),
  lyric: z.string().nullable(),
  auxiliary_lyric: z.string().nullable(),
  id_file_audio: z.number().nullable(),
  id_file_instrumental: z.number().nullable(),
  id_file_image: z.number().nullable(),
  duration: z.number().nullable(),
  // Link p/ hino oficial (null = música própria do usuário)
  official_music_id: z.number().nullable().optional(),
  // 022/025: ownership e sync
  owner_id: z.number().nullable().optional(),
  client_uuid: z.string().nullable().optional(),
  deleted_at: z.number().nullable().optional(),
  updated_at_ms: z.number().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  // Nested
  audio_url: z.string().nullable().optional(),
  instrumental_url: z.string().nullable().optional(),
  image_url: z.string().nullable().optional(),
  image_position: z.number().nullable().optional(),
});

export const CustomMusicsListResponseSchema = z.object({
  data: z.array(CustomMusicSchema),
  meta: z.object({
    total: z.number(),
    per_page: z.number(),
    current_page: z.number(),
    last_page: z.number(),
  }),
});

export const CreateCustomMusicSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    lyric: z.string().optional(),
    auxiliary_lyric: z.string().optional(),
    id_file_audio: z.number().optional(),
    id_file_instrumental: z.number().optional(),
    id_file_image: z.number().optional(),
    duration: z.number().optional(),
    // Hino oficial da API (link): id_music da tabela musics. Quando presente,
    // a faixa é um atalho — playback/letra resolvem pelo catálogo oficial.
    official_music_id: z.number().int().positive().optional(),
    // Dedup de imports (app#336 fase 3): uuid v5 determinístico do hash do
    // conteúdo. Mesmo arquivo do mesmo dono = mesmo uuid = no-op na rota.
    client_uuid: z.string().min(8).max(64).optional(),
  })
  .refine(
    (v) => v.official_music_id != null || (v.name?.trim().length ?? 0) > 0,
    {
      message: "name é obrigatório quando official_music_id não é informado",
      path: ["name"],
    },
  );

export const UpdateCustomMusicSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  lyric: z.string().optional(),
  auxiliary_lyric: z.string().optional(),
  // SPEC-audio-removal v1.1.0: null explícito REMOVE o vínculo (field ausente mantém).
  id_file_audio: z.number().nullable().optional(),
  id_file_instrumental: z.number().nullable().optional(),
  id_file_image: z.number().nullable().optional(),
  duration: z.number().optional(),
});

// Custom Lyrics (estrofes)
export const CustomLyricSchema = z.object({
  id_lyric: z.number(),
  id_music: z.number(),
  lyric: z.string().nullable(),
  aux_lyric: z.string().nullable(),
  id_file_image: z.number().nullable(),
  time: z.string().nullable(),
  instrumental_time: z.string().nullable(),
  show_slide: z.number(),
  order: z.number(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  // Nested
  image_url: z.string().nullable().optional(),
  image_position: z.number().nullable().optional(),
});

export const CustomLyricsListResponseSchema = z.object({
  data: z.array(CustomLyricSchema),
});

export const CreateCustomLyricSchema = z.object({
  lyric: z.string().min(1),
  aux_lyric: z.string().optional(),
  id_file_image: z.number().optional(),
  time: z.string().optional(),
  instrumental_time: z.string().optional(),
  show_slide: z.number().optional(),
  order: z.number().optional(),
});

export const UpdateCustomLyricSchema = z.object({
  lyric: z.string().min(1).optional(),
  aux_lyric: z.string().optional(),
  /** null = limpar o background da estrofe. */
  id_file_image: z.number().nullable().optional(),
  time: z.string().optional(),
  instrumental_time: z.string().optional(),
  show_slide: z.number().optional(),
  order: z.number().optional(),
});

// Import .slja
export const ImportSljaResponseSchema = z.object({
  success: z.boolean(),
  collection_id: z.number().optional(),
  music_id: z.number().optional(),
  message: z.string(),
});

// Export .slja
export const ExportSljaRequestSchema = z.object({
  collection_id: z.number(),
  music_id: z.number().optional(),
});
export const RegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  displayName: z.string().min(1).max(80),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

/** Pedido de reset: só o e-mail. Resposta SEMPRE 200 (não revela se o
 * e-mail existe — evita enumeração de contas). */
export const ForgotPasswordSchema = z.object({
  email: z.string().email(),
});

/** Efetiva o reset: token (válido, não expirado, 1h) + senha nova. */
export const ResetPasswordSchema = z.object({
  token: z.string().min(16),
  password: z.string().min(8),
});

export const AuthResponseSchema = z.object({
  token: z.string().min(1),
  user: z.object({
    id_user: z.number(),
    email: z.string().email(),
    // custom_users.display_name é nullable — registro pode não informar nome
    displayName: z.string().nullable(),
  }),
});

export const MeResponseSchema = z.object({
  user: z.object({
    id_user: z.number(),
    email: z.string().email(),
    displayName: z.string().nullable(),
  }),
  // F5-0 (aditivo): papéis da comunidade; [] para usuário comum.
  roles: z
    .array(
      z.object({
        role: z.enum(["admin", "gm"]),
        status: z.enum(["active", "paused"]),
        term_end: z.string().nullable(),
      }),
    )
    .default([]),
});

/** Exclusão de conta: a senha atual é obrigatória nas sessões de token opaco
 * de contas com senha local. Sessões Firebase (ID token) não mandam senha: o
 * cliente reautentica no Firebase antes de chamar. */
export const DeleteAccountSchema = z.object({
  password: z.string().min(1).optional(),
});
