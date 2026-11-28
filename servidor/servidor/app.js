const express = require('express')
const cors = require('cors')
const { HttpError, queryFilters } = require('./validation')

function numericId(value, name) {
  if (!/^\d{1,15}$/.test(value)) throw new HttpError(400, `Identificador de ${name} inválido.`)
  return Number(value)
}

// Fila de avisos sonoros. Cada ESP32 com buzzer pergunta a cada poucos
// segundos (GET /api/avisos/:esp32) se há aviso para ele: funciona com o ESP32
// em qualquer rede, porque é ele que abre a conexão, como nos outros envios.
// Quem pede o aviso espera até `esperaMs` pela entrega; depois o aviso continua
// na fila até `expiraMs`. Áudio (PCM 8 bits) tem fila própria e sai antes do
// texto: o ESP32 com alto-falante recebe o áudio na mesma consulta.
function createAvisos({ esperaMs = 10000, expiraMs = 60000 } = {}) {
  const filas = { texto: new Map(), audio: new Map() }
  function enfileirar(fila, esp32, conteudo) {
    return new Promise(resolve => {
      const item = fila.get(esp32) ?? { esperando: [] }
      Object.assign(item, { conteudo, criado: Date.now() })
      item.esperando.push(resolve)
      fila.set(esp32, item)
      setTimeout(() => resolve(false), esperaMs).unref?.()
    })
  }
  function tirar(fila, esp32) {
    const item = fila.get(esp32)
    if (!item) return null
    fila.delete(esp32)
    if (Date.now() - item.criado > expiraMs) return null
    item.esperando.forEach(resolve => resolve(true))
    return item.conteudo
  }
  return {
    enviar: (esp32, mensagem) => enfileirar(filas.texto, esp32, mensagem),
    enviarAudio: (esp32, audio) => enfileirar(filas.audio, esp32, audio),
    retirar: esp32 => tirar(filas.texto, esp32),
    retirarAudio: esp32 => tirar(filas.audio, esp32),
  }
}

// Áudio do painel: PCM sem sinal, 8 bits, mono, 8000 amostras/s (o navegador
// converte). 10 s = 80 kB, o que cabe na RAM livre do ESP32 com Wi-Fi e TLS.
const AUDIO_TAXA = 8000
const AUDIO_MAX_BYTES = AUDIO_TAXA * 10

