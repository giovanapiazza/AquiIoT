import { useEffect, useRef, useState } from 'react'
import { BellPlus, Download } from 'lucide-react'
import { Modal, Segmented } from './DataUI'
import { RuleForm } from '../pages/Alerts'
import { getCollection, getSectorHistory, sectorCsvUrl } from '../services/api'
import { areaSensor, formatSensor } from '../utils/sensors'
import { condition } from '../utils/alerts'
import { place } from '../utils/places'

const TZ = 'America/Sao_Paulo'
const PERIODS = [
  ['1h', '1 h', 3600000],
  ['6h', '6 h', 6 * 3600000],
  ['24h', '24 h', 86400000],
  ['7d', '7 dias', 7 * 86400000],
  ['30d', '30 dias', 30 * 86400000],
]
const POINTS = 120
// O viewBox acompanha a largura real, para o texto não encolher no celular
const H = 260
const PAD = { top: 16, right: 16, bottom: 28, left: 52 }

function niceTicks(min, max, count = 5) {
  if (min === max) {
    min -= 1
    max += 1
  }
  const raw = (max - min) / count
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw)
  const start = Math.floor(min / step) * step
  const ticks = []
  for (let v = start; v <= max + step * 0.5; v += step) ticks.push(Number(v.toFixed(10)))
  return ticks
}

function timeLabel(value, span) {
  const options =
    span > 2 * 86400000
      ? { day: '2-digit', month: '2-digit' }
      : { hour: '2-digit', minute: '2-digit' }
  return new Date(value).toLocaleString('pt-BR', { timeZone: TZ, ...options })
}
const fullTime = (value) =>
  new Date(value).toLocaleString('pt-BR', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })

