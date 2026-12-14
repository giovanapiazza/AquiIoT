const { test } = require('node:test')
const assert = require('node:assert/strict')
const { openDatabase } = require('../../banco')
const { createRepository } = require('../repository')
const { createApp, createAvisos } = require('../app')

test('aviso sonoro fica na fila até o ESP32 da área buscar', async t => {
  const db = openDatabase(':memory:')
  const repository = createRepository(db)
  const server = createApp(repository, { avisos: createAvisos({ esperaMs: 300 }) }).listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  async function post(path, body, expected) {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const data = await response.json()
    assert.equal(response.status, expected, JSON.stringify(data))
    return data
  }
  const poll = esp32 => fetch(`${base}/api/avisos/${esp32}`)

  const vazia = await post('/api/setores', { nome: 'Sem ESP32' }, 201)
  assert.match((await post(`/api/setores/${vazia.id}/apitar`, {}, 409)).erro, /ESP32/)
  await post('/api/setores/999/apitar', {}, 404)

  const area = await post('/api/setores', { codigo: '010302', esp32: '0103020201' }, 201)
  await post('/api/eventos', { tipo: 'esp32_online', setor: '010302', mensagem: 'ESP32 conectado.', detalhes: { esp32: '0103020201', ip: '10.0.0.5', sensores: 'LDR, buzzer' } }, 201)
  assert.equal((await poll('0103020201')).status, 204)

  // O ESP32 busca enquanto a interface espera: entregue
  const pedido = post(`/api/setores/${area.id}/apitar`, {}, 200)
  await new Promise(resolve => setTimeout(resolve, 50))
  const resposta = await poll('0103020201')
  assert.equal(resposta.status, 200)
  assert.equal(await resposta.text(), 'Aviso sonoro pela interface.')
  assert.deepEqual((await pedido).resultados, [{ esp32: '0103020201', buzzer: true, entregue: true }])
  assert.equal((await poll('0103020201')).status, 204)

  // Ninguém buscou a tempo: não entregue, mas o aviso continua na fila
  assert.equal((await post(`/api/setores/${area.id}/apitar`, { mensagem: 'Teste' }, 200)).resultados[0].entregue, false)
  assert.equal(await (await poll('0103020201')).text(), 'Teste')

  // ESP32 gravado sem buzzer não recebe aviso
  await post('/api/eventos', { tipo: 'esp32_online', setor: '010302', mensagem: 'ESP32 conectado.', detalhes: { esp32: '0103020201', ip: '10.0.0.5', sensores: 'LDR' } }, 201)
  assert.deepEqual((await post(`/api/setores/${area.id}/apitar`, {}, 200)).resultados, [{ esp32: '0103020201', buzzer: false, entregue: false }])
  assert.equal((await poll('0103020201')).status, 204)
  assert.equal(repository.listEvents({ tipo: 'aviso_sonoro' }, true).length, 3)
})
