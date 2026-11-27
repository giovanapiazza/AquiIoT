const { test } = require('node:test')
const assert = require('node:assert/strict')
const { openDatabase } = require('../../banco')
const { createRepository } = require('../repository')
const { createApp } = require('../app')

const START = Date.parse('2026-11-27T12:00:00.000Z')

function setup(t) {
  const db = openDatabase(':memory:')
  let now = START
  const repo = createRepository(db, { clock: () => now })
  t.after(() => db.close())
  return { db, repo, setTime: value => { now = value }, advance: ms => { now += ms } }
}
const reading = (repo, values, setor = '010302') => repo.recordEvent({ tipo: 'leitura_setor', setor, mensagem: 'Leitura', detalhes: { esp32: `${setor}0201`, temperatura_c: 24.5, umidade_percentual: 60, luminosidade_adc: 2000, som_variacao: 30, ...values } })

test('nomes de planta, setor e área são editáveis e renomeiam as áreas cadastradas', t => {
  const { repo, db } = setup(t)
  repo.createSector({ codigo: '010302', esp32: '0103020201' })
  repo.createSector({ codigo: '010303', esp32: '0103030201' })
  let catalog = repo.setLocalName('010302', { nome: 'UTI' })
  assert.equal(catalog.plantas['01'].setores['03'].areas['02'], 'UTI')
  assert.deepEqual(repo.listSectors().map(s => s.nome), ['Hospital · Enfermaria · UTI', 'Hospital · Enfermaria · Ala C'])
  catalog = repo.setLocalName('01', { nome: 'Hospital Central' })
  assert.equal(catalog.plantas['01'].nome, 'Hospital Central')
  assert.deepEqual(repo.listSectors().map(s => s.nome), ['Hospital Central · Enfermaria · UTI', 'Hospital Central · Enfermaria · Ala C'])
  // Detecções e novas áreas usam o nome editado
  assert.equal(repo.recordLocation({ codigo: '0103020301', rssi: -50 }).setor, 'Hospital Central · Enfermaria · UTI')
  assert.equal(repo.recordLocation({ codigo: '0103010302', rssi: -50 }).setor, 'Hospital Central · Enfermaria · Ala A')
  // Código sem nome no cadastro central ganha nome e aparece nas listas
  catalog = repo.setLocalName('0105', { nome: 'Laboratório' })
  assert.equal(catalog.plantas['01'].setores['05'].nome, 'Laboratório')
  // Nome repetido é conflito; null volta ao nome do cadastro central
  assert.throws(() => repo.setLocalName('010302', { nome: 'Ala C' }), /Já existe/)
  repo.setLocalName('010302', { nome: null })
  assert.equal(repo.listSectors()[0].nome, 'Hospital Central · Enfermaria · Ala B')
  assert.throws(() => repo.setLocalName('123', { nome: 'X' }), /Código/)
  assert.ok(db.prepare("SELECT count(*) AS n FROM eventos WHERE tipo = 'renomeacao'").get().n >= 3)
})

test('área de nome livre é renomeada direto e aceita descrição', t => {
  const { repo } = setup(t)
  const { setor } = repo.createSector({ nome: 'Laboratório' })
  repo.createSector({ nome: 'Oficina' })
  assert.equal(repo.updateSector(setor.id, { nome: 'Lab 2', descricao: 'Bancadas' }).nome, 'Lab 2')
  assert.equal(repo.listSectors()[0].descricao, 'Bancadas')
  assert.throws(() => repo.updateSector(setor.id, { nome: 'Oficina' }), /Já existe/)
  const coded = repo.createSector({ codigo: '010302' }).setor
  assert.throws(() => repo.updateSector(coded.id, { nome: 'X' }), /identificacao/)
  assert.equal(repo.updateSector(coded.id, { descricao: '' }).descricao, null)
})

test('nome dado no painel não é trocado pelo nome do firmware', t => {
  const { repo } = setup(t)
  repo.recordLocation({ codigo: '0103020301', rssi: -50, nome: 'Ana' })
  assert.equal(repo.getDevice('0301').nome, 'Ana')
  repo.saveDevice('0301', { nome: 'Ana Souza' })
  repo.recordLocation({ codigo: '0103020301', rssi: -50, nome: 'Ana' })
  assert.equal(repo.getDevice('0301').nome, 'Ana Souza')
})