function Chart({ history, sensor, rules }) {
  const ref = useRef(null)
  const [hover, setHover] = useState(null)
  const [W, setW] = useState(640)
  useEffect(() => {
    const element = ref.current
    const observer = new ResizeObserver(([entry]) =>
      setW(Math.max(280, Math.round(entry.contentRect.width))),
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const start = Date.parse(history.inicio)
  const end = Date.parse(history.fim)
  const points = history.pontos.map((p) => ({ ...p, t: Date.parse(p.data) }))
  const values = points.flatMap((p) => [p.minimo, p.maximo])
  // Limites de alerta próximos dos valores entram na escala
  const range = Math.max(...values) - Math.min(...values) || 1
  const limits = rules.filter(
    (r) => r.limite >= Math.min(...values) - range && r.limite <= Math.max(...values) + range,
  )
  const ticks = niceTicks(
    Math.min(...values, ...limits.map((r) => r.limite)),
    Math.max(...values, ...limits.map((r) => r.limite)),
  )
  const yMin = ticks[0]
  const yMax = ticks.at(-1)
  const x = (t) => PAD.left + ((t - start) / (end - start)) * (W - PAD.left - PAD.right)
  const y = (v) => PAD.top + (1 - (v - yMin) / (yMax - yMin || 1)) * (H - PAD.top - PAD.bottom)

  // Intervalos sem leitura quebram a linha em vez de ligar pontos distantes
  const segments = []
  for (const p of points) {
    const last = segments.at(-1)?.at(-1)
    if (!last || p.t - last.t > history.intervaloMs * 3) segments.push([p])
    else segments.at(-1).push(p)
  }
  const line = (seg) => seg.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.media).toFixed(1)}`).join('')
  const band = (seg) =>
    `${seg.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.maximo).toFixed(1)}`).join('')}${seg
      .toReversed()
      .map((p) => `L${x(p.t).toFixed(1)},${y(p.minimo).toFixed(1)}`)
      .join('')}Z`
  const tickCount = W < 480 ? 3 : 5
  const xTicks = Array.from({ length: tickCount }, (_, i) => start + ((end - start) * i) / (tickCount - 1))

  function move(event) {
    const box = ref.current.getBoundingClientRect()
    const vx = ((event.clientX - box.left) / box.width) * W
    let best = null
    for (const p of points) if (!best || Math.abs(x(p.t) - vx) < Math.abs(x(best.t) - vx)) best = p
    setHover(best)
  }

  return (
    <div className="chart">
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Gráfico de ${sensor.name} de ${fullTime(start)} a ${fullTime(end)}`}
        onPointerMove={move}
        onPointerLeave={() => setHover(null)}
      >
        {ticks.map((v) => (
          <g key={v} className="chart-grid">
            <line x1={PAD.left} x2={W - PAD.right} y1={y(v)} y2={y(v)} />
            <text x={PAD.left - 8} y={y(v)} dy="0.32em" textAnchor="end">
              {v.toLocaleString('pt-BR')}
            </text>
          </g>
        ))}
        {xTicks.map((t, i) => (
          <text
            key={t}
            className="chart-axis"
            x={x(t)}
            y={H - 8}
            textAnchor={i === 0 ? 'start' : i === tickCount - 1 ? 'end' : 'middle'}
          >
            {timeLabel(t, end - start)}
          </text>
        ))}
        {segments.map((seg) => (
          <g key={seg[0].t}>
            <path className="chart-band" d={band(seg)} />
            <path className="chart-line" d={line(seg)} />
            {seg.length === 1 && <circle className="chart-dot" cx={x(seg[0].t)} cy={y(seg[0].media)} r="3" />}
          </g>
        ))}
        {limits.map((r) => (
          <g key={r.id} className={`chart-limit is-${r.nivel}`}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(r.limite)} y2={y(r.limite)} />
            <text x={W - PAD.right - 4} y={y(r.limite) - 5} textAnchor="end">
              Alerta {condition(r)}
            </text>
          </g>
        ))}
        {hover && (
          <g className="chart-hover">
            <line x1={x(hover.t)} x2={x(hover.t)} y1={PAD.top} y2={H - PAD.bottom} />
            <circle cx={x(hover.t)} cy={y(hover.media)} r="4" />
          </g>
        )}
      </svg>
      {hover && (
        <div
          className="chart-tooltip"
          style={{ left: `${(x(hover.t) / W) * 100}%` }}
          role="status"
        >
          <strong>{formatSensor(sensor, hover.media, { percent: false })}</strong>
          <span>{fullTime(hover.t)}</span>
          {hover.leituras > 1 && (
            <span>
              {formatSensor(sensor, hover.minimo, { percent: false })} a{' '}
              {formatSensor(sensor, hover.maximo, { percent: false })} ({hover.leituras} leituras)
            </span>
          )}
        </div>
      )}
    </div>
  )
}

// Histórico de um sensor da área: período, resumo, gráfico, CSV e alerta
export default function SensorChart({ setor, sensorId, setores, updated, onClose }) {
  const sensor = areaSensor(sensorId)
  const [period, setPeriod] = useState('24h')
  const [history, setHistory] = useState(null)
  const [rules, setRules] = useState([])
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [version, setVersion] = useState(0)
  const span = PERIODS.find(([id]) => id === period)[2]
  // As leituras chegam a cada 30 s: consulta de novo no máximo nesse ritmo
  const tick = updated ? Math.floor(updated.getTime() / 30000) : 0

  useEffect(() => {
    const controller = new AbortController()
    const fim = new Date()
    const inicio = new Date(fim.getTime() - span)
    Promise.all([
      getSectorHistory(setor.id, sensorId, inicio, fim, POINTS, controller.signal),
      getCollection('alertas/regras', controller.signal),
    ])
      .then(([h, r]) => {
        setHistory(h)
        setRules(r.filter((rule) => rule.ativa && rule.sensor === sensorId && (rule.setorId == null || rule.setorId === setor.id)))
        setError('')
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message)
      })
    return () => controller.abort()
  }, [setor.id, sensorId, span, tick, version])

  // Link do CSV com o mesmo período do gráfico, até o momento do clique
  const downloadCsv = (event) => {
    const fim = new Date()
    event.currentTarget.href = sectorCsvUrl(setor.id, new Date(fim.getTime() - span), fim)
  }
  const current = setor.leitura?.[sensorId]
  const resumo = history?.resumo

  return (
    <Modal title={sensor.name} subtitle={place(setor.nome).area} onClose={onClose} wide>
      <div className="chart-toolbar">
        <Segmented
          label="Período"
          value={period}
          onChange={setPeriod}
          options={PERIODS.map(([id, label]) => [id, label])}
        />
      </div>
      <dl className="chart-stats">
        {[
          ['Agora', current],
          ['Mínimo', resumo?.minimo],
          ['Média', resumo?.media],
          ['Máximo', resumo?.maximo],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{formatSensor(sensor, value, { percent: false })}</dd>
          </div>
        ))}
      </dl>
      {error ? (
        <p className="flash-error" role="alert">
          Não foi possível carregar o histórico: {error}
        </p>
      ) : !history ? (
        <p className="loading" role="status">
          Carregando histórico…
        </p>
      ) : history.pontos.length === 0 ? (
        <p className="hint chart-empty">
          Nenhuma leitura de {sensor.name.toLowerCase()} neste período.
        </p>
      ) : (
        <>
          <Chart history={history} sensor={sensor} rules={rules} />
          <p className="hint">
            {resumo.leituras.toLocaleString('pt-BR')} leituras. A linha é a média
            de cada intervalo e a faixa vai do mínimo ao máximo.
            {sensor.percent && ' Valor do ADC, de 0 a 4095.'}
          </p>
        </>
      )}
      <div className="chart-actions">
        <a className="button" href={sectorCsvUrl(setor.id, new Date(0), new Date())} onClick={downloadCsv} download>
          <Download size={18} aria-hidden="true" />
          Baixar CSV do período
        </a>
        <button className="button" onClick={() => setCreating(true)}>
          <BellPlus size={18} aria-hidden="true" />
          Criar alerta para este sensor
        </button>
      </div>
      {creating && (
        <RuleForm
          initial={{ sensor: sensorId, setorId: String(setor.id) }}
          setores={setores}
          onSaved={() => setVersion((v) => v + 1)}
          onClose={() => setCreating(false)}
        />
      )}
    </Modal>
  )
}
