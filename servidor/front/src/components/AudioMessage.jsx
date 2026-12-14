import { useEffect, useRef, useState } from 'react'
import { Mic, Send, Square, Trash2, Upload } from 'lucide-react'
import { sendSectorAudio } from '../services/api'

// Áudio para a caixa de som do ESP32 da área. O navegador grava (ou abre um
// arquivo) e converte para o formato que o ESP32 toca direto no DAC: PCM sem
// sinal, 8 bits, mono, 8000 amostras/s. 10 s = 80 kB, o que cabe na RAM dele.
const TAXA = 8000
const MAX_SEGUNDOS = 10

async function toPcm(blob) {
  const context = new AudioContext()
  let decoded
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer())
  } finally {
    context.close()
  }
  const segundos = Math.min(decoded.duration, MAX_SEGUNDOS)
  const offline = new OfflineAudioContext(1, Math.max(1, Math.round(segundos * TAXA)), TAXA)
  const source = offline.createBufferSource()
  source.buffer = decoded // várias faixas viram uma (mono)
  source.connect(offline.destination)
  source.start()
  const samples = (await offline.startRendering()).getChannelData(0)
  // Normaliza: a voz gravada no celular costuma vir baixa
  let pico = 0
  for (const v of samples) pico = Math.max(pico, Math.abs(v))
  const ganho = pico > 0.01 ? 0.95 / pico : 1
  const pcm = new Uint8Array(samples.length)
  for (let i = 0; i < samples.length; i++)
    pcm[i] = Math.max(0, Math.min(255, Math.round(128 + samples[i] * ganho * 127)))
  return { pcm, cortado: decoded.duration > MAX_SEGUNDOS + 0.05 }
}

// WAV do mesmo PCM, para ouvir antes exatamente o que o ESP32 vai tocar
function wavUrl(pcm) {
  const header = new DataView(new ArrayBuffer(44))
  const text = (offset, value) =>
    [...value].forEach((c, i) => header.setUint8(offset + i, c.charCodeAt(0)))
  text(0, 'RIFF')
  header.setUint32(4, 36 + pcm.length, true)
  text(8, 'WAVEfmt ')
  header.setUint32(16, 16, true)
  header.setUint16(20, 1, true) // PCM
  header.setUint16(22, 1, true) // mono
  header.setUint32(24, TAXA, true)
  header.setUint32(28, TAXA, true)
  header.setUint16(32, 1, true)
  header.setUint16(34, 8, true)
  text(36, 'data')
  header.setUint32(40, pcm.length, true)
  return URL.createObjectURL(new Blob([header, pcm], { type: 'audio/wav' }))
}

function sendMessage(resultados) {
  const entregues = resultados.filter((r) => r.entregue).length
  const sem = resultados.filter((r) => r.altoFalante === false).length
  if (entregues === resultados.length) return ['O ESP32 recebeu o áudio e está tocando.', false]
  if (entregues) return [`${entregues} de ${resultados.length} ESP32 da área receberam o áudio.`, false]
  if (sem === resultados.length)
    return ['Nenhum ESP32 desta área foi gravado com o alto-falante marcado.', true]
  return [
    'O ESP32 ainda não buscou o áudio: confira se está ligado e conectado. Se ele conectar no próximo minuto, toca.',
    true,
  ]
}

export default function AudioMessage({ setor }) {
  const [audio, setAudio] = useState(null) // { pcm, url }
  const [gravando, setGravando] = useState(null) // segundos
  const [state, setState] = useState({ busy: false, message: null, error: false })
  const recorder = useRef(null)
  const fileInput = useRef(null)
  const semAltoFalante = setor.sensores && !setor.sensores.includes('alto-falante')
  const podeGravar = typeof MediaRecorder !== 'undefined' && navigator.mediaDevices?.getUserMedia

  useEffect(() => () => audio && URL.revokeObjectURL(audio.url), [audio])
  useEffect(() => () => recorder.current?.stop(), [])

  async function load(blob) {
    try {
      const { pcm, cortado } = await toPcm(blob)
      setAudio({ pcm, url: wavUrl(pcm) })
      setState({
        busy: false,
        error: false,
        message: cortado ? `O áudio foi cortado nos primeiros ${MAX_SEGUNDOS} s.` : null,
      })
    } catch {
      setState({ busy: false, error: true, message: 'Não deu para ler este áudio.' })
    }
  }

  async function record() {
    setState({ busy: false, message: null, error: false })
    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      return setState({
        busy: false,
        error: true,
        message: 'O navegador não liberou o microfone. Ele só funciona por https ou localhost.',
      })
    }
    const chunks = []
    const rec = new MediaRecorder(stream)
    const inicio = Date.now()
    const tick = setInterval(() => {
      const s = (Date.now() - inicio) / 1000
      setGravando(s)
      if (s >= MAX_SEGUNDOS) rec.stop()
    }, 200)
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data)
    rec.onstop = () => {
      clearInterval(tick)
      stream.getTracks().forEach((t) => t.stop())
      recorder.current = null
      setGravando(null)
      if (chunks.length) load(new Blob(chunks, { type: rec.mimeType }))
    }
    recorder.current = rec
    setGravando(0)
    rec.start()
  }

  async function send() {
    setState({ busy: true, message: null, error: false })
    try {
      const { resultados } = await sendSectorAudio(setor.id, audio.pcm)
      const [message, error] = sendMessage(resultados)
      setState({ busy: false, message, error })
    } catch (error) {
      setState({ busy: false, error: true, message: error.message })
    }
  }

  return (
    <div className="audio-message">
      <div className="audio-actions">
        {gravando === null ? (
          podeGravar && (
            <button className="button sheet-edit" onClick={record} disabled={state.busy}>
              <Mic size={18} aria-hidden="true" />
              Gravar áudio
            </button>
          )
        ) : (
          <button className="button sheet-edit" onClick={() => recorder.current?.stop()}>
            <Square size={18} aria-hidden="true" />
            Parar ({gravando.toFixed(0)} de {MAX_SEGUNDOS} s)
          </button>
        )}
        <button
          className="button sheet-edit"
          onClick={() => fileInput.current?.click()}
          disabled={state.busy || gravando !== null}
        >
          <Upload size={18} aria-hidden="true" />
          Abrir arquivo
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="audio/*"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) load(file)
          }}
        />
      </div>
      {audio && (
        <>
          <audio controls src={audio.url} className="audio-preview" />
          <p className="hint">
            {(audio.pcm.length / TAXA).toFixed(1).replace('.', ',')} s, na qualidade que o
            ESP32 vai tocar.
          </p>
          <div className="audio-actions">
            <button className="button button-primary sheet-edit" onClick={send} disabled={state.busy}>
              <Send size={18} aria-hidden="true" />
              {state.busy ? 'Esperando o ESP32…' : 'Tocar no ESP32'}
            </button>
            <button
              className="button button-quiet sheet-edit"
              onClick={() => {
                setAudio(null)
                setState({ busy: false, message: null, error: false })
              }}
              disabled={state.busy}
            >
              <Trash2 size={18} aria-hidden="true" />
              Descartar
            </button>
          </div>
        </>
      )}
      {semAltoFalante && (
        <p className="hint">
          O alto-falante não foi marcado na gravação deste ESP32. Grave de novo
          com o alto-falante marcado para tocar áudios.
        </p>
      )}
      {state.message && (
        <p className={state.error ? 'stale-sensor' : 'hint'} role="status">
          {state.message}
        </p>
      )}
      <p className="hint">Até {MAX_SEGUNDOS} s, tocado pela caixa de som ligada ao GPIO26.</p>
    </div>
  )
}
