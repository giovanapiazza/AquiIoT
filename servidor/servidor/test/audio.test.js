const { test } = require('node:test')
const assert = require('node:assert/strict')
const { openDatabase } = require('../../banco')
const { createRepository } = require('../repository')
const { createApp, createAvisos, AUDIO_MAX_BYTES } = require('../app')

test('áudio do painel vai para a fila do ESP32 com alto-falante', async t => {
  const db = openDatabase(':memory:')
  const repository = createRepository(db)
  const server = createApp(repository, { avisos: createAvisos({ esperaMs: 300 }) }).listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const json = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const audio = (id, bytes) => fetch(`${base}/api/setores/${id}/audio`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes })
  const poll = esp32 => fetch(`${base}/api/avisos/${esp32}`)

  const area = await (await json('/api/setores', { codigo: '010302', esp32: '0103020201' })).json()
  await json('/api/eventos', { tipo: 'esp32_online', setor: '010302', mensagem: 'ESP32 conectado.', detalhes: { esp32: '0103020201', ip: '10.0.0.5', sensores: 'LDR, alto-falante' } })

  assert.equal((await audio(area.id, new Uint8Array(100))).status, 400)
  assert.equal((await audio(area.id, new Uint8Array(AUDIO_MAX_BYTES + 1))).status, 413)

  const pcm = new Uint8Array(8000).map((_, i) => 128 + Math.round(100 * Math.sin(i / 4)))
  const pedido = audio(area.id, pcm)
  await new Promise(resolve => setTimeout(resolve, 50))
  const resposta = await poll('0103020201')
  assert.equal(resposta.status, 200)
  assert.equal(resposta.headers.get('content-type'), 'application/octet-stream')
  assert.equal(resposta.headers.get('x-taxa-amostragem'), '8000')
  assert.deepEqual(new Uint8Array(await resposta.arrayBuffer()), pcm)
  assert.deepEqual((await (await pedido).json()).resultados, [{ esp32: '0103020201', altoFalante: true, entregue: true }])
  assert.equal((await poll('0103020201')).status, 204)

  // Sem alto-falante marcado na gravação: não entra na fila
  await json('/api/eventos', { tipo: 'esp32_online', setor: '010302', mensagem: 'ESP32 conectado.', detalhes: { esp32: '0103020201', ip: '10.0.0.5', sensores: 'LDR, buzzer' } })
  assert.deepEqual((await (await audio(area.id, pcm)).json()).resultados, [{ esp32: '0103020201', altoFalante: false, entregue: false }])
  assert.equal((await poll('0103020201')).status, 204)
  assert.equal(repository.listEvents({ tipo: 'aviso_audio' }, true).length, 2)
})
