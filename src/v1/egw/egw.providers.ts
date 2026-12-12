// Registry de providers de conteúdo EGW (W15) — SPEC §5.3/D8.
// Em PRODUÇÃO o registry nasce VAZIO: nenhum provider de conteúdo real
// é registrável em v1 (rights proof pendente + EULA veda database-service).
import type { EgwContentProvider } from "./egw.types.js";

export class EgwProviderNotFoundError extends Error {
  constructor(public readonly provider_id: string) {
    super(`egw provider não registrado: ${provider_id}`);
    this.name = "EgwProviderNotFoundError";
  }
}

export class EgwDuplicateProviderError extends Error {
  constructor(provider_id: string) {
    super(
      `egw provider duplicado: ${provider_id} (provider_id deve ser único)`,
    );
    this.name = "EgwDuplicateProviderError";
  }
}

export class EgwProviderRegistry {
  #providers = new Map<string, EgwContentProvider>();

  /** Registra provider com provider_id único. */
  register(provider: EgwContentProvider): this {
    if (this.#providers.has(provider.provider_id)) {
      throw new EgwDuplicateProviderError(provider.provider_id);
    }
    this.#providers.set(provider.provider_id, provider);
    return this;
  }

  /** Recupera provider — id desconhecido LANÇA (nunca fallback silencioso). */
  get(provider_id: string): EgwContentProvider {
    const provider = this.#providers.get(provider_id);
    if (!provider) throw new EgwProviderNotFoundError(provider_id);
    return provider;
  }

  /** Lista os provider_ids registrados. */
  list(): string[] {
    return [...this.#providers.keys()];
  }
}

/**
 * Registry de PRODUÇÃO — nasce vazio (D8). Registrar um provider de
 * conteúdo real exigirá rights proof anexada (futuro, PG-013/PG-045).
 */
export function createProductionEgwProviderRegistry(): EgwProviderRegistry {
  return new EgwProviderRegistry();
}