test('área informa a última leitura de todos os sensores, os sensores ligados e o último contato', t => {
  const { repo, advance } = setup(t)
  repo.createSector({ codigo: '010302', esp32: '0103020201' })
  assert.deepEqual(repo.listSectors()[0].leitura, null)
  repo.recordEvent({ tipo: 'esp32_online', setor: '010302', mensagem: 'ESP32 conectado.', detalhes: { esp32: '0103020201', ip: '10.0.0.2', sensores: 'LDR, microfone, termistor' } })
  advance(30000)
  reading(repo, { umidade_percentual: null })
  const [sector] = repo.listSectors()
  assert.deepEqual(sector.leitura, { data: '2026-11-27T12:00:30.000Z', esp32: '0103020201', temperatura: 24.5, umidade: null, luminosidade_adc: 2000, som: 30 })
  assert.deepEqual(sector.sensores, ['LDR', 'microfone', 'termistor'])
  assert.equal(sector.ultimoContato, '2026-11-27T12:00:30.000Z')
})

test('histórico agrupa as leituras do sensor e exporta o período', t => {
  const { repo, advance } = setup(t)
  const { setor } = repo.createSector({ codigo: '010302', esp32: '0103020201' })
  for (let i = 0; i < 120; i++) { reading(repo, { temperatura_c: 20 + (i % 10) }); advance(30000) }
  repo.createSector({ codigo: '010303' })
  reading(repo, { temperatura_c: 99 }, '010303') // outra área não entra
  const history = repo.sectorHistory(setor.id, 'temperatura', { inicio: START, fim: START + 3600000 }, 12)
  assert.equal(history.intervaloMs, 300001)
  assert.equal(history.pontos.length, 12)
  assert.equal(history.resumo.leituras, 120)
  assert.equal(history.resumo.minimo, 20)
  assert.equal(history.resumo.maximo, 29)
  assert.equal(history.resumo.media, 24.5)
  assert.equal(history.pontos.reduce((sum, p) => sum + p.leituras, 0), 120)
  assert.throws(() => repo.sectorHistory(setor.id, 'pressao'), /Sensor/)
  assert.throws(() => repo.sectorHistory(999, 'temperatura'), /não encontrado/)
  const { leituras } = repo.sectorReadings(setor.id, { inicio: START, fim: START + 60000 })
  assert.equal(leituras.length, 3)
})

test('retenção apaga só leituras de sensores antigas', t => {
  const { repo, advance, db } = setup(t)
  repo.createSector({ codigo: '010302' })
  reading(repo, {})
  repo.recordLocation({ codigo: '0103020301', rssi: -50 })
  advance(10 * 86400000)
  reading(repo, {})
  assert.deepEqual(repo.getSettings(), { retencaoDias: 0, avisoSemDadosMin: 5 })
  assert.equal(repo.pruneReadings().apagadas, 0)
  assert.deepEqual(repo.updateSettings({ retencaoDias: 7 }), { retencaoDias: 7, avisoSemDadosMin: 5 })
  assert.equal(repo.pruneReadings().apagadas, 1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM eventos WHERE tipo = 'leitura_setor'").get().n, 1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM eventos WHERE tipo = 'deteccao'").get().n, 1)
  assert.throws(() => repo.updateSettings({ retencaoDias: -1 }), /inteiro/)
  assert.throws(() => repo.updateSettings({ outra: 1 }), /desconhecido/)
})

test('API expõe nomes, histórico, CSV e ajustes', async t => {
  const db = openDatabase(':memory:')
  let now = START
  const repository = createRepository(db, { clock: () => now })
  const server = createApp(repository).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (method, path, body, expected = 200) => {
    const response = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
    assert.equal(response.status, expected)
    return response.headers.get('content-type').includes('json') ? response.json() : response.text()
  }
  const { setor } = repository.createSector({ codigo: '010302' })
  reading(repository, { temperatura_c: 22.5 })
  assert.equal((await call('PUT', '/api/identificacao/010302', { nome: 'UTI' })).plantas['01'].setores['03'].areas['02'], 'UTI')
  assert.equal((await call('GET', '/api/setores'))[0].nome, 'Hospital · Enfermaria · UTI')
  const history = await call('GET', `/api/setores/${setor.id}/leituras?sensor=temperatura&inicio=2026-11-27T11:00:00Z&fim=2026-11-27T13:00:00Z&pontos=10`)
  assert.equal(history.resumo.media, 22.5)
  await call('GET', `/api/setores/${setor.id}/leituras?sensor=temperatura&pontos=x`, undefined, 400)
  const csv = await call('GET', `/api/setores/${setor.id}/leituras.csv?inicio=2026-11-27T11:00:00Z`)
  assert.match(csv, /data_utc;data_local;esp32;temperatura_c/)
  assert.match(csv, /;22,5;60;2000;30\r\n$/)
  assert.deepEqual(await call('PUT', '/api/configuracoes', { avisoSemDadosMin: 10 }), { retencaoDias: 0, avisoSemDadosMin: 10, apagadas: 0 })
  await call('PUT', `/api/setores/${setor.id}`, { descricao: 'Leitos 1 a 10' })
  now += 1
})