function createApp(repository, { avisos = createAvisos() } = {}) {
  const app = express()
  app.use(cors())
  app.use(express.json({ limit: '32kb' }))
  app.use(express.raw({ type: 'application/octet-stream', limit: AUDIO_MAX_BYTES + 1024 }))
  app.use((req, res, next) => {
    if (Buffer.isBuffer(req.body)) return next()
    if (['POST', 'PUT'].includes(req.method) && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return next(new HttpError(400, 'Envie um objeto JSON.'))
    next()
  })
  app.get('/', (req, res) => res.json({ mensagem: 'API AquiIoT funcionando' }))
  // Cadastro central de nomes do padrão PPSSAATTNN, para as listas da interface
  app.get('/api/identificacao', (req, res) => res.json(repository.catalog()))
  // Troca o nome de uma planta (PP), setor (PPSS) ou área (PPSSAA); nome null
  // volta ao do cadastro central
  app.put('/api/identificacao/:codigo', (req, res) => res.json(repository.setLocalName(req.params.codigo, req.body)))
  app.get('/api/configuracoes', (req, res) => res.json(repository.getSettings()))
  app.put('/api/configuracoes', (req, res) => {
    const settings = repository.updateSettings(req.body)
    // Uma retenção menor vale na hora
    res.json({ ...settings, ...repository.pruneReadings() })
  })
  app.get('/api/dispositivos', (req, res) => res.json(repository.listDevices()))
  app.get('/api/setores', (req, res) => res.json(repository.listSectors()))
  app.post('/api/setores', (req, res) => {
    const { setor, criado } = repository.createSector(req.body)
    res.status(criado ? 201 : 200).json(setor)
  })
  app.put('/api/setores/:id', (req, res) => res.json(repository.updateSector(numericId(req.params.id, 'setor'), req.body)))
  // Histórico de um sensor da área, agrupado para gráfico
  app.get('/api/setores/:id/leituras', (req, res) => {
    const { inicio, fim } = queryFilters({ inicio: req.query.inicio, fim: req.query.fim })
    const pontos = req.query.pontos === undefined ? 120 : /^\d{1,4}$/.test(req.query.pontos) ? Number(req.query.pontos) : NaN
    res.json(repository.sectorHistory(numericId(req.params.id, 'setor'), req.query.sensor, { inicio, fim }, pontos))
  })
  // Leituras brutas do período em CSV (separador ;, padrão do Excel em português)
  app.get('/api/setores/:id/leituras.csv', (req, res) => {
    const { inicio, fim } = queryFilters({ inicio: req.query.inicio, fim: req.query.fim })
    const { setor, leituras } = repository.sectorReadings(numericId(req.params.id, 'setor'), { inicio, fim })
    const cell = value => value === null || value === undefined ? '' : typeof value === 'number' ? String(value).replace('.', ',') : `"${String(value).replaceAll('"', '""')}"`
    const local = value => new Date(value).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
    const lines = [['data_utc', 'data_local', 'esp32', 'temperatura_c', 'umidade_percentual', 'luminosidade_adc', 'som_variacao'].join(';'),
      ...leituras.map(l => [l.data, local(l.data), l.esp32, l.temperatura, l.umidade, l.luminosidade_adc, l.som].map(cell).join(';'))]
    const file = `leituras-${setor.normalize('NFD').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase()}.csv`
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="${file}"`).send('\ufeff' + lines.join('\r\n') + '\r\n')
  })
  // Aviso sonoro: entra na fila dos ESP32 da área com buzzer e espera a entrega
  app.post('/api/setores/:id/apitar', async (req, res) => {
    const id = numericId(req.params.id, 'setor')
    const alvos = repository.sectorTargets(id)
    if (!alvos.length) throw new HttpError(409, 'Esta área ainda não tem ESP32 cadastrado.')
    const mensagem = typeof req.body.mensagem === 'string' && req.body.mensagem.trim() ? req.body.mensagem.trim().slice(0, 200) : 'Aviso sonoro pela interface.'
    const resultados = await Promise.all(alvos.map(async ({ esp32, buzzer }) =>
      // Sem buzzer marcado na gravação, o ESP32 nem consulta a fila
      buzzer === false ? { esp32, buzzer, entregue: false } : { esp32, buzzer, entregue: await avisos.enviar(esp32, mensagem) }))
    repository.recordBuzzer(id, resultados.map(({ esp32, buzzer, entregue }) => ({ esp32, buzzer, entregue })))
    res.json({ resultados: resultados.map(({ esp32, buzzer, entregue }) => ({ esp32, buzzer, entregue })) })
  })
  // Áudio gravado no painel: entra na fila dos ESP32 da área com alto-falante
  app.post('/api/setores/:id/audio', async (req, res) => {
    const id = numericId(req.params.id, 'setor')
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Envie o áudio como application/octet-stream (PCM 8 bits, 8000 Hz).')
    if (req.body.length < AUDIO_TAXA / 4) throw new HttpError(400, 'Áudio curto demais.')
    if (req.body.length > AUDIO_MAX_BYTES) throw new HttpError(413, `O áudio pode ter no máximo ${AUDIO_MAX_BYTES / AUDIO_TAXA} s.`)
    const alvos = repository.sectorTargets(id)
    if (!alvos.length) throw new HttpError(409, 'Esta área ainda não tem ESP32 cadastrado.')
    const audio = Buffer.from(req.body)
    const resultados = await Promise.all(alvos.map(async ({ esp32, altoFalante }) =>
      altoFalante === false ? { esp32, altoFalante, entregue: false } : { esp32, altoFalante, entregue: await avisos.enviarAudio(esp32, audio) }))
    repository.recordAudio(id, resultados, audio.length / AUDIO_TAXA)
    res.json({ resultados })
  })
  // Consulta do ESP32: 200 com o áudio (application/octet-stream) ou com o
  // texto do aviso, ou 204 sem aviso
  app.get('/api/avisos/:esp32', (req, res) => {
    if (!/^[\w-]{1,40}$/.test(req.params.esp32)) throw new HttpError(400, 'Identificador de ESP32 inválido.')
    const audio = avisos.retirarAudio(req.params.esp32)
    if (audio) return res.set('X-Taxa-Amostragem', String(AUDIO_TAXA)).type('application/octet-stream').send(audio)
    const mensagem = avisos.retirar(req.params.esp32)
    if (mensagem === null) return res.status(204).end()
    res.type('text/plain').send(mensagem)
  })
  app.delete('/api/setores/:id', (req, res) => res.json(repository.deleteSector(numericId(req.params.id, 'setor'))))
  // Alertas: regras por limite de sensor e os alertas que elas geram
  app.get('/api/alertas/regras', (req, res) => res.json(repository.listAlertRules()))
  app.post('/api/alertas/regras', (req, res) => res.status(201).json(repository.createAlertRule(req.body)))
  app.put('/api/alertas/regras/:id', (req, res) => res.json(repository.updateAlertRule(numericId(req.params.id, 'regra'), req.body)))
  app.delete('/api/alertas/regras/:id', (req, res) => res.json(repository.deleteAlertRule(numericId(req.params.id, 'regra'))))
  app.get('/api/alertas', (req, res) => {
    const estado = req.query.estado ?? 'abertos'
    if (!['abertos', 'todos'].includes(estado)) throw new HttpError(400, 'estado deve ser "abertos" ou "todos".')
    res.json(repository.listAlerts({ estado, limite: queryFilters({ limite: req.query.limite ?? '200' }).limite }))
  })
  app.post('/api/alertas/:id/reconhecer', (req, res) => res.json(repository.acknowledgeAlert(numericId(req.params.id, 'alerta'))))
  app.get('/api/eventos', (req, res) => res.json(repository.listEvents(queryFilters(req.query))))
  app.get('/api/eventos/sistema', (req, res) => res.json(repository.listEvents(queryFilters(req.query), true)))
  app.post('/api/eventos', (req, res) => res.status(201).json(repository.recordEvent(req.body)))
  app.get('/api/localizacoes', (req, res) => res.json(repository.listLocations(queryFilters(req.query))))
  app.post('/api/localizacao', (req, res) => res.status(201).json(repository.recordLocation(req.body)))
  app.post('/api/saida', (req, res) => res.json(repository.recordDeparture(req.body)))
  app.get('/api/leituras', (req, res) => res.json(repository.listReadings(queryFilters(req.query))))
  app.post('/api/leituras', (req, res) => res.status(201).json(repository.recordReading(req.body)))
  app.get('/api/dispositivos/:id', (req, res) => {
    const device = repository.getDevice(req.params.id)
    if (!device) throw new HttpError(404, 'Dispositivo não encontrado.')
    res.json(device)
  })
  app.put('/api/dispositivos/:id', (req, res) => res.json(repository.saveDevice(req.params.id, req.body)))
  app.delete('/api/dispositivos/:id', (req, res) => res.json(repository.deleteDevice(req.params.id)))
  app.get('/api/dispositivos/:id/localizacao', (req, res) => {
    const device = repository.getDevice(req.params.id)
    if (!device) throw new HttpError(404, 'Dispositivo não encontrado.')
    res.json(device)
  })
  app.get('/api/dispositivos/:id/historico', (req, res) => {
    if (!repository.getDevice(req.params.id)) throw new HttpError(404, 'Dispositivo não encontrado.')
    res.json(repository.listLocations({ ...queryFilters(req.query), dispositivo: req.params.id }))
  })
  app.get('/api/dispositivos/:id/leituras/ultima', (req, res) => res.json(repository.latestReadings(req.params.id)))
  app.get('/api/setores/:id/dispositivos', (req, res) => {
    const sector = repository.listSectors().find(item => item.id === numericId(req.params.id, 'setor'))
    if (!sector) throw new HttpError(404, 'Setor não encontrado.')
    res.json(repository.listDevices(sector.nome))
  })
  app.use((req, res) => res.status(404).json({ erro: 'Rota não encontrada.' }))
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    if (error.status && error.status >= 400 && error.status < 500) return res.status(error.status).json({ erro: error instanceof HttpError ? error.message : 'Requisição inválida.' })
    console.error('Erro ao acessar o banco de dados:', error)
    res.status(500).json({ erro: 'Não foi possível concluir a operação no banco de dados.' })
  })
  return app
}
module.exports = { createApp, createAvisos, AUDIO_TAXA, AUDIO_MAX_BYTES }
