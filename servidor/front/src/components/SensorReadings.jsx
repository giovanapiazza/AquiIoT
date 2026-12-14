import { ChartLine } from 'lucide-react'
import { AREA_SENSORS, formatSensor, sensorState } from '../utils/sensors'
import { ago } from '../utils/format'

// Todos os sensores da área como blocos clicáveis (abrem o histórico)
export function SensorTiles({ setor, onOpen }) {
  return (
    <ul className="sensor-tiles">
      {AREA_SENSORS.map((sensor) => {
        const state = sensorState(setor, sensor)
        return (
          <li key={sensor.id}>
            <button
              className={`sensor-tile is-${state}`}
              onClick={() => onOpen(sensor.id)}
              aria-label={`${sensor.name}: ${state === 'ok' ? formatSensor(sensor, setor.leitura[sensor.id]) : state === 'off' ? 'não ligado' : 'sem leitura'}. Ver histórico`}
            >
              <span className="sensor-tile-name">{sensor.name}</span>
              <strong className="sensor-tile-value">
                {state === 'ok'
                  ? formatSensor(sensor, setor.leitura[sensor.id], { percent: false })
                  : state === 'off'
                    ? 'Não ligado'
                    : 'Sem leitura'}
              </strong>
              {state === 'ok' && sensor.percent && (
                <span className="sensor-tile-extra">
                  {sensor.percent(setor.leitura[sensor.id])}% da escala
                </span>
              )}
              <ChartLine className="sensor-tile-icon" size={16} aria-hidden="true" />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

// Resumo em uma linha: "24,5 °C · 60% · Luz 49% · Som 30"
export function SensorSummary({ setor, now, withTime = true }) {
  const reading = setor?.leitura
  const items = AREA_SENSORS.filter((s) => reading?.[s.id] != null)
  if (!items.length) return null
  return (
    <>
      {items.map((s) => (
        <span key={s.id} className="sensor-chip" title={s.name}>
          {s.id === 'temperatura' || s.id === 'umidade'
            ? formatSensor(s, reading[s.id], { percent: false })
            : `${s.short} ${s.percent ? `${s.percent(reading[s.id])}%` : formatSensor(s, reading[s.id])}`}
        </span>
      ))}
      {withTime && <span className="sub">{ago(reading.data, now)}</span>}
    </>
  )
}
