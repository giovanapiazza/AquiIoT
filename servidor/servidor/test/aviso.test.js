const { test } = require('node:test')
const assert = require('node:assert/strict')
const { openDatabase } = require('../../banco')
const { createRepository } = require('../repository')
const { createApp } = require('../app')

test('botão de aviso sonoro chama POST /aviso nos ESP32 da área', async t => {
  const db = openDatabase(':memory:')
  const repository = createRepository(db)
  const chamadas = []
  let falhar = false
  const enviarAviso = async (ip, mensagem, chave) => {
    chamadas.push({ ip, mensagem, chave })
    if (falhar) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
    return { status: 202, texto: 'Aviso recebido.' }
  }
  const server = createApp(repository, { chaveAviso: 'CHAVE-TESTE', enviarAviso }).listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  async function post(path, body, expected) {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const data = await response.json()
    assert.equal(response.status, expected, JSON.stringify(data))
    return data
  }
  const area = await post('/api/setores', { codigo: '010302', esp32: '0103020201' }, 201)
  // Sem esp32_online o servidor ainda não sabe o IP
  assert.match((await post(`/api/setores/${area.id}/apitar`, {}, 409)).erro, /endereço/)
  for (const ip of ['192.168.1.40', '192.168.1.50'])
    await post('/api/eventos', { tipo: 'esp32_online', setor: '010302', mensagem: 'ESP32 conectado.', detalhes: { esp32: '0103020201', ip, sensores: 'LDR, buzzer' } }, 201)
  const { resultados } = await post(`/api/setores/${area.id}/apitar`, {}, 200)
  // Só o IP mais recente de cada ESP32
  assert.deepEqual(chamadas, [{ ip: '192.168.1.50', mensagem: 'Aviso sonoro pela interface.', chave: 'CHAVE-TESTE' }])
  assert.equal(resultados.length, 1)
  assert.equal(resultados[0].ok, true)
  assert.equal(resultados[0].buzzer, true)
  falhar = true
  assert.match((await post(`/api/setores/${area.id}/apitar`, {}, 502)).erro, /sem resposta/)
  assert.equal(repository.listEvents({ tipo: 'aviso_sonoro' }, true).length, 2)
  await post('/api/setores/999/apitar', {}, 404)
})
