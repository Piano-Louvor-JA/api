<!--
  PR Template — pianolouvorja/api
  Base: SEMPRE `staging` (DEPLOY.md). main só via PR de staging.
  Uma PR única quando a funcionalidade INTEIRA estiver pronta (F0..F5) — NÃO uma PR por fase.
  Commits por fase dentro da branch feat/...
-->

## 📋 Descrição
<!-- O que muda e por quê. Link para issue/spec se houver. -->

## ✅ Checklist de Qualidade (obrigatório)
- [ ] `npm run lint` passa
- [ ] `npm run typecheck` passa
- [ ] `npm run test` passa
- [ ] `npm run build` passa
- [ ] Docker build + smoke test passam

## 🎯 Consumidores impactados (paridade api↔app↔web↔APK)
- [ ] Nenhum (mudança isolada)
- [ ] `pianolouvorja/app` (desktop Electron) — endpoints: ____
- [ ] `pianolouvorja/web` (Vue 3) — endpoints: ____
- [ ] `pianolouvorja/apk` (Flutter) — endpoints: ____
- [ ] Outro: ____

## 🧪 Como testar localmente
```bash
# passos para reproduzir/validar
```
