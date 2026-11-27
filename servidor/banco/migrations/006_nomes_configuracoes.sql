-- Nomes editáveis pela interface para o padrão PPSSAA: planta (PP), setor
-- (PPSS) e área (PPSSAA). Sobrepõem o cadastro central (identificacao.js).
CREATE TABLE nomes_locais (
  codigo TEXT PRIMARY KEY CHECK(length(codigo) IN (2, 4, 6) AND codigo NOT GLOB '*[^0-9]*'),
  nome TEXT NOT NULL CHECK(length(trim(nome)) BETWEEN 1 AND 60),
  atualizado_em INTEGER NOT NULL
) STRICT;

-- Nome dado pelo painel: a próxima detecção não o troca pelo nome do firmware
ALTER TABLE dispositivos ADD COLUMN nome_manual INTEGER NOT NULL DEFAULT 0 CHECK(nome_manual IN (0, 1));

-- Ajustes do servidor (retenção das leituras, aviso de ESP32 sem dados)
CREATE TABLE configuracoes (
  chave TEXT PRIMARY KEY,
  valor TEXT NOT NULL
) STRICT;

-- Última leitura e histórico dos sensores por área
CREATE INDEX idx_eventos_tipo_setor_data ON eventos(tipo, setor_id, registrado_em DESC, id DESC);
