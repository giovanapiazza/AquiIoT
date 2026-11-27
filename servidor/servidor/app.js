const express = require('express')
const cors = require('cors')
const { HttpError, queryFilters } = require('./validation')

function numericId(value, name) {
  if (!/^\d{1,15}$/.test(value)) throw new HttpError(400, `Identificador de ${name} inválido.`)
  return Number(value)
}

// POST /aviso do ESP32 do setor (setor_configuravel.ino): X-API-Key + mensagem
async function postAviso(ip, mensagem, chave) {
  const response = await fetch(`http://${ip}/aviso`, {
    method: 'POST',
    headers: { 'X-API-Key': chave, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ mensagem }),
    signal: AbortSignal.timeout(4000),
  })
  return { status: response.status, texto: (await response.text()).slice(0, 200) }
}

// chaveAviso = PADRAO_CHAVE_SERVIDOR do firmware (ou a da aba Avançada)
function createApp(repository, { chaveAviso = process.env.AVISO_CHAVE || 'MUDE_ESTA_CHAVE_DO_SERVIDOR', enviarAviso = postAviso } = {}) {
  const app = express()
  app.use(cors())
  app.use(express.json({ limit: '32kb' }))
  app.use((req, res, next) => {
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
  // Aviso sonoro: manda POST /aviso a cada ESP32 da área, que toca o buzzer
  app.post('/api/setores/:id/apitar', async (req, res) => {
    const id = numericId(req.params.id, 'setor')
    const alvos = repository.sectorTargets(id)
    if (!alvos.length) throw new HttpError(409, 'Nenhum ESP32 desta área informou o endereço ainda. Ligue o ESP32 e espere ele conectar ao servidor.')
    const mensagem = typeof req.body.mensagem === 'string' && req.body.mensagem.trim() ? req.body.mensagem.trim().slice(0, 200) : 'Aviso sonoro pela interface.'
    const resultados = await Promise.all(alvos.map(async ({ esp32, ip, buzzer }) => {
      try {
        const { status, texto } = await enviarAviso(ip, mensagem, chaveAviso)
        return { esp32, ip, buzzer, ok: status >= 200 && status < 300, status, resposta: texto }
      } catch (error) {
        return { esp32, ip, buzzer, ok: false, erro: error.name === 'TimeoutError' || error.name === 'AbortError' ? 'sem resposta' : error.cause?.code || error.message }
      }
    }))
    repository.recordBuzzer(id, resultados)
    if (resultados.some(r => r.ok)) return res.json({ resultados })
    const motivo = resultados.map(r => `${r.esp32} (${r.ip}): ${r.erro || r.resposta || `HTTP ${r.status}`}`).join('; ')
    res.status(502).json({ erro: `O aviso não chegou ao ESP32. ${motivo}`, resultados })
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
module.exports = { createApp }
