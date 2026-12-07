-- 042: Repara covers dos álbuns Infantis/Doxologia apontando para files
-- com URL inventada (/covers/9000.png ... 9000/9010-9014 nunca existiram
-- no upstream nem no mirror — 404 no app). Os files corretos são os
-- 90001-90005 do migration 016/017 (mesmas URLs do upstream, ex.:
-- covers/jesus_criancas.jpg, espelháveis on-demand).
-- Idempotente: repointa sempre (UPDATE incondicional é seguro) e zera a
-- URL dos files bogus caso ainda existam.
UPDATE albums SET id_file_image = 90004 WHERE id_album IN (9000, 9013);
UPDATE albums SET id_file_image = 90001 WHERE id_album = 9010;
UPDATE albums SET id_file_image = 90003 WHERE id_album = 9011;
UPDATE albums SET id_file_image = 90002 WHERE id_album = 9012;
UPDATE albums SET id_file_image = 90005 WHERE id_album = 9014;
UPDATE files SET url = NULL WHERE id_file IN (4751, 4752, 4753, 4754, 4755, 4756)
  AND url LIKE '/covers/90%';
